"""Deterministic demo-data generation and loading.

Demo mode has to be a first-class experience: the whole product (charts,
selection, similarity search, backtesting) must work with no API keys at all.
That means the bundled dataset needs to be *realistic* -- recognisable trends,
ranges, volatility regimes and session gaps -- and above all **stable**.

Determinism comes from three rules:

1. Every symbol has a fixed integer seed.
2. Randomness uses ``numpy.random.default_rng`` (PCG64), whose stream is
   guaranteed reproducible across NumPy versions.
3. The generated dataset is written to ``data/demo`` once and reused; it is
   never regenerated per request or per page load.

The bundled stretch ends on :data:`DEFAULT_END_DATE`, and a product that is
opened months later must not open onto an empty chart.  So the series is
*extended*, never moved: every stretch after the first is generated from fixed
seeds of its own (``[seed, index]``), is joined to the one before it by scaling
its prices so the first bar opens where the last one closed, and is written
beside the first as ``<symbol>_5m_s<index>.json``.  A bar that exists therefore
never changes -- not when the next stretch is generated, not on another day,
not on another machine -- which is what keeps saved runs, the candle cache and
the tests stable.  Which stretches a process needs is decided by the clock it
is given (see :mod:`app.providers.demo_provider`), never by this module.

The on-disk format is column-oriented to keep the files small.  It is expanded
into the standard normalised candle schema on load.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np

from app.models.domain import Candle
from app.providers.instruments import CANONICAL_INSTRUMENTS
from app.providers.trading_hours import is_trading_minute

logger = logging.getLogger(__name__)

CHICAGO = ZoneInfo("America/Chicago")
UTC = timezone.utc

FIVE_MIN_MS = 5 * 60 * 1000
DEMO_LABEL = "Demo data - not actual market prices."
DEMO_SPAN_DAYS = 180

#: Default end of the generated series.  Pinned so a fresh checkout produces
#: byte-identical files; override with ``--end`` in the regeneration script.
DEFAULT_END_DATE = "2026-08-01"

SYMBOL_SEEDS: dict[str, int] = {"ES": 20260801, "NQ": 20260802, "YM": 20260803}
MARKET_SEED = 777_000_001

#: Starting prices roughly consistent with the instruments they represent.
SYMBOL_BASE_PRICE: dict[str, float] = {"ES": 6400.00, "NQ": 23100.00, "YM": 47500.0}
#: Sensitivity of each symbol to the shared market factor.
SYMBOL_BETA: dict[str, float] = {"ES": 1.0, "NQ": 1.35, "YM": 0.82}
#: Idiosyncratic volatility as a fraction of the market factor's volatility.
SYMBOL_IDIO: dict[str, float] = {"ES": 0.25, "NQ": 0.45, "YM": 0.30}
SYMBOL_BASE_VOLUME: dict[str, float] = {"ES": 5200.0, "NQ": 2400.0, "YM": 900.0}

#: Where in the regime cycle each later stretch starts: ``index * stride`` days
#: in. Not a multiple of the cycle's length (119 days), so each stretch opens in
#: a different regime and the cycle does not line up with the 180-day seam.
REGIME_STRIDE_DAYS = 83

#: How many stretches may follow the bundled one. Each is 180 days, so twelve
#: reaches 2032; past it the series simply ends, instead of a mistaken clock
#: (a year of 2090) generating a century of bars.
MAX_EXTENSION_SEGMENTS = 12


@dataclass(frozen=True)
class Regime:
    """One stretch of market character."""

    name: str
    days: int
    #: Annualised-ish drift expressed per trading day, in percent.
    daily_drift_pct: float
    #: Multiplier applied to the baseline volatility.
    vol_multiplier: float
    #: Multiplier applied to overnight session gaps.
    gap_multiplier: float
    volume_multiplier: float


#: A fixed cycle that guarantees the dataset contains every pattern type the
#: product is meant to help analyse.
REGIME_CYCLE: list[Regime] = [
    Regime("steady_uptrend", 18, 0.32, 0.85, 0.8, 1.00),
    Regime("tight_range", 14, 0.01, 0.55, 0.5, 0.78),
    Regime("sharp_selloff", 9, -0.95, 2.10, 2.4, 1.65),
    Regime("volatile_recovery", 13, 0.55, 1.55, 1.6, 1.35),
    Regime("choppy_high_vol", 12, -0.05, 1.80, 1.3, 1.25),
    Regime("grind_higher", 20, 0.24, 0.70, 0.6, 0.88),
    Regime("distribution_top", 12, -0.10, 1.05, 1.0, 1.10),
    Regime("gap_down_trend", 10, -0.55, 1.45, 2.8, 1.40),
    Regime("range_expansion", 11, 0.14, 1.25, 1.1, 1.05),
]


# --------------------------------------------------------------------------
# Session calendar
# --------------------------------------------------------------------------
# The session rule lives in `app.providers.trading_hours`, because the
# providers need the same answer: generated bars and fetched bars have to
# agree about when the market was open, or a weekend looks like a data gap in
# one series and a provider failure in the other.


def _session_timestamps(start: datetime, end: datetime) -> list[int]:
    """Every 5-minute open timestamp (ms, UTC) inside the trading calendar."""

    timestamps: list[int] = []
    cursor = start
    step = timedelta(minutes=5)
    while cursor < end:
        if is_trading_minute(cursor.astimezone(CHICAGO)):
            timestamps.append(int(cursor.timestamp() * 1000))
        cursor += step
    return timestamps


def _intraday_volatility_factor(local: datetime) -> float:
    """U-shaped intraday volatility, peaking around the RTH open."""

    minutes = local.hour * 60 + local.minute
    rth_open = 8 * 60 + 30
    rth_close = 15 * 60
    if minutes < rth_open or minutes > rth_close:
        # Overnight / Globex: quieter, with a small European-open bump.
        return 0.45 if not (60 <= minutes <= 180) else 0.62
    span = rth_close - rth_open
    position = (minutes - rth_open) / span
    # High at the open, dipping midday, rising into the close.
    return 0.85 + 1.05 * np.exp(-position * 6.0) + 0.55 * np.exp(-(1 - position) * 7.0)


def _intraday_volume_factor(local: datetime) -> float:
    minutes = local.hour * 60 + local.minute
    rth_open = 8 * 60 + 30
    rth_close = 15 * 60
    if minutes < rth_open or minutes > rth_close:
        return 0.18 if not (60 <= minutes <= 180) else 0.30
    span = rth_close - rth_open
    position = (minutes - rth_open) / span
    return 0.55 + 1.6 * np.exp(-position * 5.0) + 1.1 * np.exp(-(1 - position) * 6.0)


def _regime_for_day(day_index: int) -> Regime:
    cycle_length = sum(regime.days for regime in REGIME_CYCLE)
    position = day_index % cycle_length
    for regime in REGIME_CYCLE:
        if position < regime.days:
            return regime
        position -= regime.days
    return REGIME_CYCLE[-1]  # pragma: no cover - unreachable


# --------------------------------------------------------------------------
# Generation
# --------------------------------------------------------------------------
def _build_market_factor(
    timestamps: list[int],
    *,
    seed: int | Sequence[int] = MARKET_SEED,
    day_offset: int = 0,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Return per-bar (drift, volatility, gap) series shared by all symbols.

    Sharing one factor is what makes ES/NQ/YM move together, which in turn
    makes multi-chart comparison meaningful.

    ``seed`` and ``day_offset`` are what a later stretch of the series changes;
    the defaults are the bundled stretch's, so it is generated exactly as it
    always was.
    """

    count = len(timestamps)
    drift = np.zeros(count)
    volatility = np.zeros(count)
    gaps = np.zeros(count)

    rng = np.random.default_rng(seed)
    previous_day: int | None = None
    day_index = day_offset - 1
    bars_today = 0

    # Baseline 5-minute volatility (fraction of price) before regime scaling.
    base_vol = 0.00055

    for index, timestamp in enumerate(timestamps):
        local = datetime.fromtimestamp(timestamp / 1000, tz=CHICAGO)
        # Session day rolls at the 17:00 CT reopen.
        session_day = (local - timedelta(hours=17)).toordinal()
        if session_day != previous_day:
            previous_day = session_day
            day_index += 1
            bars_today = 0
            regime = _regime_for_day(day_index)
            # Overnight gap on the first bar of each session.
            gaps[index] = rng.normal(
                regime.daily_drift_pct * 0.0018,
                0.0022 * regime.gap_multiplier,
            )
        bars_today += 1

        regime = _regime_for_day(day_index)
        # Spread the daily drift across ~276 five-minute bars.
        drift[index] = (regime.daily_drift_pct / 100.0) / 276.0
        volatility[index] = (
            base_vol
            * regime.vol_multiplier
            * _intraday_volatility_factor(local)
            # Slow-moving volatility-of-volatility so no two days look alike.
            * (1.0 + 0.25 * np.sin(index / 811.0) + 0.15 * np.sin(index / 173.0))
        )

    shocks = rng.standard_normal(count)
    # Mild autocorrelation produces visible trending stretches rather than noise.
    smoothed = np.empty(count)
    carry = 0.0
    for index in range(count):
        carry = 0.82 * carry + shocks[index]
        smoothed[index] = carry * 0.42
    market_returns = drift + volatility * smoothed + gaps

    return market_returns, volatility, gaps


def generate_symbol_bars(
    symbol: str,
    timestamps: list[int],
    market_returns: np.ndarray,
    market_volatility: np.ndarray,
    *,
    seed: int | Sequence[int] | None = None,
    day_offset: int = 0,
) -> list[list[float]]:
    """Generate compact ``[time, open, high, low, close, volume]`` rows.

    ``seed`` and ``day_offset`` default to the bundled stretch's own.
    """

    instrument = CANONICAL_INSTRUMENTS[symbol]
    rng = np.random.default_rng(SYMBOL_SEEDS[symbol] if seed is None else seed)
    count = len(timestamps)

    beta = SYMBOL_BETA[symbol]
    idio_scale = SYMBOL_IDIO[symbol]
    idio = rng.standard_normal(count) * market_volatility * idio_scale
    returns = beta * market_returns + idio

    price = SYMBOL_BASE_PRICE[symbol]
    tick = instrument.tick_size
    precision = instrument.price_precision

    wick_up = np.abs(rng.standard_normal(count))
    wick_down = np.abs(rng.standard_normal(count))
    volume_noise = rng.lognormal(mean=0.0, sigma=0.35, size=count)
    base_volume = SYMBOL_BASE_VOLUME[symbol]

    rows: list[list[float]] = []
    previous_day: int | None = None
    day_index = day_offset - 1

    for index, timestamp in enumerate(timestamps):
        local = datetime.fromtimestamp(timestamp / 1000, tz=CHICAGO)
        session_day = (local - timedelta(hours=17)).toordinal()
        if session_day != previous_day:
            previous_day = session_day
            day_index += 1
        regime = _regime_for_day(day_index)

        open_price = price
        close_price = open_price * (1.0 + returns[index])
        bar_range = max(abs(close_price - open_price), open_price * market_volatility[index])

        high = max(open_price, close_price) + wick_up[index] * bar_range * 0.55
        low = min(open_price, close_price) - wick_down[index] * bar_range * 0.55
        low = max(low, 0.15 * open_price)

        volume = (
            base_volume
            * _intraday_volume_factor(local)
            * regime.volume_multiplier
            * volume_noise[index]
            # Volume expands with the size of the move.
            * (1.0 + 4.0 * abs(returns[index]) / max(market_volatility[index], 1e-9) * 0.12)
        )

        rows.append(
            [
                timestamp,
                _round_tick(open_price, tick, precision),
                _round_tick(high, tick, precision),
                _round_tick(low, tick, precision),
                _round_tick(close_price, tick, precision),
                float(int(max(volume, 1.0))),
            ]
        )
        price = close_price

    return rows


def _round_tick(value: float, tick: float, precision: int) -> float:
    rounded = round(value / tick) * tick
    return round(rounded, precision)


def build_demo_dataset(
    symbol: str,
    end_date: str = DEFAULT_END_DATE,
    span_days: int = DEMO_SPAN_DAYS,
) -> dict:
    end = datetime.fromisoformat(end_date).replace(tzinfo=UTC)
    start = end - timedelta(days=span_days)
    timestamps = _session_timestamps(start, end)
    market_returns, market_volatility, _ = _build_market_factor(timestamps)
    rows = generate_symbol_bars(symbol, timestamps, market_returns, market_volatility)
    return {
        "symbol": symbol,
        "interval": "5m",
        "note": DEMO_LABEL,
        "seed": SYMBOL_SEEDS[symbol],
        "span_days": span_days,
        "end_date": end_date,
        "columns": ["time", "open", "high", "low", "close", "volume"],
        "bars": rows,
    }


def write_demo_dataset(directory: Path, symbol: str, **kwargs) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    payload = build_demo_dataset(symbol, **kwargs)
    path = directory / f"{symbol}_5m.json"
    path.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    logger.info("Wrote %s demo bars to %s", len(payload["bars"]), path)
    return path


def segment_window(index: int) -> tuple[datetime, datetime]:
    """``[start, end)`` of stretch ``index``: 0 is the bundled one, 1.. follow it."""

    base_end = datetime.fromisoformat(DEFAULT_END_DATE).replace(tzinfo=UTC)
    if index == 0:
        return base_end - timedelta(days=DEMO_SPAN_DAYS), base_end
    start = base_end + timedelta(days=DEMO_SPAN_DAYS * (index - 1))
    return start, start + timedelta(days=DEMO_SPAN_DAYS)


def segments_needed(until_ms: int) -> int:
    """How many stretches after the bundled one a clock at ``until_ms`` reaches."""

    needed = 0
    while needed < MAX_EXTENSION_SEGMENTS:
        start, _ = segment_window(needed + 1)
        if int(start.timestamp() * 1000) > until_ms:
            break
        needed += 1
    return needed


def covered_until_ms(until_ms: int) -> int:
    """The first instant the stretches a clock at ``until_ms`` needs do not cover.

    Past it, a process holding that much of the series has to load the next
    stretch, so a server left running across a seam keeps serving bars.
    """

    _, end = segment_window(segments_needed(until_ms))
    return int(end.timestamp() * 1000)


def build_demo_segment(symbol: str, index: int) -> dict:
    """Stretch ``index`` of the series, generated from its own fixed seeds.

    Index 0 is the bundled stretch, exactly as :func:`build_demo_dataset` makes
    it. Later ones start from the same base price as every stretch does and are
    joined to the one before at load time by :func:`load_demo_rows`, so a
    stretch is a pure function of ``(symbol, index)``: it does not depend on
    having generated the ones before it.
    """

    if index == 0:
        return build_demo_dataset(symbol, DEFAULT_END_DATE, DEMO_SPAN_DAYS)
    start, end = segment_window(index)
    timestamps = _session_timestamps(start, end)
    offset = index * REGIME_STRIDE_DAYS
    market_returns, market_volatility, _ = _build_market_factor(
        timestamps, seed=[MARKET_SEED, index], day_offset=offset
    )
    rows = generate_symbol_bars(
        symbol,
        timestamps,
        market_returns,
        market_volatility,
        seed=[SYMBOL_SEEDS[symbol], index],
        day_offset=offset,
    )
    return {
        "symbol": symbol,
        "interval": "5m",
        "note": DEMO_LABEL,
        "seed": SYMBOL_SEEDS[symbol],
        "segment": index,
        "span_days": DEMO_SPAN_DAYS,
        "end_date": end.date().isoformat(),
        "columns": ["time", "open", "high", "low", "close", "volume"],
        "bars": rows,
    }


def _segment_path(directory: Path, symbol: str, index: int) -> Path:
    if index == 0:
        return directory / f"{symbol}_5m.json"
    return directory / f"{symbol}_5m_s{index}.json"


def _read_segment(directory: Path, symbol: str, index: int) -> list[list[float]]:
    """The rows of one stretch, generating its file the first time it is asked for."""

    path = _segment_path(directory, symbol, index)
    if not path.exists():
        if index == 0:
            logger.warning("Demo dataset %s missing; generating it now", path)
            write_demo_dataset(directory, symbol)
        else:
            directory.mkdir(parents=True, exist_ok=True)
            payload = build_demo_segment(symbol, index)
            path.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
            logger.info("Wrote %s demo bars to %s", len(payload["bars"]), path)
    return json.loads(path.read_text(encoding="utf-8"))["bars"]


def load_demo_rows(
    directory: Path, symbol: str, *, until_ms: int | None = None
) -> list[list[float]]:
    """``[time, open, high, low, close, volume]`` rows, bundled stretch first.

    With ``until_ms`` the series is extended through every stretch that has
    begun by then, each scaled so its first bar opens where the previous
    stretch's last bar closed and rounded back onto the instrument's tick.
    Without it, only the bundled stretch -- the behaviour this function had
    before the series was extended.
    """

    rows = _read_segment(directory, symbol, 0)
    if until_ms is None:
        return rows

    instrument = CANONICAL_INSTRUMENTS[symbol]
    tick = instrument.tick_size
    precision = instrument.price_precision
    rows = list(rows)
    for index in range(1, segments_needed(until_ms) + 1):
        piece = _read_segment(directory, symbol, index)
        if not piece:  # pragma: no cover - a stretch always holds bars
            continue
        factor = rows[-1][4] / piece[0][1]
        for time, open_, high, low, close, volume in piece:
            rows.append(
                [
                    time,
                    _round_tick(open_ * factor, tick, precision),
                    _round_tick(high * factor, tick, precision),
                    _round_tick(low * factor, tick, precision),
                    _round_tick(close * factor, tick, precision),
                    volume,
                ]
            )
    return rows


def candles_from_rows(symbol: str, rows: list[list[float]]) -> list[Candle]:
    return [
        Candle(
            symbol=symbol,
            time=int(row[0]),
            open=float(row[1]),
            high=float(row[2]),
            low=float(row[3]),
            close=float(row[4]),
            volume=float(row[5]),
        )
        for row in rows
    ]


def load_demo_dataset(
    directory: Path, symbol: str, *, until_ms: int | None = None
) -> list[Candle]:
    """Load bundled demo candles, generating the file if it is missing."""

    return candles_from_rows(symbol, load_demo_rows(directory, symbol, until_ms=until_ms))
