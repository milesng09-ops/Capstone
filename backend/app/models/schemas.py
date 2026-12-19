"""Pydantic request/response schemas for the public REST API."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, model_validator

from app.analysis.sessions import SESSIONS
from app.models.domain import Candle, Instrument, ProviderStatus
from app.utils.intervals import UnsupportedIntervalError, can_aggregate_from, interval_ms

Direction = Literal["long", "short"]
EntryType = Literal["selection_close", "next_open"]
EntryModel = Literal["any", "immediate", "fib_retrace"]
BiasDirection = Literal["bullish", "bearish", "neutral"]
SESSION_KEYS = frozenset(SESSIONS)
StopLossType = Literal["percentage", "fixed_price", "pattern_extreme", "atr_multiple"]
TakeProfitType = Literal["percentage", "fixed_price", "risk_reward", "liquidity"]
ExitReason = Literal["stop_loss", "take_profit", "timeout", "end_of_data"]


# --------------------------------------------------------------------------
# Health / status
# --------------------------------------------------------------------------
class HealthResponse(BaseModel):
    status: str = "ok"
    provider: str
    fallback_active: bool
    database: str
    version: str
    environment: str


class ProviderStatusResponse(BaseModel):
    active_provider: str
    requested_provider: str
    fallback_active: bool
    fallback_reason: str | None = None
    massive_api_key_configured: bool
    providers: list[ProviderStatus]
    fallback_history: list["FallbackEvent"] = Field(default_factory=list)


class FallbackEvent(BaseModel):
    timestamp_ms: int
    from_provider: str
    to_provider: str
    reason: str


class SymbolsResponse(BaseModel):
    symbols: list[Instrument]


class BarsResponse(BaseModel):
    symbol: str
    interval: str
    provider: str
    cached: bool
    fallback_active: bool = False
    fallback_reason: str | None = None
    quality: str = "cached"
    rate_limited: bool = False
    retry_after_seconds: float | None = None
    bars: list[Candle]


class CacheStatsResponse(BaseModel):
    total_candles: int
    per_symbol: list["CacheSymbolStat"]
    database_path: str
    last_fetch_ms: int | None = None


class CacheSymbolStat(BaseModel):
    symbol: str
    interval: str
    candles: int
    first_time: int | None
    last_time: int | None
    provider: str | None


# --------------------------------------------------------------------------
# ICT analysis
# --------------------------------------------------------------------------
class SwingPointOut(BaseModel):
    symbol: str
    kind: Literal["high", "low"]
    time: int
    price: float
    #: Bar at which the pivot became knowable. Trading rules must use this.
    confirmed_time: int
    strength: int


class FairValueGapOut(BaseModel):
    symbol: str
    direction: Literal["bullish", "bearish"]
    time: int
    start_time: int
    end_time: int
    bottom: float
    top: float
    midpoint: float
    size: float
    size_percent: float
    mitigated: bool
    mitigated_time: int | None = None
    filled: bool
    filled_time: int | None = None
    #: 0.0 untouched .. 1.0 fully filled.
    penetration: float


class SmtDivergenceOut(BaseModel):
    kind: Literal["high", "low"]
    bias: Literal["bearish", "bullish"]
    primary_symbol: str
    reference_symbol: str
    start_time: int
    end_time: int
    primary_start_price: float
    primary_end_price: float
    reference_start_price: float
    reference_end_price: float
    leading_symbol: str
    lagging_symbol: str
    validity: Literal["swing_pair", "fvg_edge", "unconfirmed"]
    valid: bool
    confirmed_time: int
    inside_fair_value_gap: bool
    fair_value_gap_time: int | None = None
    strength: float
    separation_bars: int


class LiquidityPoolOut(BaseModel):
    """A shelf of equal highs or lows, as the chart draws it."""

    kind: Literal["high", "low"]
    symbol: str
    #: The level: the highest high of a high shelf, the lowest low of a low
    #: one. Clearing this price takes the whole shelf.
    price: float
    #: First and last pivot in the shelf -- where the zone is drawn from.
    start_time: int
    end_time: int
    #: When the shelf became knowable: its last pivot's confirmation bar.
    formed_time: int
    #: How many pivots formed it. More is more resting liquidity.
    touch_count: int
    #: Price range across the pivots; tight is the "low resistance" shelf.
    spread: float
    spread_percent: float
    swept: bool
    swept_time: int | None = None


class IctAnalysisResponse(BaseModel):
    symbol: str
    interval: str
    from_time: int
    to_time: int
    provider: str
    bars_analysed: int
    swing_strength: int
    reference_symbols: list[str] = Field(default_factory=list)
    swing_points: list[SwingPointOut] = Field(default_factory=list)
    fair_value_gaps: list[FairValueGapOut] = Field(default_factory=list)
    smt_divergences: list[SmtDivergenceOut] = Field(default_factory=list)
    liquidity_pools: list[LiquidityPoolOut] = Field(default_factory=list)
    #: Non-fatal notes: truncation, symbols that could not be compared, etc.
    warnings: list[str] = Field(default_factory=list)


# --------------------------------------------------------------------------
# Backtests
# --------------------------------------------------------------------------
class SelectionSpec(BaseModel):
    start_time: int = Field(..., description="Unix ms, inclusive")
    end_time: int = Field(..., description="Unix ms, inclusive")

    @model_validator(mode="after")
    def _check_order(self) -> "SelectionSpec":
        if self.end_time <= self.start_time:
            raise ValueError("selection.end_time must be greater than start_time")
        return self


class TradeRules(BaseModel):
    direction: Direction = "long"
    entry_type: EntryType = "selection_close"
    stop_loss_type: StopLossType = "percentage"
    stop_loss_value: float = Field(1.0, allow_inf_nan=False)
    take_profit_type: TakeProfitType = "risk_reward"
    take_profit_value: float = Field(2.0, allow_inf_nan=False)
    maximum_holding_bars: int = Field(24, ge=1, le=2000)
    fee_percent: float = Field(0.02, ge=0, le=5)
    slippage_percent: float = Field(0.01, ge=0, le=5)
    allow_overlapping_trades: bool = True
    atr_period: int = Field(14, ge=2, le=200)

    @model_validator(mode="after")
    def _check_values(self) -> "TradeRules":
        if self.stop_loss_type in {"percentage", "atr_multiple"} and self.stop_loss_value <= 0:
            raise ValueError("stop_loss_value must be greater than 0")
        if (
            self.take_profit_type in {"percentage", "risk_reward", "liquidity"}
            and self.take_profit_value <= 0
        ):
            raise ValueError("take_profit_value must be greater than 0")
        if self.stop_loss_type == "fixed_price" and self.stop_loss_value <= 0:
            raise ValueError("stop_loss_value must be a positive price")
        if self.take_profit_type == "fixed_price" and self.take_profit_value <= 0:
            raise ValueError("take_profit_value must be a positive price")
        return self


class DetectorFilters(BaseModel):
    """Conditions a match must meet at its entry bar to be traded at all.

    All off by default: a run that asks for nothing behaves exactly as it did
    before detectors could decide anything.
    """

    #: The entry price sat inside a fair value gap that was unfilled at the
    #: time. Containment, not mere presence -- a gap elsewhere on the chart
    #: says nothing about this entry.
    require_fair_value_gap: bool = False
    #: Narrow that gap condition to the deeper half of the zone -- consequent
    #: encroachment. "You either hit the gap, get a setup, and then move up.
    #: Or you hit the middle line of the gap, then set up, then move up": two
    #: entries off one zone, and this asks for the second. Has no effect
    #: unless `require_fair_value_gap` is on, since it only narrows it.
    gap_past_midpoint: bool = False
    #: A valid SMT divergence had been confirmed within `within_bars`.
    require_smt_divergence: bool = False
    #: A swing point had been confirmed within `within_bars`.
    require_swing_point: bool = False
    #: A shelf of equal highs or lows had been swept within `within_bars`.
    #: The stop-hunt setup: price clears the level, takes the orders resting
    #: beyond it, and turns back. Measured from the sweep, not from when the
    #: shelf formed -- a level can stand for weeks and the event is it going.
    require_liquidity_sweep: bool = False
    #: How recently a swing, divergence or sweep must have happened to count
    #: as this trade's reason. Does not apply to gaps, which stay live until
    #: filled however long that takes.
    within_bars: int = Field(10, ge=1, le=500)
    #: Require each detector to point the same way as the trade: a long wants
    #: a bullish gap, a bullish divergence, a swing low, and the lows swept.
    align_with_direction: bool = True
    #: Confirmation width for swing detection, which also feeds SMT and the
    #: liquidity shelves -- both are built from confirmed pivots.
    swing_strength: int = Field(2, ge=1, le=20)
    #: How far apart two pivots may sit and still be read as one level, as a
    #: percentage of price. See `app.analysis.liquidity`.
    liquidity_tolerance_percent: float = Field(0.03, ge=0.0, le=5.0)
    #: Pivots needed before a level counts as a shelf.
    liquidity_min_touches: int = Field(2, ge=2, le=10)

    # ---- higher-timeframe bias ------------------------------------------
    #: Only take entries the higher timeframe is behind: longs while it is
    #: bullish, shorts while it is bearish. A timeframe that has not yet
    #: broken structure either way is behind nothing, and takes no trades.
    #: Needs `BacktestRequest.higher_timeframe` to say which timeframe.
    require_higher_timeframe_bias: bool = False

    # ---- reaction quality -----------------------------------------------
    #: The bar at the level has to look like a rejection: closed back through
    #: its own open, with a wick and a move worth the name.
    require_reaction: bool = False
    #: Rejection wick as a share of the bar's whole range.
    min_wick_ratio: float = Field(0.5, ge=0.0, le=1.0)
    #: How far price came back off the extreme, as a percentage of price.
    #: 0 asks only for the shape, which is the weaker claim.
    min_reaction_percent: float = Field(0.0, ge=0.0, le=50.0)

    # ---- which entry off the level ---------------------------------------
    #: `immediate` turns straight off the level; `fib_retrace` waits for
    #: price to come back into the retracement of the last swing leg. `any`
    #: is the behaviour before there was a choice.
    entry_model: EntryModel = "any"
    #: The retracement band, as fractions of the leg. The default is the
    #: 0.62-0.79 optimal trade entry.
    fib_low: float = Field(0.62, ge=0.0, le=1.0)
    fib_high: float = Field(0.79, ge=0.0, le=1.0)

    # ---- time of day ------------------------------------------------------
    #: Named killzones an entry must fall inside. Empty means no filter at
    #: all -- not "every session", which would behave the same today but
    #: would quietly start excluding trades the moment a session is added.
    sessions: list[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def _check_bands(self) -> "DetectorFilters":
        if self.fib_low > self.fib_high:
            raise ValueError("detectors.fib_low must not exceed fib_high")
        unknown = [key for key in self.sessions if key not in SESSION_KEYS]
        if unknown:
            raise ValueError(
                "detectors.sessions contains unknown sessions: " + ", ".join(unknown)
            )
        return self

    @property
    def any_required(self) -> bool:
        return (
            self.require_fair_value_gap
            or self.require_smt_divergence
            or self.require_swing_point
            or self.require_liquidity_sweep
            or self.require_higher_timeframe_bias
            or self.require_reaction
            or self.entry_model == "fib_retrace"
            or bool(self.sessions)
        )



class LearningSettings(BaseModel):
    """Phase two: fit the similarity weights instead of taking them as given.

    Off by default. When on, the lookback is split in two: the weights are
    fitted on the earlier part and the backtest runs on the later part, so
    the result is never read off the data the model was chosen on.
    """

    enabled: bool = False
    #: Share of the lookback used to fit. The remainder is what the reported
    #: result is measured on, so this trades training signal against the size
    #: of the out-of-sample window.
    train_fraction: float = Field(0.5, ge=0.2, le=0.8)
    #: How many windows across the training half are used as queries.
    #:
    #: Fitting to one selection asks "which weights made *this* window's
    #: neighbours pay", which seven free parameters can answer by memorising
    #: the neighbourhood. Fitting across many asks whether similarity is
    #: predictive at all, which is both the harder question and the one worth
    #: an answer. Set to 1 to fit against the user's own selection alone,
    #: which is the narrower behaviour kept for comparison.
    query_samples: int = Field(60, ge=1, le=400)
    #: Fit three grouped weights -- path, candle, context -- instead of seven
    #: block weights. Fewer parameters against a noisy objective, and a space
    #: small enough to enumerate rather than walk.
    grouped: bool = False
    #: What the fit is asked to maximise across the top matches.
    #:
    #: ``expectancy`` is mean net return, which is what the tool reports --
    #: but it rewards magnitude, so matches landing in volatile stretches
    #: score well whether or not they resemble anything. ``win_rate`` counts
    #: only whether each trade finished up, which removes magnitude from the
    #: objective entirely.
    objective: Literal["expectancy", "win_rate"] = "expectancy"


class LearnedWeightsOut(BaseModel):
    """A fitted weight set and what it is worth.

    The whole model, in full: seven numbers between 0 and 1.
    """

    weights: dict[str, float]
    train_score: float
    #: What the hand-set weights scored on the same training windows.
    default_score: float
    #: False when the fit could not beat the defaults on its own training
    #: data, which means it found nothing.
    improved: bool
    labelled_windows: int
    #: Windows used as queries. 1 means the fit saw only the selection.
    query_windows: int = 1
    top_k: int
    passes: int
    objective: str
    dropped_blocks: list[str] = Field(default_factory=list)
    #: Present for the coarse model: the three numbers actually searched over.
    group_weights: dict[str, float] | None = None
    #: True when the whole space was enumerated rather than walked, so the
    #: result is the best set there is and not merely a local peak.
    exhaustive: bool = False
    #: The same objective on windows the fit never saw. This is the figure
    #: that decides whether the model is worth anything; `improved` above is
    #: only about the data it was fitted to.
    holdout_score: float | None = None
    holdout_default_score: float | None = None
    holdout_windows: int = 0
    #: Mean per-query margin over the hand-set weights, and its uncertainty.
    #: A margin inside its own error bar is the same model with noise on it.
    holdout_margin: float | None = None
    holdout_margin_stderr: float | None = None
    #: "better" | "indistinguishable" | "worse". `None` when nothing was
    #: measured, which is not the same as measuring no difference.
    holdout_verdict: str | None = None
    #: True only for a "better" verdict, never for a margin inside the noise.
    generalised: bool | None = None
    train_start: int
    train_end: int


class SearchSettings(BaseModel):
    lookback_start: int
    lookback_end: int
    pattern_length: int | None = Field(
        None,
        description="Number of candles the pattern is resampled to. Defaults to the selection length.",
    )
    maximum_matches: int = Field(25, ge=1, le=25)
    minimum_similarity: float = Field(0.75, ge=-1.0, le=1.0)
    #: Minimum separation between two accepted matches, in candles.
    minimum_separation_bars: int | None = None
    search_symbols: list[str] | None = None

    @model_validator(mode="after")
    def _check_range(self) -> "SearchSettings":
        if self.lookback_end <= self.lookback_start:
            raise ValueError("search.lookback_end must be greater than lookback_start")
        return self


class GxtSettings(BaseModel):
    """Explicit research hypothesis, pending validation against Garrett's lessons."""

    direction: Literal["both", "long", "short"] = "both"
    entry_interval: Literal["1m", "2m", "3m", "5m", "15m", "30m", "1h"] | None = None
    sequence_model: Literal["legacy_gap", "c2_continuation"] = "legacy_gap"
    #: How the entry is confirmed on the entry timeframe, for either model.
    #: "cisd": the first close through the open of the last candle against the
    #: trade (Miles's mechanical entry). "gap": the earlier three-candle
    #: displacement-gap hypothesis (reversal model only). "4h_open": the
    #: earlier blind entry at the new 4H open (continuation model only).
    entry_trigger: Literal["cisd", "gap", "4h_open"] = "cisd"
    #: Two-stage SMT: stage one is the 4H/1H sweep a comparison market did
    #: not join (require_cross_asset); stage two, required here, is a valid
    #: entry-timeframe swing SMT with the trade's bias, confirmed by the CISD
    #: candle. Applies to the CISD trigger only. Left unset it follows the
    #: model, as Miles's rulebook does: required for the reversal model,
    #: off for continuation, which takes one stage (12 Dec 2026 notes).
    require_entry_smt: bool | None = None
    #: Candles either side that make an entry-timeframe swing for stage two.
    entry_smt_strength: int = Field(1, ge=1, le=10)
    require_rulebook_etf: bool = False  # Historical research configurations can use coarser fills.
    require_cross_asset: bool = True
    #: Scan only the Massive candles already stored here: no requests, so no
    #: waiting on the five-a-minute pace. Coverage is whatever has been loaded.
    use_cached_data_only: bool = False
    confirmation_bars: int = Field(12, ge=3, le=240)
    minimum_body_fraction: float = Field(0.5, ge=0.0, le=1.0)
    stop_buffer_ticks: int = Field(1, ge=1, le=100)
    minimum_reward_risk: float = Field(1.5, gt=0, le=20)
    ny_morning_only: bool = False
    #: Miles's notes (12 Dec 2026). All off by default, so earlier runs repeat.
    #: "setup": the model's own target. "previous_day": the previous session
    #: day's high (long) or low (short) -- "ERL target: previous day".
    target_mode: Literal["setup", "previous_day"] = "setup"
    #: C2's sweep must reach the previous day's low (long) / high (short):
    #: the clearest of "LOD/HOD, D1/H4 key level".
    require_key_level: bool = False
    key_level_tolerance_percent: float = Field(0.1, ge=0.0, le=2.0)
    #: Continuation model only: C2 must also close in the trade's direction
    #: ("C2 must be a reversal"). The reversal model always requires it.
    require_c2_body: bool = False
    #: Named session windows (app.analysis.sessions) the confirmation must
    #: fall in; empty means no killzone filter.
    killzones: list[Literal["asia", "london", "new_york_am", "new_york_pm"]] = Field(default_factory=list)
    #: Off (the default, Miles's deliberate conservative rule): a trade still
    #: open at the daily session break is closed at the last bar before it as
    #: ``end_of_data``. On: it carries on across the Monday-Thursday daily
    #: break only (gxt_service._is_daily_break) to its stop, target or maximum
    #: holding time. The weekend, holidays and any hole in the data while the
    #: market was open still cut the trade.
    hold_through_session_break: bool = False

    @model_validator(mode="after")
    def _trigger_fits_model(self) -> "GxtSettings":
        if self.entry_trigger == "gap" and self.sequence_model != "legacy_gap":
            raise ValueError("The gap entry trigger belongs to the reversal (legacy_gap) model.")
        if self.entry_trigger == "4h_open" and self.sequence_model != "c2_continuation":
            raise ValueError("The 4H-open entry trigger belongs to the c2_continuation model.")
        if self.require_entry_smt is None:
            self.require_entry_smt = self.sequence_model == "legacy_gap"
        return self


class GxtSmtWitness(BaseModel):
    stage: Literal["profile", "entry"]
    interval: str
    reference_symbol: str
    start_time: int
    end_time: int
    primary_start_price: float
    primary_end_price: float
    reference_start_price: float
    reference_end_price: float


class GxtEvidence(BaseModel):
    swept_candle_time: int | None = None
    cisd_close_price: float | None = None
    # None identifies saved runs predating per-market SMT anchors.
    smt_witnesses: list[GxtSmtWitness] | None = None
    sequence_model: str = "legacy_gap"
    source_links: list[str] = Field(default_factory=list)
    direction: Literal["long", "short"]
    profile: str
    context_start: int
    context_end: int
    confirmed_at: int
    signal_bar_time: int
    swept_level: float
    stop_price: float
    target_price: float
    gap_bottom: float | None = None
    gap_top: float | None = None
    #: The CISD line the entry candle closed through, and the open time of
    #: the candle it was taken from. Both None for a gap-triggered entry.
    cisd_level: float | None = None
    cisd_candle_time: int | None = None
    #: Stage two of the two-stage SMT: the comparison markets that diverged on
    #: the entry timeframe, and the earliest divergence's two swing times.
    entry_smt_symbols: list[str] = Field(default_factory=list)
    entry_smt_start_time: int | None = None
    entry_smt_end_time: int | None = None
    reference_symbols: list[str]
    opposed_close_symbols: list[str]
    #: Recorded, not filtered on (12 Dec 2026): comparison markets whose C2
    #: closed opposite to the primary's (PSP), markets that took the swept
    #: level (leading, the primary first) and those that did not (lagging).
    #: Empty on runs saved before then.
    psp_symbols: list[str] = Field(default_factory=list)
    leading_symbols: list[str] = Field(default_factory=list)
    lagging_symbols: list[str] = Field(default_factory=list)
    target_source: Literal["setup", "previous_day"] = "setup"
    key_level: float | None = None
    killzone: str | None = None
    entry_session_ny: str
    steps: list[str]


class GxtRunDetails(BaseModel):
    cached_only: bool = False
    version: str = "gxt-research-v1"
    status: str = "experimental_unverified"
    trained: bool = False
    evidence: dict[str, GxtEvidence] = Field(default_factory=dict)
    diagnostics: dict[str, int] = Field(default_factory=dict)
    skipped: dict[str, str] = Field(default_factory=dict)


class BacktestRequest(BaseModel):
    strategy: Literal["pattern", "gxt_research"] = "pattern"
    gxt: GxtSettings = Field(default_factory=GxtSettings)
    symbols: list[str] = Field(default_factory=lambda: ["ES", "NQ", "YM"])
    primary_symbol: str = "ES"
    interval: str = "1h"
    #: The timeframe the bias is read from, when one is asked for: a 4-hour
    #: zone driving a 5-minute entry, which is the half of the multi-timeframe
    #: workflow that is mechanical.
    #:
    #: Built by aggregating `interval` rather than fetched, so switching it on
    #: costs no provider calls against a five-a-minute quota, and the higher
    #: timeframe is guaranteed to be made of exactly the bars the entries are
    #: taken on. It must therefore be a coarser interval that this one
    #: divides into, which `_check_higher_timeframe` enforces.
    higher_timeframe: str | None = None
    selection: SelectionSpec
    trade: TradeRules = Field(default_factory=TradeRules)
    search: SearchSettings
    detectors: DetectorFilters = Field(default_factory=DetectorFilters)
    learning: LearningSettings = Field(default_factory=LearningSettings)

    @model_validator(mode="after")
    def _check_symbols(self) -> "BacktestRequest":
        if self.primary_symbol not in self.symbols:
            self.symbols = [self.primary_symbol, *self.symbols]
        return self

    @model_validator(mode="after")
    def _check_higher_timeframe(self) -> "BacktestRequest":
        """A bias timeframe has to be strictly coarser than the entry one.

        Equal is the error worth naming: a "4h bias" on a 4h backtest is not
        a higher-timeframe rule at all, it is the same structure consulted
        twice, and it would quietly pass while meaning nothing.
        """

        if self.higher_timeframe is None:
            if self.detectors.require_higher_timeframe_bias:
                raise ValueError(
                    "detectors.require_higher_timeframe_bias needs "
                    "higher_timeframe to say which timeframe to read it from"
                )
            return self

        try:
            base = interval_ms(self.interval)
            higher = interval_ms(self.higher_timeframe)
        except UnsupportedIntervalError as error:  # pragma: no cover - guarded upstream
            raise ValueError(str(error)) from error

        if higher <= base:
            raise ValueError(
                f"higher_timeframe ({self.higher_timeframe}) must be coarser than "
                f"interval ({self.interval})"
            )
        if not can_aggregate_from(self.interval, self.higher_timeframe):
            raise ValueError("higher_timeframe must be composed of whole interval bars")
        return self


class PatternMatchOut(BaseModel):
    id: str
    symbol: str
    interval: str
    start_time: int
    end_time: int
    similarity_score: float
    euclidean_distance: float
    entry_price: float
    rank: int
    normalized_series: list[float] | None = None
    outcome: str | None = None
    net_return: float | None = None


class TradeOut(BaseModel):
    id: str
    trade_number: int
    pattern_match_id: str
    symbol: str
    direction: Direction
    entry_time: int
    exit_time: int
    entry_price: float
    exit_price: float
    stop_price: float
    target_price: float
    gross_return: float
    fees: float
    net_return: float
    exit_reason: ExitReason
    holding_bars: int
    similarity_score: float
    same_bar_ambiguity: bool


class EquityPoint(BaseModel):
    trade_number: int
    time: int
    equity: float
    drawdown: float


class BaselineSummary(BaseModel):
    """The same trade rules run at randomly chosen windows.

    The reference point the observed win rate is read against: same candles,
    same costs, same stop and target, windows picked by chance rather than by
    resemblance.
    """

    samples: int
    trades_executed: int
    win_rate: float
    average_return: float
    expectancy: float
    #: Derived from the query, so a rerun reproduces this exact draw.
    seed: int


class BacktestSummary(BaseModel):
    gxt: GxtRunDetails | None = None
    total_matches: int
    trades_executed: int
    skipped_matches: int
    wins: int
    losses: int
    breakeven: int
    timeouts: int
    win_rate: float
    #: Both compounded, so the gap between them is the cost of trading rather
    #: than an artefact of one being summed and the other compounded.
    gross_return: float
    net_return: float
    average_return: float
    median_return: float
    average_winner: float
    average_loser: float
    risk_reward_achieved: float
    #: ``None`` when no trade lost, which makes the ratio undefined rather
    #: than merely large.
    profit_factor: float | None = None
    expectancy: float
    maximum_drawdown: float
    longest_winning_streak: int
    longest_losing_streak: int
    average_holding_bars: float
    #: 95% Wilson interval around ``win_rate``, in percent. Quoting the rate
    #: without it implies a precision the sample does not carry.
    win_rate_low: float = 0.0
    win_rate_high: float = 0.0
    #: What the same rules paid at windows nobody chose. ``None`` when the
    #: baseline could not be drawn -- too little history for the window.
    baseline: BaselineSummary | None = None
    #: P(a win rate at least this high | the setup has no edge over the
    #: baseline). Small means chance alone rarely does this well. It does not
    #: account for the setup being picked by eye, nor for repeated attempts on
    #: the same window; both are named in ``assumptions``.
    baseline_p_value: float | None = None
    #: Matches dropped because they did not meet the detector conditions.
    #: Separate from `skipped_matches`, which counts matches that could not be
    #: simulated at all -- a match filtered out on purpose is not a failure.
    #: Present only when weights were fitted for this run.
    learned_weights: LearnedWeightsOut | None = None
    #: Distinct configurations run against a window overlapping this one,
    #: this run included. 1 means this is the first thing tried here.
    configurations_tried: int = 1
    #: Chance that *any* of those configurations looks this good by chance.
    #: `None` when there is no baseline to compare against.
    family_wise_p_value: float | None = None
    condition_filtered_matches: int = 0
    #: One line per condition that was required, for the notes.
    conditions_applied: list[str] = Field(default_factory=list)
    sample_size_warning: str | None = None
    same_bar_ambiguity_count: int = 0
    equity_curve: list[EquityPoint] = Field(default_factory=list)
    assumptions: list[str] = Field(default_factory=list)
    data_quality: list[str] = Field(default_factory=list)


class BacktestResponse(BaseModel):
    id: str
    created_at: int
    status: str
    primary_symbol: str
    symbols: list[str]
    interval: str
    selection: SelectionSpec
    provider: str
    configuration: BacktestRequest
    summary: BacktestSummary | None = None
    matches: list[PatternMatchOut] = Field(default_factory=list)
    trades: list[TradeOut] = Field(default_factory=list)
    error_message: str | None = None


class BacktestListItem(BaseModel):
    id: str
    created_at: int
    primary_symbol: str
    interval: str
    status: str
    #: The setup this run was testing. Runs against overlapping windows are
    #: attempts at the same thing, and a list that cannot show that is a list
    #: of identical-looking rows.
    selection_start: int = 0
    selection_end: int = 0
    #: A few words on what made this run different from the others against
    #: the same window -- the rules, the conditions, whether weights were fit.
    label: str = ""
    trades_executed: int | None = None
    win_rate: float | None = None
    net_return: float | None = None


class BacktestListResponse(BaseModel):
    backtests: list[BacktestListItem]


class BacktestJobResponse(BaseModel):
    """Where a background backtest is, for the page that polls it."""

    id: str
    status: Literal["running", "succeeded", "failed"]
    strategy: str
    stage: str
    detail: str | None = None
    done: int | None = None
    total: int | None = None
    #: Epoch seconds. ``waiting_until`` is set while a provider quota is full.
    started_at: float
    updated_at: float
    finished_at: float | None = None
    waiting_until: float | None = None
    backtest_id: str | None = None
    error: str | None = None
    error_status: int | None = None


class TradesResponse(BaseModel):
    backtest_id: str
    trades: list[TradeOut]


class MessageResponse(BaseModel):
    message: str
    detail: str | None = None


ProviderStatusResponse.model_rebuild()
CacheStatsResponse.model_rebuild()
