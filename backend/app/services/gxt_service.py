"""Run and persist the experimental GXT hypothesis through the existing simulator."""

from __future__ import annotations

import uuid
import logging
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

import anyio

from app.analysis.gxt import ALLOWED_INTERVALS, find_gxt_signals
from app.backtesting.engine import BacktestEngine, MatchInput
from app.backtesting.metrics import compute_metrics
from app.config import get_settings
from app.database.repository import create_backtest
from app.database.session import session_scope
from app.models.db_models import BacktestRow, PatternMatchRow, TradeRow
from app.models.schemas import BacktestRequest, BacktestResponse, GxtRunDetails, PatternMatchOut
from app.providers.futures_calendar import EXCHANGE_TIMEZONE
from app.providers.instruments import get_instrument
from app.providers.trading_hours import is_trading_minute
from app.services import progress
from app.providers.base import ProviderRateLimitError
from app.providers.quota_policy import cached_massive_on_limit
from app.utils.intervals import DAY_MS, interval_ms
from app.utils.timeutils import now_ms

_EXCHANGE_TZ = ZoneInfo(EXCHANGE_TIMEZONE)


def _is_daily_break(previous_time: int, next_time: int, step: int) -> bool:
    """Whether every candle missing between two bars is the daily 16:00 CT halt.

    Only the plain Monday to Thursday maintenance halt qualifies. The weekend
    (Friday close), CME holidays and any hole while the market was open are
    missing history for this rule, and a trade stays cut there.
    """

    missing = previous_time + step
    if missing >= next_time:
        return False
    while missing < next_time:
        local = datetime.fromtimestamp(missing / 1000, tz=timezone.utc).astimezone(_EXCHANGE_TZ)
        if local.hour != 16 or local.weekday() > 3 or is_trading_minute(local):
            return False
        missing += step
    return True


#: Rejections from the optional context filters (Miles's notes, 12 Dec 2026),
#: named the way the panel names them.
_FILTER_REASONS = {
    "key_level_rejected": "C2 short of the previous day's key level",
    "missing_previous_day": "no complete previous day loaded",
    "previous_day_target_behind": "previous-day target already passed",
    "outside_killzone": "outside the chosen killzones",
}

logger = logging.getLogger(__name__)


async def run_gxt_backtest(request: BacktestRequest, candle_service) -> BacktestResponse:
    token = cached_massive_on_limit.set(True)
    try:
        return await _run_gxt_backtest(request, candle_service)
    finally:
        cached_massive_on_limit.reset(token)


async def _run_gxt_backtest(request: BacktestRequest, candle_service) -> BacktestResponse:
    # Local import keeps ordinary backtest loading independent of this scanner.
    from app.services.backtest_service import BacktestValidationError, _trade_out

    # Explicit execution timeframe is independent of the chart being viewed.
    # Null preserves the interpretation of historical/API v1 requests.
    if request.gxt.entry_interval is not None:
        request = request.model_copy(update={"interval": request.gxt.entry_interval})

    if request.gxt.require_rulebook_etf and request.interval not in {"1m", "3m", "5m"}:
        raise BacktestValidationError("GXT rulebook execution requires 1m, 3m or 5m candles.")
    if request.interval not in ALLOWED_INTERVALS:
        raise BacktestValidationError("GXT research requires 1m, 2m, 3m, 5m, 15m, 30m or 1h candles.")
    if request.learning.enabled:
        raise BacktestValidationError("Similarity-weight learning does not train GXT. Disable it for GXT research.")
    if request.detectors.any_required:
        raise BacktestValidationError("GXT research uses its own sequence filters. Clear the pattern detector filters first.")
    primary = get_instrument(request.primary_symbol).symbol
    symbols = list(dict.fromkeys([primary, *(get_instrument(s).symbol for s in request.symbols)]))
    if len(symbols) > get_settings().max_symbols_per_workspace:
        raise BacktestValidationError("Too many symbols for this workspace.")
    if request.search.maximum_matches > get_settings().max_pattern_matches:
        raise BacktestValidationError("Requested signals exceed the workspace backtest limit.")
    if any(s not in {"ES", "NQ", "YM"} for s in symbols):
        raise BacktestValidationError("GXT research currently supports the ES/NQ/YM group only.")
    if request.gxt.require_cross_asset and len(symbols) < 2:
        raise BacktestValidationError("Add ES, NQ or YM as a comparison for the cross-asset check.")
    end = min(request.search.lookback_end, now_ms())
    start = request.search.lookback_start
    if end <= start:
        raise BacktestValidationError("The GXT test window must contain historical candles.")
    step = interval_ms(request.interval)
    series = {}
    quota_check = getattr(candle_service, 'massive_quota_exhausted', None)
    cached_loader = getattr(candle_service, 'get_cached_series_for_analysis', None)
    chosen = request.gxt.use_cached_data_only
    # Cache-only is the user's choice, or Massive's own refusal (HTTP 429)
    # mid-run. Our five-a-minute pacing is neither: a long fetch is paced and
    # the job's progress shows the wait.
    cached_only = chosen or bool(quota_check and quota_check())
    if not cached_only:
        for symbol in symbols:
            # Another chart may spend the remaining slot during this run.
            if quota_check and quota_check():
                cached_only = True
                break
            try:
                result = await candle_service.get_series_for_analysis(symbol, request.interval, start - 3 * DAY_MS, end)
            except ProviderRateLimitError:
                cached_only = True
                break
            if result.rate_limited:
                cached_only = True
                break
            series[symbol] = result
    if cached_only:
        if cached_loader is None:
            raise BacktestValidationError('Massive quota reached and no cache reader is available for this GXT run.')
        if chosen:
            logger.info('GXT reading stored Massive candles only, as asked: %s %s', primary, request.interval)
        else:
            logger.warning('GXT using cached Massive candles only after quota limit: %s %s', primary, request.interval)
        progress.report('Reading stored Massive candles')
        # Reload the whole group through one provenance policy; do not combine
        # a fetched/fallback symbol with a different cached price series.
        series = {symbol: await cached_loader(symbol, request.interval, start-3*DAY_MS, end) for symbol in symbols}
        if any(result.provider != 'massive' or result.quality == 'demo' for result in series.values()):
            raise BacktestValidationError('Cached-only GXT requires Massive CME Group candles for every market.')
        if not series[primary].bars or (request.gxt.require_cross_asset and any(not r.bars for r in series.values())):
            raise BacktestValidationError(
                ('Cached data only: ' if chosen else 'Massive quota reached. ')
                + 'The local CME cache lacks candles for the primary or comparison market in this window. '
                'Load that history on the chart (or run without "cached data only") first; no trades were fabricated.'
            )
    for symbol, result in series.items():
        # A provider may include the forming last bar. Never simulate on it.
        series[symbol] = result.model_copy(update={
            "bars": [b for b in result.bars if start - 3 * DAY_MS <= b.time and b.time + step <= end]
        })
    primary_result = series[primary]
    if not any(bar.time >= start for bar in primary_result.bars):
        raise BacktestValidationError("No completed candles are available in this GXT window.")
    if request.gxt.require_cross_asset and any(not any(bar.time >= start for bar in result.bars) for result in series.values()):
        raise BacktestValidationError("A comparison market has no completed data. GXT cannot confirm synchronization.")
    if request.gxt.require_cross_asset and len({r.quality == "demo" for r in series.values()}) > 1:
        raise BacktestValidationError("GXT cannot compare synthetic demo prices with real market prices.")
    if request.gxt.require_cross_asset and len({r.provider for r in series.values()}) > 1:
        raise BacktestValidationError("Use the same market-data provider for synchronized GXT comparisons.")

    def compute():
        candles = primary_result.bars
        signals, diagnostics = find_gxt_signals(
            candles, {s: r.bars for s, r in series.items() if s != primary},
            interval=request.interval, settings=request.gxt,
            tick_size=get_instrument(primary).tick_size, start=start, end=end,
        )
        continuation = request.gxt.sequence_model == 'c2_continuation'
        if not diagnostics.get("eligible_4h_pairs"):
            if continuation:
                raise BacktestValidationError(
                    "Insufficient GXT history: the window needs a new 4H open preceded by "
                    "a complete 4H candle with both final hourly candles."
                )
            raise BacktestValidationError(
                "Insufficient GXT history: no adjacent complete 4H candles are available "
                "for this test window. Load a longer window with continuous 1m–1h data."
            )
        if request.gxt.require_cross_asset and not diagnostics.get("synchronized_4h_pairs"):
            raise BacktestValidationError(
                "GXT comparison data is not synchronized: no complete C1/C2 pair has "
                "matching timestamps on every enabled market. Check comparison data coverage."
            )
        # A cap selects the earliest signals, never the most profitable ones.
        diagnostics["signals_beyond_limit"] = max(0, len(signals) - request.search.maximum_matches)
        signals = signals[:request.search.maximum_matches]
        details = GxtRunDetails(version='gxt-c2-continuation-v2' if continuation else 'gxt-research-v1', diagnostics=diagnostics, cached_only=cached_only)
        trades, matches = [], []
        previous_exit = -1
        cut_at_break_count = 0
        for rank, signal in enumerate(signals, start=1):
            match_id = str(uuid.uuid4())
            e = signal.evidence
            details.evidence[match_id] = e
            index = signal.end_index + 1
            reason = None
            if index >= len(candles) or candles[index].time != e.confirmed_at:
                reason = "No contiguous next-open entry candle."
            elif candles[index].time >= signal.expires_at:
                reason = "The 4H opportunity expired before entry."
            elif not request.trade.allow_overlapping_trades and candles[index].time <= previous_exit:
                reason = "An earlier trade is still open on this entry bar."
            elif index < len(candles):
                long = e.direction == "long"
                slipped = candles[index].open * (1 + (1 if long else -1) * request.trade.slippage_percent / 100)
                risk = slipped - e.stop_price if long else e.stop_price - slipped
                reward = e.target_price - slipped if long else slipped - e.target_price
                if risk <= 0 or reward <= 0:
                    reason = "The next open crossed the stop or target."
                elif reward / risk < request.gxt.minimum_reward_risk:
                    reason = "The next-open reward/risk is below the configured minimum."
            simulated = []
            if reason is None:
                rules = request.trade.model_copy(update={
                    "direction": e.direction, "entry_type": "next_open",
                    "stop_loss_type": "fixed_price", "stop_loss_value": e.stop_price,
                    "take_profit_type": "fixed_price", "take_profit_value": e.target_price,
                })
                # Stop before missing history. Treating a later candle as the
                # very next observation would conceal unknown stop/target hits.
                # The daily 16:00 CT halt is not missing history: when the
                # setting is on the trade carries on across it to its stop,
                # target or time limit. Weekends, holidays and holes in open
                # market hours always cut the trade.
                hold_through_break = request.gxt.hold_through_session_break
                last = index + 1
                cut_at_break = False
                while last < min(len(candles), index + rules.maximum_holding_bars):
                    if candles[last].time != candles[last - 1].time + step:
                        cut_at_break = _is_daily_break(candles[last - 1].time, candles[last].time, step)
                        if cut_at_break and hold_through_break:
                            cut_at_break = False
                            last += 1
                            continue
                        break
                    last += 1
                simulated, skipped = BacktestEngine(candles[:last], rules).run([
                    MatchInput(match_id, signal.start_index, signal.end_index, 0.0)
                ])
                if skipped:
                    reason = skipped[0].reason
                if simulated:
                    previous_exit = simulated[0].exit_time
                    trades.extend(simulated)
                    if simulated[0].exit_reason == "end_of_data":
                        diagnostics["trades_truncated_by_data"] = diagnostics.get("trades_truncated_by_data", 0) + 1
                        cut_at_break_count += cut_at_break
            if reason:
                details.skipped[match_id] = reason
            trade = simulated[0] if simulated else None
            matches.append(PatternMatchOut(
                id=match_id, symbol=primary, interval=request.interval,
                start_time=candles[signal.start_index].time, end_time=e.signal_bar_time,
                similarity_score=0.0, euclidean_distance=0.0,
                entry_price=trade.entry_price if trade else candles[signal.end_index].close,
                rank=rank, outcome=trade.exit_reason if trade else "not_traded",
                net_return=trade.net_return if trade else None,
            ))
        details.diagnostics = diagnostics
        quality = [f"{s}: {r.provider}, {r.quality}, {len(r.bars)} completed {request.interval} candles." for s, r in series.items()]
        quality.extend(f"{s}: {r.fallback_reason}" for s, r in series.items() if r.fallback_reason)
        if cached_only:
            quality.append(
                ('CACHED-ONLY GXT (chosen): ' if chosen else 'CACHED-ONLY GXT: Massive refused further requests (HTTP 429). ')
                + 'Only locally stored Massive CME Group prices were scanned; coverage may be incomplete. '
                'No Yahoo, demo, interpolation or extra provider requests were used.'
            )
        if diagnostics.get("trades_truncated_by_data"):
            # The total keeps its old meaning; this is the part of it cut at the daily break.
            diagnostics["of_which_cut_at_session_break"] = cut_at_break_count
        if any(r.quality == "demo" for r in series.values()):
            quality.append("Synthetic demo data: this is not evidence of market performance.")
        quality.append("Missing or shortened 4H buckets are excluded. Open trades stop at missing data and report end_of_data.")
        if request.gxt.hold_through_session_break:
            quality.append("Trades are held through the daily 16:00 Chicago break to their stop, target or time limit. Weekends and holidays still close a trade as end_of_data.")
        elif cut_at_break_count:
            quality.append(
                f"{cut_at_break_count} trade(s) were closed at the last bar before the daily session break as end_of_data. "
                "Switch on \"Hold through the session break\" to let them run to their stop, target or time limit.")
        quality.append("Continuous futures are not roll-adjusted; contract-roll jumps may create spurious setups.")
        summary = compute_metrics(
            trades, total_matches=len(matches), skipped_matches=len(details.skipped), data_quality=quality,
            extra_assumptions=[
                "GXT research is an experimental rule hypothesis, not a trained network or verified implementation of Garrett's complete model.",
                "Complete 4H candles use the exchange session grid (18:00 New York). Only closed candles can confirm a signal.",
                ('Closed 1H C2 reversal → optional matched 1H sweep divergence → next 4H open inside 1H C3.' if continuation
                 else '4H C2 sweep/reclaim → optional synchronized sweep divergence → lower-timeframe displacement gap → next open.'),
                ('Research execution choices: stop beyond 1H C2; target '
                 + ("the previous day's extreme" if request.gxt.target_mode == 'previous_day' else 'prior 4H extreme')
                 + '. These numerical execution rules are not a full transcription of Garrett’s method.' if continuation
                 else 'Stop is beyond 4H C2; target is '
                 + ("the previous day's extreme" if request.gxt.target_mode == 'previous_day' else 'the opposite C1 extreme')
                 + '. A failed entry is skipped, never retargeted.'),
                "PSP and Strength Switch are not confirmed by this version; opposite candle bodies are recorded only as observations.",
                f"At most the earliest {request.search.maximum_matches} confirmed signals are tested. No similarity ranking or selected-example exclusion applies.",
                "No random-entry baseline or GXT recognition accuracy has been measured for this strategy.",
            ],
        )
        summary.assumptions = [a for a in summary.assumptions if not a.startswith("Historical matches are found")]
        if not trades:
            if details.skipped:
                reasons = list(dict.fromkeys(details.skipped.values()))
                explanation = " ".join(reasons)
            elif not diagnostics.get("sweep_reclaim_profiles"):
                explanation = f"No {'1H C2 continuation' if continuation else '4H sweep/reclaim'} profile passed the selected direction and candle rules."
            elif diagnostics.get("cross_asset_rejected", 0) == diagnostics.get("sweep_reclaim_profiles"):
                explanation = "Every sweep/reclaim profile failed the cross-asset check; see the missing-data and divergence counts."
            elif diagnostics.get("no_entry_smt"):
                explanation = (
                    f"{diagnostics['no_entry_smt']} setup(s) reached a CISD without the entry-timeframe swing SMT "
                    "that two-stage SMT requires. Switch off \"Two-stage SMT\" to test one-stage entries."
                )
            elif any(diagnostics.get(k) for k in _FILTER_REASONS):
                explanation = "Setups were removed by the chosen filters: " + ", ".join(
                    f"{label} {diagnostics[k]}" for k, label in _FILTER_REASONS.items() if diagnostics.get(k)
                ) + "."
            else:
                explanation = {
                    'cisd': 'No CISD (a close through the open of the last opposite candle) confirmed '
                            'before expiry, invalidation or the session cutoff.',
                    '4h_open': 'No eligible next-4H-open entry passed the timing and data checks.',
                    'gap': 'No in-window displacement-gap entry confirmed before expiry, invalidation or the session cutoff.',
                }[request.gxt.entry_trigger]
            summary.sample_size_warning = "No GXT trades executed. " + explanation
        summary.gxt = details
        output_trades = [_trade_out(i, t) for i, t in enumerate(trades, 1)]
        for trade in output_trades:
            trade.id = str(uuid.uuid4())
        return summary, matches, output_trades

    try:
        progress.report("Scanning for GXT signals and simulating trades")
        summary, matches, trades = await anyio.to_thread.run_sync(compute)
    except ValueError as exc:
        raise BacktestValidationError(str(exc)) from exc
    result = BacktestResponse(
        id=str(uuid.uuid4()), created_at=now_ms(), status="completed", primary_symbol=primary,
        symbols=symbols, interval=request.interval, selection=request.selection,
        provider=primary_result.provider, configuration=request, summary=summary,
        matches=matches, trades=trades,
    )

    def persist():
        with session_scope() as session:
            create_backtest(session, BacktestRow(
                id=result.id, created_at=result.created_at, primary_symbol=primary, symbols=symbols,
                interval=request.interval, selection_start=request.selection.start_time,
                selection_end=request.selection.end_time, configuration_json=request.model_dump(mode="json"),
                provider=result.provider, status=result.status, summary_json=summary.model_dump(mode="json"),
            ))
            for match in matches:
                session.add(PatternMatchRow(backtest_id=result.id, **match.model_dump(exclude={"outcome", "net_return"})))
            for trade in trades:
                session.add(TradeRow(backtest_id=result.id, **trade.model_dump()))
    progress.report("Saving the run")
    await anyio.to_thread.run_sync(persist)
    return result
