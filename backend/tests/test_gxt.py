"""Causality and end-to-end persistence for the explicit research hypothesis."""
from contextlib import contextmanager
from datetime import datetime

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.analysis.gxt import complete_profiles, find_gxt_signals
from app.models.db_models import Base
from app.models.domain import BarsResult, Candle
from app.models.schemas import BacktestRequest, GxtSettings, SearchSettings, SelectionSpec, TradeRules
from app.services.backtest_service import BacktestService, BacktestValidationError
from app.utils.intervals import HOUR_MS

BASE = int(datetime.fromisoformat("2026-01-05T23:00:00+00:00").timestamp() * 1000)


def market(short=False):
    rows = [(110, 140, 100, 110)] * 4 + [(101, 108, 98, 104)] * 4 + [
        (104, 105, 102, 104), (104, 109, 103, 108), (108, 110, 107, 109),
        (109, 115, 108, 112), (112, 141, 111, 140), (140, 142, 138, 140),
    ]
    if short:
        rows = [(200-o, 200-l, 200-h, 200-c) for o, h, l, c in rows]
    return [Candle(symbol="NQ", time=BASE+i*HOUR_MS, open=o, high=h, low=l, close=c)
            for i, (o, h, l, c) in enumerate(rows)]


def reference(bars):
    return [Candle(symbol="ES", time=b.time, open=200, high=210, low=190, close=199) for b in bars]


def continuation_market(short=False):
    rows = [(110, 140, 100, 115), (115, 120, 105, 115),
            (105, 110, 100, 104), (101, 109, 98, 106),
            (106, 112, 105, 110), (110, 141, 109, 140)]
    if short:
        rows = [(200-o, 200-l, 200-h, 200-c) for o,h,l,c in rows]
    return [Candle(symbol='NQ', time=BASE+i*HOUR_MS, open=o, high=h, low=l, close=c)
            for i,(o,h,l,c) in enumerate(rows)]


@pytest.mark.parametrize('short', [False, True])
def test_source_linked_continuation_is_known_at_new_4h_open(short):
    bars = continuation_market(short)
    found = signals(bars, sequence_model='c2_continuation')
    assert len(found) == 1
    e = found[0].evidence
    assert e.confirmed_at == BASE+4*HOUR_MS
    assert e.direction == ('short' if short else 'long')
    assert e.gap_bottom is None and e.gap_top is None
    assert e.source_links
    assert signals(bars[:5], sequence_model='c2_continuation') == found
    changed = bars[:4]+[b.model_copy(update={'high': 500, 'low': 1}) for b in bars[4:]]
    assert signals(changed, sequence_model='c2_continuation') == found


def test_continuation_requires_actual_1h_c2_sweep_and_matched_data():
    bars = continuation_market()
    assert signals(bars, {'ES': reference(bars)[1:]}, sequence_model='c2_continuation')
    assert not signals(bars, {'ES': reference(bars)[:3]}, sequence_model='c2_continuation')
    bars[3] = bars[3].model_copy(update={'low': 100})
    assert not signals(bars, sequence_model='c2_continuation')


def old_trigger(settings):
    """The pre-CISD entry each fixture was written for."""
    return "4h_open" if settings.get("sequence_model") == "c2_continuation" else "gap"


def signals(bars, refs=None, **settings):
    # market() is the gap-hypothesis fixture; CISD has its own tests below.
    settings.setdefault("entry_trigger", old_trigger(settings))
    # The flat ES fixture can never form a swing SMT; stage two has its own tests.
    settings.setdefault("require_entry_smt", False)
    return find_gxt_signals(
        bars, {"ES": reference(bars)} if refs is None else refs, interval="1h",
        settings=GxtSettings(**settings), tick_size=0.25,
        start=BASE, end=bars[-1].time + HOUR_MS,
    )[0]


@pytest.mark.parametrize("short", [False, True])
def test_symmetric_signals_are_known_only_at_ltf_close(short):
    bars = market(short)
    result = signals(bars)
    assert len(result) == 1
    e = result[0].evidence
    assert e.direction == ("short" if short else "long")
    assert e.context_end == BASE + 8 * HOUR_MS
    assert e.confirmed_at == BASE + 11 * HOUR_MS
    assert e.target_price == (60 if short else 140)
    assert e.stop_price == (102.25 if short else 97.75)
    assert e.reference_symbols == ["ES"]


def test_prefix_and_future_mutation_cannot_change_confirmed_signal():
    bars = market()
    assert not signals(bars[:10])  # No third confirmation candle yet.
    prefix = signals(bars[:11])
    assert prefix == signals(bars)
    changed = bars[:11] + [b.model_copy(update={"high": 500, "close": 400}) for b in bars[11:]]
    assert signals(changed)[0] == prefix[0]


def test_partial_4h_and_missing_reference_never_confirm():
    bars = market()
    assert signals(bars[:5] + bars[6:]) == []
    assert signals(bars, {"ES": reference(bars)[1:]}) == []
    assert signals(bars, {}) == []
    assert len(signals(bars, {}, require_cross_asset=False)) == 1


def test_both_sides_swept_and_preentry_invalidation_reject():
    bars = market()
    bars[4] = bars[4].model_copy(update={"high": 150})
    assert signals(bars) == []
    bars = market()
    bars[8] = bars[8].model_copy(update={"low": 90})
    assert signals(bars) == []


def test_ltf_gap_requires_contiguity_and_new_post_profile_bars():
    bars = market()
    assert signals(bars[:9] + bars[10:]) == []
    assert signals(bars, confirmation_bars=3)  # All three occur after C2 close.
    assert not signals(bars, minimum_body_fraction=0.9)


def test_ny_morning_filter_uses_wall_clock():
    assert signals(market(), ny_morning_only=True) == []


@pytest.mark.parametrize("base", ["2026-01-05T23:00:00+00:00", "2026-07-06T22:00:00+00:00"])
def test_complete_profile_session_grid_tracks_dst(base):
    start = int(datetime.fromisoformat(base).timestamp() * 1000)
    bars = [b.model_copy(update={"time": start+i*HOUR_MS}) for i, b in enumerate(market()[:4])]
    assert list(complete_profiles(bars, HOUR_MS, start+4*HOUR_MS)) == [start]
    assert complete_profiles(bars, HOUR_MS, start+4*HOUR_MS-1) == {}


def test_duplicate_timestamps_rejected():
    bars = market()
    with pytest.raises(ValueError, match="unique"):
        signals([bars[0], *bars])


@pytest.mark.parametrize("start_hour, expected", [(9, 1), (11, 1), (12, 0)])
def test_warmup_profile_can_confirm_inside_window_but_never_before_it(start_hour, expected):
    bars = market()
    found, _ = find_gxt_signals(
        bars, {"ES": reference(bars)}, interval="1h", settings=GxtSettings(entry_trigger="gap"),
        tick_size=0.25, start=BASE + start_hour * HOUR_MS, end=BASE + 14 * HOUR_MS,
    )
    assert len(found) == expected
    assert all(s.evidence.confirmed_at >= BASE + start_hour * HOUR_MS for s in found)


def test_invalidation_during_warmup_still_blocks_entry():
    bars = market()
    bars[8] = bars[8].model_copy(update={"low": 90})
    found, stats = find_gxt_signals(
        bars, {"ES": reference(bars)}, interval="1h", settings=GxtSettings(entry_trigger="gap"),
        tick_size=0.25, start=BASE + 10 * HOUR_MS, end=BASE + 14 * HOUR_MS,
    )
    assert not found
    assert stats["invalidated_before_confirmation"] == 1


class FakeFeed:
    def __init__(self, bars=None, mixed=False, empty_reference=False):
        self.bars = bars or market()
        self.mixed = mixed
        self.empty_reference = empty_reference

    async def get_series_for_analysis(self, symbol, interval, start, end):
        demo = self.mixed and symbol == "ES"
        bars = self.bars if symbol == "NQ" else ([] if self.empty_reference else reference(self.bars))
        return BarsResult(symbol=symbol, interval=interval, provider="demo" if demo else "fixture",
                          cached=True, fallback_active=False, quality="demo" if demo else "cached", bars=bars)


def request(**gxt):
    gxt.setdefault("entry_trigger", old_trigger(gxt))
    gxt.setdefault("require_entry_smt", False)
    return BacktestRequest(
        strategy="gxt_research", primary_symbol="NQ", symbols=["NQ", "ES"], interval="1h",
        selection=SelectionSpec(start_time=BASE, end_time=BASE+14*HOUR_MS),
        search=SearchSettings(lookback_start=BASE, lookback_end=BASE+14*HOUR_MS),
        trade=TradeRules(fee_percent=0, slippage_percent=0, maximum_holding_bars=3),
        gxt=GxtSettings(**gxt),
    )


@pytest.fixture
def isolated_db(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'test.db'}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    @contextmanager
    def sessions():
        with Session(engine) as session:
            yield session
            session.commit()
    monkeypatch.setattr("app.services.gxt_service.session_scope", sessions)
    monkeypatch.setattr("app.services.backtest_service.session_scope", sessions)
    yield
    engine.dispose()


@pytest.mark.asyncio
async def test_run_reload_trade_levels_and_saved_evidence(isolated_db):
    service = BacktestService(FakeFeed())
    result = await service.run(request(), "gxt-test")
    assert len(result.trades) == 1
    trade = result.trades[0]
    assert (trade.entry_time, trade.entry_price) == (BASE+11*HOUR_MS, 109)
    assert (trade.stop_price, trade.target_price, trade.exit_reason) == (97.75, 140, "take_profit")
    assert not result.summary.gxt.trained
    assert result.summary.learned_weights is None
    loaded = await service.load(result.id)
    assert loaded.summary.gxt == result.summary.gxt
    assert loaded.trades == result.trades
    assert loaded.configuration.strategy == "gxt_research"


@pytest.mark.asyncio
@pytest.mark.parametrize('short', [False, True])
async def test_continuation_simulates_and_reloads_real_trade(short, isolated_db):
    service = BacktestService(FakeFeed(continuation_market(short)))
    req = request(sequence_model='c2_continuation', entry_interval='1h')
    result = await service.run(req, 'continuation')
    assert len(result.trades) == 1
    assert result.trades[0].entry_time == BASE+4*HOUR_MS
    assert result.trades[0].exit_reason == 'take_profit'
    assert result.summary.gxt.version == 'gxt-c2-continuation-v2'
    assert (await service.load(result.id)).trades == result.trades


@pytest.mark.asyncio
async def test_rulebook_rejects_hourly_fills_before_fetch():
    req = request(require_rulebook_etf=True, entry_interval="1h")
    req.interval = "5m"
    with pytest.raises(BacktestValidationError, match="rulebook execution"):
        await BacktestService(FakeFeed()).run(req, "rulebook-etf")


@pytest.mark.asyncio
async def test_explicit_execution_interval_overrides_display_chart(isolated_db):
    class CheckingFeed(FakeFeed):
        async def get_series_for_analysis(self, symbol, interval, start, end):
            assert interval == '1h'
            return await super().get_series_for_analysis(symbol, interval, start, end)
    req = request(sequence_model='c2_continuation', entry_interval='1h')
    req.interval = '4h'
    result = await BacktestService(CheckingFeed(continuation_market())).run(req, 'entry-timeframe')
    assert result.interval == result.configuration.interval == '1h'
    assert result.trades


@pytest.mark.asyncio
async def test_gap_open_reward_risk_skips_without_retargeting(isolated_db):
    bars = market()
    bars[11] = bars[11].model_copy(update={"open": 135, "high": 138, "low": 130, "close": 134})
    result = await BacktestService(FakeFeed(bars)).run(request(), "gap")
    assert result.trades == []
    assert result.summary.skipped_matches == 1
    assert "reward/risk" in next(iter(result.summary.gxt.skipped.values()))
    assert "reward/risk" in result.summary.sample_size_warning


@pytest.mark.asyncio
async def test_incomplete_profiles_report_missing_history_instead_of_completed_zero_trades():
    with pytest.raises(BacktestValidationError, match="Insufficient GXT history"):
        await BacktestService(FakeFeed(market()[:7])).run(request(), "incomplete")


@pytest.mark.asyncio
async def test_unmatched_timestamps_report_coverage_error():
    class MisalignedFeed(FakeFeed):
        async def get_series_for_analysis(self, symbol, interval, start, end):
            result = await super().get_series_for_analysis(symbol, interval, start, end)
            if symbol == "ES":
                result.bars = [b.model_copy(update={"time": b.time + 60_000}) for b in result.bars]
            return result
    with pytest.raises(BacktestValidationError, match="not synchronized"):
        await BacktestService(MisalignedFeed()).run(request(), "misaligned")


@pytest.mark.asyncio
async def test_valid_zero_trade_run_explains_cross_asset_rejections(isolated_db):
    class SameSweepFeed(FakeFeed):
        async def get_series_for_analysis(self, symbol, interval, start, end):
            result = await super().get_series_for_analysis(symbol, interval, start, end)
            result.bars = [b.model_copy(update={"symbol": symbol}) for b in market()]
            return result
    result = await BacktestService(SameSweepFeed()).run(request(), "same-sweep")
    assert result.trades == []
    assert result.summary.gxt.diagnostics["no_cross_asset_divergence"] == 1
    assert "Every sweep/reclaim profile failed" in result.summary.sample_size_warning


@pytest.mark.asyncio
async def test_trade_stops_at_missing_history(isolated_db):
    bars = market()
    result = await BacktestService(FakeFeed(bars[:12]+bars[13:])).run(request(), "gap")
    assert result.trades[0].exit_reason == "end_of_data"
    assert result.trades[0].exit_time == bars[11].time


@pytest.mark.asyncio
@pytest.mark.parametrize("short", [False, True])
async def test_ambiguous_stop_and_target_conservative(short, isolated_db):
    bars = market(short)
    bars[11] = bars[11].model_copy(update={"high": 150, "low": 50})
    result = await BacktestService(FakeFeed(bars)).run(request(), "ambiguous")
    assert result.trades[0].exit_reason == "stop_loss"
    assert result.trades[0].same_bar_ambiguity


@pytest.mark.asyncio
@pytest.mark.parametrize("feed, error", [(FakeFeed(mixed=True), "synthetic"), (FakeFeed(empty_reference=True), "comparison")])
async def test_unusable_comparisons_are_explicit_errors(feed, error):
    with pytest.raises(BacktestValidationError, match=error):
        await BacktestService(feed).run(request(), "bad-source")


@pytest.mark.asyncio
async def test_weight_learning_cannot_masquerade_as_gxt():
    req = request()
    req.learning.enabled = True
    with pytest.raises(BacktestValidationError, match="does not train"):
        await BacktestService(FakeFeed()).run(req, "training")


# ---- CISD entry: the first close through the open of the last opposite candle.

def cisd_market(short=False):
    """Miles's sequence (call of 28 Nov) on 1H bars, as a long.

    C1 (bars 0-3) and C2 (bars 4-7) form the 4H sweep-and-reclaim. After C2
    closes, two down-close candles each move the line down to their own open
    (100.2, then 99.2); bar 10 closes above 99.2 and that close is the CISD.
    """
    rows = [(110, 140, 100, 110)] * 4 + [
        (100, 101, 99.5, 100.5), (100.5, 101, 98, 99),        # last down-close in C2: open 100.5
        (99, 100.4, 98.5, 100), (100, 100.45, 99.5, 100.2),   # no close above 100.5 inside C2
        (100.2, 100.3, 99, 99.2), (99.2, 99.4, 98.6, 98.8),   # line moves to 100.2, then 99.2
        (98.8, 99.9, 98.7, 99.6),                             # close 99.6 > 99.2: CISD
        (99.6, 101, 99.5, 100.8), (100.8, 102, 100.5, 101.5), (101.5, 103, 101, 102.5),
    ]
    if short:
        rows = [(200-o, 200-l, 200-h, 200-c) for o, h, l, c in rows]
    return [Candle(symbol="NQ", time=BASE+i*HOUR_MS, open=o, high=h, low=l, close=c)
            for i, (o, h, l, c) in enumerate(rows)]


@pytest.mark.parametrize("short", [False, True])
def test_cisd_enters_on_the_close_through_the_last_opposite_candle(short):
    found = signals(cisd_market(short), entry_trigger="cisd")
    assert len(found) == 1
    e = found[0].evidence
    assert e.direction == ("short" if short else "long")
    assert e.signal_bar_time == BASE + 10 * HOUR_MS          # the candle that closed through
    assert e.confirmed_at == BASE + 11 * HOUR_MS             # known at its close
    # The line moved with each new opposite candle: not C2's 100.5, not 100.2.
    assert e.cisd_level == (200 - 99.2 if short else 99.2)
    assert e.cisd_candle_time == BASE + 9 * HOUR_MS
    assert e.gap_bottom is None and e.gap_top is None
    assert "CISD" in e.steps[3]


def test_cisd_is_the_default_trigger():
    assert GxtSettings().entry_trigger == "cisd"
    assert signals(cisd_market(), entry_trigger="cisd") == find_gxt_signals(
        cisd_market(), {"ES": reference(cisd_market())}, interval="1h",
        settings=GxtSettings(require_entry_smt=False),
        tick_size=0.25, start=BASE, end=BASE + 14 * HOUR_MS,
    )[0]


def test_cisd_is_causal():
    bars = cisd_market()
    assert not signals(bars[:10], entry_trigger="cisd")      # bar 10 has not closed yet
    prefix = signals(bars[:11], entry_trigger="cisd")
    assert prefix == signals(bars, entry_trigger="cisd")
    changed = bars[:11] + [b.model_copy(update={"high": 139, "close": 130}) for b in bars[11:]]
    assert signals(changed, entry_trigger="cisd") == prefix


def test_cisd_without_a_close_through_never_enters():
    bars = cisd_market()
    # Bar 10 closes at 99.1, still below the 99.2 line: no change in state.
    bars[10] = bars[10].model_copy(update={"close": 99.1, "high": 99.3})
    bars = bars[:11]
    assert not signals(bars, entry_trigger="cisd")


def test_cisd_spent_inside_c2_is_not_chased_after_c2_closes():
    bars = cisd_market()
    # C2's last candle already closes above the 100.5 line, so that break
    # happened before the 4H context existed. With no new down-close candle
    # after C2, there is nothing left to break.
    bars[7] = bars[7].model_copy(update={"close": 100.8, "high": 101})
    rising = [(100.8, 101.5, 100.7, 101.4), (101.4, 102, 101.3, 101.9), (101.9, 103, 101.8, 102.8)]
    bars = bars[:8] + [Candle(symbol="NQ", time=BASE+(8+i)*HOUR_MS, open=o, high=h, low=l, close=c)
                       for i, (o, h, l, c) in enumerate(rising)]
    assert not signals(bars, entry_trigger="cisd")


def test_cisd_stop_or_target_before_the_close_cancels():
    bars = cisd_market()
    bars[9] = bars[9].model_copy(update={"low": 97.5})       # stop 97.75 trades first
    assert not signals(bars, entry_trigger="cisd")


@pytest.mark.asyncio
async def test_cisd_trade_fills_at_the_cisd_close(isolated_db):
    service = BacktestService(FakeFeed(cisd_market()))
    result = await service.run(request(entry_trigger="cisd"), "cisd")
    assert len(result.trades) == 1
    trade = result.trades[0]
    # Next open after the CISD candle == that candle's close (99.6).
    assert (trade.entry_time, trade.entry_price) == (BASE + 11 * HOUR_MS, 99.6)
    assert (trade.stop_price, trade.target_price) == (97.75, 140)
    evidence = result.summary.gxt.evidence[trade.pattern_match_id]
    assert evidence.cisd_level == 99.2


def continuation_cisd_market(short=False):
    """1H continuation setup followed by a CISD on 15m candles in the new 4H.

    15m bars. The prior 4H (bars 0-15) ends with 1H C1 (bars 8-11) and 1H C2
    (bars 12-15); C2 sweeps C1's low and closes back inside. The new 4H opens
    at bar 16: two down-closes move the line to 103.8, bar 18 closes above it.
    """
    rows = ([(110, 140, 100, 112)] * 4 + [(112, 118, 108, 110)] * 4      # early hours of the 4H
            + [(110, 110.5, 105, 106), (106, 109, 105, 105.5), (105.5, 107, 104, 105), (105, 108, 104, 104.5)]  # C1: low 104
            + [(104, 104.5, 99.5, 100.5), (100.5, 104, 100, 103), (103, 105, 102.5, 104.5), (104.5, 106, 104, 105.5)]  # C2
            + [(105.5, 105.8, 104, 104.2), (104.2, 104.4, 103.4, 103.8),   # line: 105.5, then 104.2
               (103.8, 105.2, 103.7, 105),                               # close 105 > 104.2: CISD
               (105, 107, 104.8, 106.5), (106.5, 108, 106, 107.5), (107.5, 109, 107, 108.5)])
    if short:
        rows = [(200-o, 200-l, 200-h, 200-c) for o, h, l, c in rows]
    step = 15 * 60_000
    return [Candle(symbol="NQ", time=BASE+i*step, open=o, high=h, low=l, close=c)
            for i, (o, h, l, c) in enumerate(rows)]


@pytest.mark.parametrize("short", [False, True])
def test_continuation_waits_for_cisd_instead_of_the_blind_4h_open(short):
    bars = continuation_cisd_market(short)
    step = 15 * 60_000
    run = lambda trigger: find_gxt_signals(
        bars, {"ES": reference(bars)}, interval="15m",
        settings=GxtSettings(sequence_model="c2_continuation", entry_trigger=trigger,
                             require_cross_asset=False, require_entry_smt=False),
        tick_size=0.25, start=BASE, end=bars[-1].time + step,
    )[0]
    blind = run("4h_open")
    assert len(blind) == 1 and blind[0].evidence.confirmed_at == BASE + 16 * step
    found = run("cisd")
    assert len(found) == 1
    e = found[0].evidence
    assert e.direction == ("short" if short else "long")
    assert e.signal_bar_time == BASE + 18 * step
    assert e.confirmed_at == BASE + 19 * step
    assert e.cisd_level == (200 - 104.2 if short else 104.2)
    assert e.cisd_candle_time == BASE + 17 * step
    assert e.stop_price == blind[0].evidence.stop_price          # stop still beyond 1H C2
    assert any("CISD" in step_text for step_text in e.steps)


def test_trigger_must_fit_its_model():
    with pytest.raises(ValueError, match="gap"):
        GxtSettings(sequence_model="c2_continuation", entry_trigger="gap")
    with pytest.raises(ValueError, match="4H-open"):
        GxtSettings(sequence_model="legacy_gap", entry_trigger="4h_open")


# ---- Two-stage SMT, stage two: a valid entry-timeframe swing SMT before the CISD.

def smt_reference(bars, short=False):
    """ES that joins neither the 4H sweep (stage one) nor NQ's entry-timeframe
    low: NQ's second swing low (bar 9) holds above its first (bar 5) while ES
    breaks lower at the same hours -- a bullish swing SMT."""
    lows = {4: 199, 5: 196, 6: 198, 7: 199, 8: 198, 9: 195, 10: 197}
    out = []
    for i, b in enumerate(reference(bars)):
        low = lows.get(i, b.low)
        bar = b.model_copy(update={"low": low})
        if short:
            bar = bar.model_copy(update={"open": 400 - b.open, "close": 400 - b.close,
                                         "high": 400 - low, "low": 400 - b.high})
        out.append(bar)
    return out


@pytest.mark.parametrize("short", [False, True])
def test_entry_smt_is_required_before_the_cisd(short):
    bars = cisd_market(short)
    found = signals(bars, {"ES": smt_reference(bars, short)}, entry_trigger="cisd", require_entry_smt=True)
    assert len(found) == 1
    e = found[0].evidence
    assert e.entry_smt_symbols == ["ES"]
    assert (e.entry_smt_start_time, e.entry_smt_end_time) == (BASE + 5 * HOUR_MS, BASE + 9 * HOUR_MS)
    assert e.entry_smt_end_time < e.confirmed_at
    profile, entry = e.smt_witnesses
    assert (profile.stage, profile.interval, profile.primary_start_price) == ("profile", "4h", e.swept_level)
    assert (entry.stage, entry.reference_symbol, entry.interval) == ("entry", "ES", "1h")
    field = "high" if short else "low"
    ref = smt_reference(bars, short)
    assert (entry.primary_start_price, entry.primary_end_price) == (getattr(bars[5], field), getattr(bars[9], field))
    assert (entry.reference_start_price, entry.reference_end_price) == (getattr(ref[5], field), getattr(ref[9], field))
    assert e.cisd_close_price == next(b.close for b in bars if b.time == e.signal_bar_time)


def test_cisd_without_entry_smt_is_rejected_once():
    bars = cisd_market()
    found, stats = find_gxt_signals(
        bars, {"ES": reference(bars)}, interval="1h", settings=GxtSettings(require_entry_smt=True),
        tick_size=0.25, start=BASE, end=BASE + 14 * HOUR_MS,
    )
    assert not found
    assert stats["no_entry_smt"] == 1
    assert GxtSettings().require_entry_smt is True


def test_two_stage_smt_follows_the_model_unless_set():
    # Miles's rulebook (12 Dec 2026): reversals take two stages, continuation one.
    assert GxtSettings(sequence_model="legacy_gap").require_entry_smt is True
    assert GxtSettings(sequence_model="c2_continuation").require_entry_smt is False
    assert GxtSettings(sequence_model="c2_continuation", require_entry_smt=True).require_entry_smt is True
    assert GxtSettings(sequence_model="legacy_gap", require_entry_smt=False).require_entry_smt is False


def test_a_setup_whose_cisd_never_comes_is_counted():
    # Before 12 Dec this exit left no counter, so a zero-trade run could not
    # say why. The data ends one candle before the CISD that would confirm.
    bars = cisd_market()
    settings = GxtSettings(require_entry_smt=False)
    found, _ = find_gxt_signals(bars, {"ES": reference(bars)}, interval="1h", settings=settings,
                                tick_size=0.25, start=BASE, end=BASE + 14 * HOUR_MS)
    cisd_bar = found[0].evidence.signal_bar_time
    found, stats = find_gxt_signals(bars, {"ES": reference(bars)}, interval="1h", settings=settings,
                                    tick_size=0.25, start=BASE, end=cisd_bar)
    assert not found
    assert stats["no_confirmation_before_expiry"] == 1


# ---- Miles's notes, 12 Dec 2026: previous-day levels, PSP, C2 body, killzones ----

def with_history(bars, day_high=120.0, day_low=120.0, flat=120.0):
    """Two session days of flat hourly bars before `bars` (BASE is 18:00 New York,
    a session-day start). The first is never used (it may be partial); the
    second, the previous day, gets one candle with the given high and low."""
    history = []
    for i in range(48, 0, -1):
        time = BASE - i * HOUR_MS
        high, low = (day_high, day_low) if i == 12 else (flat, flat)
        history.append(Candle(symbol=bars[0].symbol, time=time, open=flat, high=max(high, flat), low=min(low, flat), close=flat))
    return history + bars


def run(bars, refs=None, **settings):
    settings.setdefault("entry_trigger", old_trigger(settings))
    settings.setdefault("require_entry_smt", False)
    return find_gxt_signals(
        bars, {"ES": reference(bars)} if refs is None else refs, interval="1h",
        settings=GxtSettings(**settings), tick_size=0.25,
        start=BASE, end=bars[-1].time + HOUR_MS,
    )


def test_key_level_needs_c2_to_reach_the_previous_day_low():
    # market(): C2's low is 98.
    found, _ = run(with_history(market(), day_low=98.5), require_key_level=True)
    assert found and found[0].evidence.key_level == 98.5
    found, stats = run(with_history(market(), day_low=90), require_key_level=True)
    assert not found and stats["key_level_rejected"] == 1


def test_key_level_without_a_full_previous_day_is_counted():
    found, stats = run(market(), require_key_level=True)
    assert not found and stats["missing_previous_day"] >= 1


def test_previous_day_target_replaces_the_setup_extreme():
    found, _ = run(with_history(market(), day_high=130), target_mode="previous_day")
    assert found[0].evidence.target_price == 130
    assert found[0].evidence.target_source == "previous_day"
    # A previous-day high below C2's close (104) is behind the trade.
    found, stats = run(with_history(market(), day_high=103.5, flat=103), target_mode="previous_day")
    assert not found and stats["previous_day_target_behind"] == 1
    assert run(market())[0][0].evidence.target_source == "setup"


def test_evidence_text_names_the_target_that_was_used():
    # BUG-Miles-02: the execution step said "opposite C1 extreme" also when the
    # previous day's extreme was the target.
    found, _ = run(with_history(market(), day_high=130), target_mode="previous_day")
    text = " ".join(found[0].evidence.steps)
    assert "target the previous day's extreme" in text
    assert "opposite C1 extreme" not in text
    default = " ".join(run(market())[0][0].evidence.steps)
    assert "target the opposite C1 extreme" in default


def test_psp_and_leading_lagging_are_recorded():
    # ES never takes C1's low and closes down while NQ's C2 closes up.
    found, _ = run(market())
    e = found[0].evidence
    assert e.psp_symbols == ["ES"]
    assert e.leading_symbols == ["NQ"] and e.lagging_symbols == ["ES"]


def test_continuation_c2_body_rule_is_optional():
    bars = continuation_market()
    c2 = bars[3]
    bars[3] = Candle(symbol=c2.symbol, time=c2.time, open=107, high=109, low=98, close=106)  # down body
    assert run(bars, sequence_model="c2_continuation")[0]
    found, stats = run(bars, sequence_model="c2_continuation", require_c2_body=True)
    assert not found and stats["wrong_c2_body_direction"] == 1


def test_killzones_filter_the_confirmation_time():
    from app.analysis.sessions import SESSIONS, local_minute
    found, _ = run(market())
    minute = local_minute(found[0].evidence.confirmed_at)
    inside = [k for k, w in SESSIONS.items() if w.contains_minute(minute)]
    outside = [k for k, w in SESSIONS.items() if not w.contains_minute(minute)]
    found, stats = run(market(), killzones=outside)
    assert not found and stats["outside_killzone"] >= 1
    if inside:
        found, _ = run(market(), killzones=inside)
        assert found[0].evidence.killzone == SESSIONS[inside[0]].label


# --- Hold through the session break (BUG-Miles-01, 13 Dec 2026) -------------
# Seeded demo prices, 1 Jun to 25 Jul 2026, 5m, previous-day target: five of
# eleven trades are still open at the daily break. Two of them (22 Jun and
# 6 Jul) reach their stop or target within a day of it.

def _demo_break_request(**gxt):
    from app.models.schemas import TradeRules as Rules
    start = int(datetime.fromisoformat("2026-06-01T00:00:00+00:00").timestamp() * 1000)
    end = int(datetime.fromisoformat("2026-07-25T00:00:00+00:00").timestamp() * 1000)
    return BacktestRequest(
        strategy="gxt_research", primary_symbol="NQ", symbols=["NQ", "ES"], interval="5m",
        selection=SelectionSpec(start_time=start, end_time=end),
        search=SearchSettings(lookback_start=start, lookback_end=end),
        trade=Rules(fee_percent=0, slippage_percent=0, maximum_holding_bars=288),
        gxt=GxtSettings(entry_interval="5m", sequence_model="legacy_gap", entry_trigger="cisd",
                        require_cross_asset=False, require_entry_smt=False,
                        target_mode="previous_day", **gxt),
    )


def _demo_series():
    from app.services.demo_data import build_demo_dataset, candles_from_rows
    return {s: candles_from_rows(s, build_demo_dataset(s)["bars"]) for s in ("NQ", "ES")}


def _demo_feed(series=None):
    series = series or _demo_series()

    class Feed:
        async def get_series_for_analysis(self, symbol, interval, start, end):
            return BarsResult(symbol=symbol, interval=interval, provider="demo", cached=True,
                              fallback_active=False, quality="demo", bars=series[symbol])
    return Feed()


def _ny(ms):
    from zoneinfo import ZoneInfo
    return datetime.fromtimestamp(ms / 1000, ZoneInfo("America/New_York")).strftime("%m-%d %H:%M")


@pytest.mark.asyncio
async def test_default_still_cuts_open_trades_at_the_session_break(isolated_db):
    result = await BacktestService(_demo_feed()).run(_demo_break_request(), "break-default")
    assert result.configuration.gxt.hold_through_session_break is False
    cut = [t for t in result.trades if t.exit_reason == "end_of_data"]
    assert len(result.trades) == 11 and len(cut) == 5
    assert {_ny(t.exit_time)[6:] for t in cut} == {"16:55"}
    # The total keeps its old meaning; the break is a part of it.
    assert result.summary.gxt.diagnostics["trades_truncated_by_data"] == 5
    assert result.summary.gxt.diagnostics["of_which_cut_at_session_break"] == 5
    assert any("5 trade(s) were closed at the last bar before the daily session break" in q
               for q in result.summary.data_quality)


@pytest.mark.asyncio
async def test_hold_through_session_break_lets_the_five_trades_finish(isolated_db):
    cut = await BacktestService(_demo_feed()).run(_demo_break_request(), "break-default")
    held = await BacktestService(_demo_feed()).run(
        _demo_break_request(hold_through_session_break=True), "break-hold")
    assert len(held.trades) == 11
    assert "trades_truncated_by_data" not in held.summary.gxt.diagnostics
    assert any("Weekends and holidays still close a trade" in q for q in held.summary.data_quality)
    assert all(t.exit_reason != "end_of_data" for t in held.trades)
    cut_entries = {t.entry_time: t for t in cut.trades if t.exit_reason == "end_of_data"}
    after = {t.entry_time: t for t in held.trades if t.entry_time in cut_entries}
    assert len(after) == 5
    assert all(after[k].exit_time > cut_entries[k].exit_time for k in cut_entries)
    # The two the hunter found: 22 Jun hits its stop at 18:00 (right after the
    # reopen) and 6 Jul reaches its target at 23:00 New York.
    outcomes = {_ny(t.exit_time): t.exit_reason for t in after.values()}
    assert outcomes["06-22 18:00"] == "stop_loss"
    assert outcomes["07-06 23:00"] == "take_profit"
    # Trades that never reached the break are identical in both modes.
    same = {(t.entry_time, t.exit_time, t.exit_reason) for t in cut.trades if t.exit_reason != "end_of_data"}
    assert same <= {(t.entry_time, t.exit_time, t.exit_reason) for t in held.trades}


def test_only_the_daily_halt_counts_as_the_break():
    from app.services.gxt_service import _is_daily_break
    step = 5 * 60_000
    def t(text):
        return int(datetime.fromisoformat(text).timestamp() * 1000)
    # Tuesday 16:55 -> 18:00 New York: the daily halt (16:00-17:00 Chicago).
    assert _is_daily_break(t("2026-06-23T20:55:00+00:00"), t("2026-06-23T22:00:00+00:00"), step)
    # Friday close to Sunday reopen: the weekend, not the break.
    assert not _is_daily_break(t("2026-06-26T20:55:00+00:00"), t("2026-06-28T22:00:00+00:00"), step)
    # Friday's own 16:00 halt is the start of the weekend.
    assert not _is_daily_break(t("2026-06-26T20:55:00+00:00"), t("2026-06-26T22:00:00+00:00"), step)
    # A holiday (Thanksgiving 2026: closed from 12:00 Chicago) is not the break.
    assert not _is_daily_break(t("2026-11-26T17:55:00+00:00"), t("2026-11-26T23:00:00+00:00"), step)
    # A hole in the middle of Tuesday's session is missing history.
    assert not _is_daily_break(t("2026-06-23T14:00:00+00:00"), t("2026-06-23T14:15:00+00:00"), step)
    # A break that is cut short at one end is still missing history.
    assert not _is_daily_break(t("2026-06-23T20:55:00+00:00"), t("2026-06-23T22:30:00+00:00"), step)


@pytest.mark.asyncio
async def test_held_trade_fills_at_the_reopen_open_when_price_gaps(isolated_db):
    # Holding across the break is not risk free: the reopen bar can open beyond
    # the stop or target, and the fill is that open, never the level itself.
    series = _demo_series()
    cut = await BacktestService(_demo_feed(series)).run(_demo_break_request(), "gap-cut")
    held = await BacktestService(_demo_feed(series)).run(
        _demo_break_request(hold_through_session_break=True), "gap-held")
    cut_by_entry = {t.entry_time: t for t in cut.trades if t.exit_reason == "end_of_data"}
    nq = series["NQ"]
    index = {c.time: i for i, c in enumerate(nq)}
    forced = 0
    for trade in held.trades:
        c = cut_by_entry.get(trade.entry_time)
        if c is None:
            continue
        reopen = index[c.exit_time] + 1
        for kind in ("stop", "target"):
            level = trade.stop_price if kind == "stop" else trade.target_price
            beyond = (kind == "target") == (trade.direction == "long")
            gap_open = level + (25.0 if beyond else -25.0)
            bars = list(nq)
            bar = bars[reopen]
            bars[reopen] = bar.model_copy(update={
                "open": gap_open, "high": max(bar.high, gap_open), "low": min(bar.low, gap_open)})
            forced_run = await BacktestService(_demo_feed({**series, "NQ": bars})).run(
                _demo_break_request(hold_through_session_break=True), f"gap-{kind}")
            same = next(x for x in forced_run.trades if x.entry_time == trade.entry_time)
            assert same.exit_time == bar.time
            assert same.exit_reason == ("stop_loss" if kind == "stop" else "take_profit")
            assert same.exit_price == pytest.approx(gap_open)
            assert same.exit_price != pytest.approx(level)
            forced += 1
    assert forced >= 8


@pytest.mark.asyncio
async def test_hold_setting_does_not_hide_genuinely_missing_history(isolated_db):
    bars = market()
    result = await BacktestService(FakeFeed(bars[:12] + bars[13:])).run(
        request(hold_through_session_break=True), "gap-hold")
    assert result.trades[0].exit_reason == "end_of_data"
    assert result.trades[0].exit_time == bars[11].time
    assert result.summary.gxt.diagnostics["of_which_cut_at_session_break"] == 0
    assert result.summary.gxt.diagnostics["trades_truncated_by_data"] == 1
