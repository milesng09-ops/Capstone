"""Causal, deliberately provisional GXT research hypothesis.

This is NOT a transcription of Garrett's complete model, PSP, or Strength
Switch. See backend/GXT_RESEARCH.md for the exact executable definition.
All timestamps are bar opens except explicit `confirmed_at` timestamps.
"""

from __future__ import annotations

from bisect import bisect_left
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import datetime
from math import isfinite
from zoneinfo import ZoneInfo

from app.analysis.sessions import session_at, windows_for
from app.analysis.smt import find_smt_divergences
from app.analysis.structure import find_swing_points
from app.models.domain import Candle
from app.models.schemas import GxtEvidence, GxtSettings, GxtSmtWitness
from app.services.aggregation_service import bucket_start
from app.utils.intervals import HOUR_MS, interval_ms

FOUR_HOURS = 4 * HOUR_MS
NY = ZoneInfo("America/New_York")
ALLOWED_INTERVALS = {"1m", "2m", "3m", "5m", "15m", "30m", "1h"}


@dataclass(frozen=True)
class GxtSignal:
    start_index: int
    end_index: int
    expires_at: int
    evidence: GxtEvidence


def complete_profiles(candles: list[Candle], step: int, as_of: int) -> dict[int, Candle]:
    """Only full contiguous 4H buckets; partial/shortened sessions are skipped."""
    groups: dict[int, list[Candle]] = defaultdict(list)
    previous = -1
    for bar in candles:
        if bar.time <= previous:
            raise ValueError("GXT data must have unique, increasing timestamps.")
        previous = bar.time
        if not all(isfinite(v) and v > 0 for v in (bar.open, bar.high, bar.low, bar.close)):
            raise ValueError("GXT data contains a non-finite or non-positive price.")
        if not bar.low <= min(bar.open, bar.close) <= max(bar.open, bar.close) <= bar.high:
            raise ValueError("GXT data contains inconsistent OHLC values.")
        groups[bucket_start(bar.time, "4h")].append(bar)
    complete = {}
    for start, bars in groups.items():
        if start + FOUR_HOURS > as_of or len(bars) != FOUR_HOURS // step:
            continue
        if any(bar.time != start + i * step for i, bar in enumerate(bars)):
            continue
        complete[start] = Candle(
            symbol=bars[0].symbol, time=start, open=bars[0].open,
            high=max(b.high for b in bars), low=min(b.low for b in bars),
            close=bars[-1].close, volume=sum(b.volume for b in bars),
        )
    return complete


def hourly_profiles(candles: list[Candle], step: int, as_of: int) -> dict[int, Candle]:
    """Strict closed 1H swings, never inferred from a forming hour."""
    groups: dict[int, list[Candle]] = defaultdict(list)
    for bar in candles:
        groups[bar.time // HOUR_MS * HOUR_MS].append(bar)
    result = {}
    for start, bars in groups.items():
        if start + HOUR_MS > as_of or len(bars) != HOUR_MS // step:
            continue
        if any(b.time != start + i * step for i, b in enumerate(bars)):
            continue
        result[start] = Candle(symbol=bars[0].symbol, time=start, open=bars[0].open,
            high=max(b.high for b in bars), low=min(b.low for b in bars),
            close=bars[-1].close, volume=sum(b.volume for b in bars))
    return result


def _profile_witness(c1, c2, r1, r2, *, interval, long):
    side = "low" if long else "high"
    return GxtSmtWitness(
        stage="profile", interval=interval, reference_symbol=r1.symbol,
        start_time=c1.time, end_time=c2.time,
        primary_start_price=getattr(c1, side), primary_end_price=getattr(c2, side),
        reference_start_price=getattr(r1, side), reference_end_price=getattr(r2, side),
    )


def daily_levels(candles: list[Candle]) -> list[tuple[int, float, float]]:
    """(session-day start, high, low) per exchange day (18:00 New York), oldest first."""
    days: dict[int, tuple[float, float]] = {}
    for bar in candles:
        day = bucket_start(bar.time, "1d")
        high, low = days.get(day, (bar.high, bar.low))
        days[day] = (max(high, bar.high), min(low, bar.low))
    return sorted((day, high, low) for day, (high, low) in days.items())


def _previous_day(levels, starts, time_ms):
    """The session day before the one `time_ms` falls in, or None.

    The first day in the data is never used: it may be only partly loaded,
    and a high or low from half a day is not the previous day's high or low.
    """
    index = bisect_left(starts, bucket_start(time_ms, "1d")) - 1
    return levels[index] if index >= 1 else None


def _context(settings, *, long, c2, target, levels, starts, stats):
    """Previous-day key level and target (Miles's notes, 12 Dec 2026).

    Key level: C2's sweep must reach the previous day's low (long) or high
    (short), within the tolerance. Target: the previous day's high (long) or
    low (short) instead of the setup's own extreme ("ERL: previous day").
    Returns (target, target source, key level) or None with a counted reason.
    """
    previous = None
    if settings.require_key_level or settings.target_mode == "previous_day":
        previous = _previous_day(levels, starts, c2.time)
        if previous is None:
            stats["missing_previous_day"] += 1
            return None
    key_level = None
    if settings.require_key_level:
        level = previous[2] if long else previous[1]
        tolerance = level * settings.key_level_tolerance_percent / 100
        if (c2.low > level + tolerance) if long else (c2.high < level - tolerance):
            stats["key_level_rejected"] += 1
            return None
        key_level = level
    source = "setup"
    if settings.target_mode == "previous_day":
        level = previous[1] if long else previous[2]
        if (level <= c2.close) if long else (level >= c2.close):
            stats["previous_day_target_behind"] += 1
            return None
        target, source = level, "previous_day"
    return target, source, key_level


def _killzone(settings, confirmed):
    """(passes, label): with no killzones chosen every time passes."""
    zones = windows_for(tuple(settings.killzones))
    if not zones:
        return True, None
    zone = session_at(confirmed, zones)
    return zone is not None, zone.label if zone else None


def _psp(primary: Candle, reference: Candle) -> bool:
    """Precision swing point, recorded only: the two candles closed in opposite directions."""
    return (primary.close - primary.open) * (reference.close - reference.open) < 0


def _target_words(target_source, setup_words):
    """What the trade aims at, in the evidence text: the previous day's
    extreme when that target was used, otherwise the model's own."""
    return "the previous day's extreme" if target_source == "previous_day" else setup_words


def _context_steps(settings, target_source, key_level, killzone):
    steps = []
    if key_level is not None:
        steps.append(f"C2 reached the previous day's key level ({key_level:g}).")
    if target_source == "previous_day":
        steps.append("Target: the previous day's extreme (ERL), not the setup's own.")
    if killzone:
        steps.append(f"Confirmed inside the {killzone} killzone.")
    return steps


def find_c2_continuations(candles, references, *, interval, settings, tick_size, start, end):
    """Source-linked subset: new 4H open inside 1H C3 after a closed C2 reversal.

    Sources: BueHY7EFUx0 01:26–03:00, ayW4VPUw2yk 00:32–01:01.
    Exact stop, target and divergence filter are our explicit research choices.
    This does not implement all three sequences, gap selection or PSP.
    """
    step = interval_ms(interval)
    profiles = complete_profiles(candles, step, end)  # also validates OHLC/order
    hours = hourly_profiles(candles, step, end)
    refs = {}
    for symbol, bars in references.items():
        complete_profiles(bars, step, end)  # same input validation
        refs[symbol] = hourly_profiles(bars, step, end)
    times = [b.time for b in candles]
    levels = daily_levels(candles)
    starts = [day for day, _, _ in levels]
    stats = Counter(complete_4h_profiles=len(profiles))
    signals = []
    for stamp, previous in sorted(profiles.items()):
        boundary = stamp + FOUR_HOURS
        if boundary < start or boundary >= end:
            continue
        c1, c2 = hours.get(boundary - 2*HOUR_MS), hours.get(boundary - HOUR_MS)
        if c1 is None or c2 is None:
            stats['missing_previous_4h'] += 1
            continue
        stats['eligible_4h_pairs'] += 1
        synchronized = all(c1.time in ref and c2.time in ref for ref in refs.values())
        if refs and synchronized:
            stats['synchronized_4h_pairs'] += 1
        low, high = c2.low < c1.low, c2.high > c1.high
        if low == high or (c2.close <= c1.low if low else c2.close >= c1.high):
            stats['no_single_sweep_reclaim'] += 1
            continue
        long = low
        direction = 'long' if long else 'short'
        if settings.direction not in {'both', direction}:
            stats['direction_rejected'] += 1
            continue
        if settings.require_c2_body and (c2.close <= c2.open if long else c2.close >= c2.open):
            # Optional here; the reversal model always asks it ("C2 must be a reversal").
            stats['wrong_c2_body_direction'] += 1
            continue
        stats['sweep_reclaim_profiles'] += 1
        divergent, opposed, profile_witnesses, psp = [], [], [], []
        for symbol, ref in refs.items():
            r1, r2 = ref.get(c1.time), ref.get(c2.time)
            if r1 is None or r2 is None:
                continue
            if r2.low >= r1.low if long else r2.high <= r1.high:
                divergent.append(symbol)
                if settings.require_cross_asset:
                    profile_witnesses.append(_profile_witness(c1, c2, r1, r2, interval="1h", long=long))
            if r2.close < r2.open if long else r2.close > r2.open:
                opposed.append(symbol)
            if _psp(c2, r2):
                psp.append(symbol)
        if settings.require_cross_asset and (not synchronized or not divergent):
            stats['cross_asset_rejected'] += 1
            stats['cross_asset_data_missing' if not synchronized else 'no_cross_asset_divergence'] += 1
            continue
        first = bisect_left(times, boundary)
        if first < 1 or first >= len(candles) or candles[first].time != boundary or candles[first-1].time + step != boundary:
            stats['missing_entry_bar'] += 1
            continue
        stop = c2.low-tick_size*settings.stop_buffer_ticks if long else c2.high+tick_size*settings.stop_buffer_ticks
        target = previous.high if long else previous.low
        context = _context(settings, long=long, c2=c2, target=target, levels=levels, starts=starts, stats=stats)
        if context is None:
            continue
        target, target_source, key_level = context
        expiry = boundary + FOUR_HOURS
        cisd_level = cisd_time = None
        entry_witnesses = []
        if settings.entry_trigger == 'cisd':
            # Execution waits for the entry-timeframe CISD inside the new 4H
            # candle instead of buying or selling its open blind.
            found = _scan_cisd(candles, times, seed_from=c2.time, first=first, long=long,
                               stop=stop, target=target, step=step, max_bars=settings.confirmation_bars,
                               expiry=expiry, end=end, stats=stats)
            if found is None:
                stats['profiles_without_entry'] += 1
                continue
            signal_index, cisd_level, cisd_time = found
            if settings.require_entry_smt:
                smt = _entry_smt(candles, references, seed_from=c2.time, signal_index=signal_index,
                                 long=long, strength=settings.entry_smt_strength, interval=interval)
                if smt is None:
                    stats['no_entry_smt'] += 1
                    continue
                entry_witnesses = smt
            confirmed = candles[signal_index].time + step
        else:
            signal_index, confirmed = first - 1, boundary
        local = datetime.fromtimestamp(confirmed / 1000, NY)
        if settings.ny_morning_only and not 570 <= local.hour*60+local.minute < 660:
            stats['outside_ny_morning'] += 1
            continue
        in_zone, killzone = _killzone(settings, confirmed)
        if not in_zone:
            stats['outside_killzone'] += 1
            continue
        if cisd_level is not None:
            against = 'down-close' if long else 'up-close'
            entry_steps = [
                f"In the new 4H candle, an entry-timeframe candle closed {'above' if long else 'below'} "
                f"the open of the last {against} candle (CISD at {cisd_level:g}).",
                'Research execution: enter at that close (the next open), stop beyond 1H C2, '
                f"target {_target_words(target_source, 'the prior 4H extreme')}; validate entry reward/risk.",
            ]
        else:
            entry_steps = [
                'The new 4H candle opens at the start of 1H C3; the swing is already confirmed before entry.',
                'Research execution: next 4H open, stop beyond 1H C2, '
                f"target {_target_words(target_source, 'the prior 4H extreme')}; validate entry reward/risk.",
            ]
        first_entry = min(entry_witnesses, key=lambda w: w.end_time, default=None)
        evidence = GxtEvidence(
            sequence_model='c2_continuation', direction=direction, profile='1h_c2_sweep_reclaim',
            context_start=stamp, context_end=boundary, confirmed_at=confirmed,
            signal_bar_time=candles[signal_index].time, swept_level=c1.low if long else c1.high,
            stop_price=stop, target_price=target, cisd_level=cisd_level, cisd_candle_time=cisd_time,
            swept_candle_time=c1.time, cisd_close_price=candles[signal_index].close if cisd_level is not None else None,
            smt_witnesses=[*profile_witnesses, *entry_witnesses],
            entry_smt_symbols=[w.reference_symbol for w in entry_witnesses],
            entry_smt_start_time=first_entry.start_time if first_entry else None,
            entry_smt_end_time=first_entry.end_time if first_entry else None,
            reference_symbols=divergent, opposed_close_symbols=opposed,
            psp_symbols=psp, leading_symbols=[c2.symbol, *(s for s in refs if s not in divergent)],
            lagging_symbols=divergent, target_source=target_source, key_level=key_level, killzone=killzone,
            entry_session_ny=local.isoformat(),
            source_links=['https://www.youtube.com/watch?v=BueHY7EFUx0&t=86',
                          'https://www.youtube.com/watch?v=ayW4VPUw2yk&t=32'],
            steps=[
                'A complete prior 4H candle contains two complete final 1H candles, C1 and C2.',
                'The final 1H C2 sweeps one C1 extreme and closes back beyond it, confirming the reversal.',
                'Optional matched-hour sweep divergence is an additional research filter, not verified PSP.',
                *_context_steps(settings, target_source, key_level, killzone),
                *entry_steps,
            ],
        )
        signals.append(GxtSignal(bisect_left(times, stamp), signal_index, expiry, evidence))
        stats['confirmed_signals'] += 1
    return signals, dict(stats)


def _scan_cisd(candles, times, *, seed_from, first, long, stop, target, step, max_bars, expiry, end, stats):
    """The first CISD at or after `first`, as (bar index, line, line candle time).

    The line is seeded from the candles since `seed_from` (the setup candle)
    and then walked forward one closed candle at a time, so nothing after the
    candle that closes through it is ever read.  Touching the stop or target
    first, a hole in the data, or running past the 4H expiry ends the attempt.
    """
    level = level_time = None
    for prior in candles[bisect_left(times, seed_from):first]:
        level, level_time = _cisd_step(prior, long, level, level_time)
    for index in range(first, min(len(candles), first + max_bars)):
        bar = candles[index]
        if bar.time + step >= expiry or bar.time + step > end:
            stats['no_confirmation_before_expiry'] += 1
            return None
        if bar.time != candles[first].time + (index - first) * step:
            stats['confirmation_data_gap'] += 1
            return None
        if (bar.low <= stop or bar.high >= target) if long else (bar.high >= stop or bar.low <= target):
            stats['invalidated_before_confirmation'] += 1
            return None
        broken = level is not None and _closes_through(bar, level, long)
        if broken:
            return index, level, level_time
        level, level_time = _cisd_step(bar, long, level, level_time)
    stats['no_confirmation_in_window'] += 1
    return None


def _closes_through(bar: Candle, level: float, long: bool) -> bool:
    """CISD: a close beyond the open of the last candle against the trade."""
    return bar.close > level if long else bar.close < level


def _cisd_step(bar: Candle, long: bool, level: float | None, level_time: int | None):
    """Advance the CISD level by one candle, as a trader moves the line.

    For a long the level is the open of the most recent down-close candle;
    every new down-close candle moves it to that candle's open.  A close above
    it is the change in state, after which the level is spent until the next
    down-close candle.  A short mirrors this with up-close candles.  A doji
    (close equal to open) is neither and leaves the level where it was.
    """
    if level is not None and _closes_through(bar, level, long):
        level, level_time = None, None
    if bar.close < bar.open if long else bar.close > bar.open:
        level, level_time = bar.open, bar.time
    return level, level_time


def _entry_smt(candles, references, *, seed_from, signal_index, long, strength, interval):
    """Stage two of the two-stage SMT: a swing SMT on the entry timeframe.

    Stage one is the 4H/1H sweep that a comparison market did not join.
    Stage two looks at the entry-timeframe candles from the start of C2 up to
    the CISD candle, on the primary and on each comparison market, and needs
    at least one *valid* divergence with the trade's bias -- bullish at lows
    for a long, bearish at highs for a short.  Swings are found on that
    window alone and must be confirmed by the CISD candle, so nothing after
    the entry is ever read.  Keeps the earliest-confirmed divergence for each comparison market.
    """
    times = [bar.time for bar in candles]
    window = candles[bisect_left(times, seed_from):signal_index + 1]
    if len(window) < 2 * strength + 1:
        return None
    cutoff = candles[signal_index].time
    kind, bias = ("low", "bullish") if long else ("high", "bearish")
    primary_swings = find_swing_points(window, strength=strength)
    found = []
    for symbol, bars in references.items():
        ref_window = [bar for bar in bars if window[0].time <= bar.time <= cutoff]
        divergences = [
            d for d in find_smt_divergences(
                window, primary_swings, ref_window, find_swing_points(ref_window, strength=strength),
            )
            if d.kind == kind and d.bias == bias and d.confirmed_time <= cutoff
        ]
        if divergences:
            first = min(divergences, key=lambda d: d.confirmed_time)
            found.append(GxtSmtWitness(
                stage="entry", interval=interval, reference_symbol=symbol,
                start_time=first.start_time, end_time=first.end_time,
                primary_start_price=first.primary_start_price, primary_end_price=first.primary_end_price,
                reference_start_price=first.reference_start_price, reference_end_price=first.reference_end_price,
            ))
    return found or None


def find_gxt_signals(
    candles: list[Candle], references: dict[str, list[Candle]], *,
    interval: str, settings: GxtSettings, tick_size: float,
    start: int, end: int,
) -> tuple[list[GxtSignal], dict[str, int]]:
    if interval not in ALLOWED_INTERVALS:
        raise ValueError("GXT research needs a 1m–1h interval that divides 4H (90m is unsupported).")
    if settings.sequence_model == 'c2_continuation':
        return find_c2_continuations(candles, references, interval=interval, settings=settings,
                                    tick_size=tick_size, start=start, end=end)
    step = interval_ms(interval)
    profiles = complete_profiles(candles, step, end)
    ref_profiles = {symbol: complete_profiles(bars, step, end) for symbol, bars in references.items()}
    times = [b.time for b in candles]
    levels = daily_levels(candles)
    starts = [day for day, _, _ in levels]
    stats: Counter = Counter(complete_4h_profiles=len(profiles))
    signals = []
    for stamp, c2 in sorted(profiles.items()):
        known = stamp + FOUR_HOURS
        # A profile formed in warmup can still confirm an entry inside the
        # requested window. Replay it from its close to retain invalidations.
        if known + FOUR_HOURS <= start or known >= end:
            continue
        c1 = profiles.get(stamp - FOUR_HOURS)
        if c1 is None:
            stats["missing_previous_4h"] += 1
            continue
        stats["eligible_4h_pairs"] += 1
        synchronized = all(c1.time in ref and c2.time in ref for ref in ref_profiles.values())
        if ref_profiles and synchronized:
            stats["synchronized_4h_pairs"] += 1
        swept_low, swept_high = c2.low < c1.low, c2.high > c1.high
        if swept_low == swept_high or not c1.low < c2.close < c1.high:
            stats["no_single_sweep_reclaim"] += 1
            continue
        long = swept_low
        direction = "long" if long else "short"
        if (c2.close <= c2.open if long else c2.close >= c2.open):
            stats["wrong_c2_body_direction"] += 1
            continue
        if settings.direction not in {"both", direction}:
            stats["direction_rejected"] += 1
            continue
        stats["sweep_reclaim_profiles"] += 1
        divergent, opposed, profile_witnesses, psp = [], [], [], []
        missing = False
        for symbol, reference in ref_profiles.items():
            r1, r2 = reference.get(c1.time), reference.get(c2.time)
            if r1 is None or r2 is None:
                missing = True
                continue
            if (r2.low >= r1.low if long else r2.high <= r1.high):
                divergent.append(symbol)
                if settings.require_cross_asset:
                    profile_witnesses.append(_profile_witness(c1, c2, r1, r2, interval="4h", long=long))
            if (r2.close < r2.open if long else r2.close > r2.open):
                opposed.append(symbol)
            if _psp(c2, r2):
                psp.append(symbol)
        if settings.require_cross_asset and (missing or not divergent):
            stats["cross_asset_rejected"] += 1
            stats["cross_asset_data_missing" if missing else "no_cross_asset_divergence"] += 1
            continue
        stop = c2.low - tick_size * settings.stop_buffer_ticks if long else c2.high + tick_size * settings.stop_buffer_ticks
        target = c1.high if long else c1.low
        context = _context(settings, long=long, c2=c2, target=target, levels=levels, starts=starts, stats=stats)
        if context is None:
            continue
        target, target_source, key_level = context
        expiry = known + FOUR_HOURS
        first = bisect_left(times, known)
        triggered = False
        cisd = settings.entry_trigger == "cisd"
        level = level_time = None
        if cisd:
            # The candle the entry must close through can sit inside C2 itself
            # (the last down-close before the reclaim, for a long). A close
            # through it while C2 was still forming happened before the 4H
            # context existed, so that break is spent, not chased afterwards.
            for prior in candles[bisect_left(times, stamp):first]:
                level, level_time = _cisd_step(prior, long, level, level_time)
        for index in range(first, min(len(candles), first + settings.confirmation_bars)):
            bar = candles[index]
            confirmed = bar.time + step
            if confirmed >= expiry or confirmed > end:
                stats["no_confirmation_before_expiry"] += 1
                break
            if bar.time != known + (index - first) * step:
                stats["confirmation_data_gap"] += 1
                break
            # Once either boundary trades, the original opportunity is gone.
            invalid = (bar.low <= stop or bar.high >= target) if long else (bar.high >= stop or bar.low <= target)
            if invalid:
                stats["invalidated_before_confirmation"] += 1
                break
            bottom = top = cisd_level = cisd_time = None
            entry_witnesses = []
            if cisd:
                broken = level is not None and _closes_through(bar, level, long)
                cisd_level, cisd_time = level, level_time
                level, level_time = _cisd_step(bar, long, level, level_time)
                if not broken:
                    continue
                if settings.require_entry_smt:
                    smt = _entry_smt(candles, references, seed_from=stamp, signal_index=index,
                                     long=long, strength=settings.entry_smt_strength, interval=interval)
                    if smt is None:
                        # One attempt per setup: a CISD without its SMT is not
                        # replaced by a later, better-looking one.
                        stats["no_entry_smt"] += 1
                        break
                    entry_witnesses = smt
            else:
                if index < first + 2:
                    continue
                a, b, c = candles[index - 2:index + 1]
                body = abs(b.close - b.open) / (b.high - b.low) if b.high > b.low else 0.0
                gap = c.low > a.high if long else c.high < a.low
                displacement = b.close > b.open if long else b.close < b.open
                if not gap or not displacement or body < settings.minimum_body_fraction:
                    continue
                bottom, top = (a.high, c.low) if long else (c.high, a.low)
            local = datetime.fromtimestamp(confirmed / 1000, NY)
            minute = local.hour * 60 + local.minute
            if settings.ny_morning_only and not 570 <= minute < 660:
                stats["outside_ny_morning"] += 1
                continue
            in_zone, killzone = _killzone(settings, confirmed)
            if not in_zone:
                stats["outside_killzone"] += 1
                continue
            if confirmed < start:
                # The first qualifying entry already happened. Do not reuse
                # the same profile to cherry-pick a later in-window entry.
                stats["entry_before_window"] += 1
                break
            if cisd:
                against = "down-close" if long else "up-close"
                confirmation = (
                    f"After C2 closed, an entry-timeframe candle closed {'above' if long else 'below'} "
                    f"the open of the last {against} candle (CISD at {cisd_level:g})."
                )
                execution = ("Enter at that close (the next open); stop beyond C2, target "
                             f"{_target_words(target_source, 'the opposite C1 extreme')}. "
                             "Minimum reward/risk checked at entry.")
            else:
                confirmation = "After C2 closed, a three-candle displacement gap confirmed on the entry timeframe."
                execution = ("Enter the next open; stop beyond C2, target "
                             f"{_target_words(target_source, 'the opposite C1 extreme')}. "
                             "Minimum reward/risk checked at entry.")
            first_entry = min(entry_witnesses, key=lambda w: w.end_time, default=None)
            evidence = GxtEvidence(
                direction=direction, profile="bullish_sweep_reclaim" if long else "bearish_sweep_reclaim",
                context_start=c1.time, context_end=known, confirmed_at=confirmed,
                signal_bar_time=bar.time, swept_level=c1.low if long else c1.high,
                stop_price=stop, target_price=target, gap_bottom=bottom, gap_top=top,
                cisd_level=cisd_level, cisd_candle_time=cisd_time,
                swept_candle_time=c1.time, cisd_close_price=bar.close if cisd_level is not None else None,
                smt_witnesses=[*profile_witnesses, *entry_witnesses],
                entry_smt_symbols=[w.reference_symbol for w in entry_witnesses],
                entry_smt_start_time=first_entry.start_time if first_entry else None,
                entry_smt_end_time=first_entry.end_time if first_entry else None,
                reference_symbols=divergent, opposed_close_symbols=opposed,
                psp_symbols=psp, leading_symbols=[c2.symbol, *(s for s in ref_profiles if s not in divergent)],
                lagging_symbols=divergent, target_source=target_source, key_level=key_level, killzone=killzone,
                entry_session_ny=local.isoformat(),
                steps=[
                    "Two adjacent, complete 4H candles on the 18:00 New York session grid.",
                    f"C2 swept only the prior {'low' if long else 'high'}, closed back inside C1 and closed {'up' if long else 'down'}.",
                    "Matched 4H sweep divergence: " + (", ".join(divergent) or "not required"),
                    *_context_steps(settings, target_source, key_level, killzone),
                    confirmation,
                    execution,
                ],
            )
            signals.append(GxtSignal(bisect_left(times, stamp), index, expiry, evidence))
            triggered = True
            stats["confirmed_signals"] += 1
            break  # One opportunity per C2, never cherry-pick a later entry.
        else:
            # Ran through confirmation_bars without a confirmation or an exit.
            stats["no_confirmation_in_window"] += 1
        if not triggered:
            stats["profiles_without_entry"] += 1
    return signals, dict(stats)
