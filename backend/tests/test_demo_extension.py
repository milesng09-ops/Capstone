"""The bundled demo series keeps up with the calendar (V4-02, 26 Nov bug hunt).

The generated series was pinned to end on 31 July 2026 and was never touched
again. By 26 November 180 days of demo history held only 31 May to 31 July,
every 5-minute preset and the 7 to 90 day presets answered "No candles", and
from about 28 January 2027 even the default view would have been empty.

The fix keeps the one property that matters for the tests and for anyone's
saved runs -- **a bar, once it exists, never changes** -- and gets the rest by
extending the series instead of moving it:

* the first 180 days are exactly what they always were;
* every stretch after that is generated from fixed seeds of its own, so it is
  the same stretch whenever and wherever it is generated, and is joined to the
  one before it without a cliff in the price;
* the provider serves only bars that have *closed* by its clock, so the series
  ends at the latest completed bar of the latest completed session, and never
  with a bar from the future.

Nothing here reads the real clock: every test hands the provider the "now" it
is asked about, which is what keeps these stable from one day to the next.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

import pytest

from app.providers.demo_provider import DemoProvider
from app.services.demo_data import build_demo_dataset, load_demo_dataset

CHICAGO = ZoneInfo("America/Chicago")
DAY = 86_400_000
FIVE_MINUTES = 300_000


def ms(year: int, month: int, day: int, hour: int = 0, minute: int = 0) -> int:
    return int(datetime(year, month, day, hour, minute, tzinfo=timezone.utc).timestamp() * 1000)


def when(value: int) -> datetime:
    return datetime.fromtimestamp(value / 1000, tz=timezone.utc)


#: Mid-session on a Wednesday: 09:07 in Chicago, the market open.
WEDNESDAY = ms(2026, 11, 18, 15, 7)
#: The Saturday after Thanksgiving week, when nothing trades.
SATURDAY = ms(2026, 11, 28, 12, 0)


@pytest.fixture(scope="module")
def demo_dir(tmp_path_factory):
    """One scratch directory the generated files are shared through."""

    return tmp_path_factory.mktemp("demo-extension")


_providers: dict[tuple[str, int], DemoProvider] = {}


def served(demo_dir, now: int, start: int, end: int | None = None, symbol: str = "NQ"):
    key = (str(demo_dir), now)
    if key not in _providers:
        _providers[key] = DemoProvider(demo_dir=demo_dir, now=lambda: now)
    return asyncio.run(
        _providers[key].get_bars(symbol, "5m", start_time=when(start), end_time=when(end or now))
    )


class TestTheSeriesThatWasAlwaysThere:
    def test_the_first_hundred_and_eighty_days_are_exactly_what_they_were(self):
        # Pinned from the baseline of 26 Nov 2026 (the whole file's sha256 was
        # d934d0fa...790a3 then). Saved runs and every test that names a date
        # inside this stretch depend on it not moving. Checked on the ends and a
        # sample of every 500th bar rather than on the whole file, so that a
        # last-digit difference in another platform's maths library cannot turn
        # a student's CI red over a bar nobody looks at.
        payload = build_demo_dataset("NQ")
        bars = payload["bars"]

        assert len(bars) == 35_583
        assert bars[0] == [1769990400000, 23100.0, 23105.25, 23039.75, 23059.75, 1754.0]
        assert bars[-1] == [1785531300000, 17439.5, 17442.25, 17439.0, 17441.25, 704.0]
        assert bars[1000] == [1770301200000, 24129.25, 24129.75, 24122.25, 24122.75, 823.0]
        sample = json.dumps(bars[::500], separators=(",", ":")).encode()
        assert (
            hashlib.sha256(sample).hexdigest()
            == "ebff1275ab18fbedc3ba9c42a20f40123175bfbe1a9f2f05917b72b294e69218"
        )

    def test_loading_it_the_old_way_still_gives_only_those_days(self, demo_dir):
        candles = load_demo_dataset(demo_dir, "NQ")

        assert len(candles) == 35_583
        assert candles[-1].time == 1785531300000

    def test_a_window_inside_it_is_served_unchanged(self, demo_dir):
        original = {candle.time: candle for candle in load_demo_dataset(demo_dir, "NQ")}

        got = served(demo_dir, WEDNESDAY, ms(2026, 3, 2), ms(2026, 3, 4))

        assert got, "March 2026 is inside the original stretch"
        assert all(candle == original[candle.time] for candle in got)


class TestKeepingUpWithTheCalendar:
    @pytest.mark.parametrize("days", [7, 14, 30, 60, 90, 180])
    def test_every_history_preset_has_candles(self, demo_dir, days):
        # 7d to 90d, and every 5-minute preset, were "No candles for NQ in this
        # range" from the 1st of August.
        found = served(demo_dir, WEDNESDAY, WEDNESDAY - days * DAY)

        assert len(found) > 100
        assert found[0].time >= WEDNESDAY - days * DAY

    def test_the_series_ends_at_the_last_bar_that_has_closed(self, demo_dir):
        found = served(demo_dir, WEDNESDAY, WEDNESDAY - 3 * DAY)

        # 15:07 UTC: the 15:00 bar closed at 15:05, the 15:05 one is forming.
        assert found[-1].time == ms(2026, 11, 18, 15, 0)

    def test_nothing_from_the_future_is_ever_served(self, demo_dir):
        found = served(demo_dir, WEDNESDAY, WEDNESDAY - 30 * DAY, WEDNESDAY + 30 * DAY)

        assert all(candle.time + FIVE_MINUTES <= WEDNESDAY for candle in found)

    def test_over_a_weekend_it_ends_at_the_friday_close(self, demo_dir):
        found = served(demo_dir, SATURDAY, SATURDAY - 4 * DAY)

        last = when(found[-1].time).astimezone(CHICAGO)
        # The Friday after Thanksgiving: CME closes equity futures at 12:15.
        assert (last.month, last.day, last.hour, last.minute) == (11, 27, 12, 10)

    def test_the_default_view_is_whole_not_cut_off_at_the_end_of_july(self, demo_dir):
        found = served(demo_dir, WEDNESDAY, WEDNESDAY - 180 * DAY)

        assert when(found[0].time) < when(ms(2026, 6, 1))
        assert when(found[-1].time) > when(ms(2026, 11, 1))
        # No hole where the original stretch used to end.
        times = [candle.time for candle in found if ms(2026, 7, 30) < candle.time < ms(2026, 8, 4)]
        assert any(time < ms(2026, 8, 1) for time in times)
        assert any(time >= ms(2026, 8, 1) for time in times)

    def test_the_price_does_not_jump_where_the_original_stretch_ended(self, demo_dir):
        around = served(demo_dir, WEDNESDAY, ms(2026, 7, 31, 12), ms(2026, 8, 3))
        before = [candle for candle in around if candle.time < ms(2026, 8, 1)]
        after = [candle for candle in around if candle.time >= ms(2026, 8, 1)]

        assert before and after
        # Within a tick (0.25) of where the last bar closed.
        assert abs(after[0].open - before[-1].close) <= 0.25
        assert all(candle.low > 0 for candle in around)

    def test_the_extension_is_a_market_not_a_copy_of_what_came_before(self, demo_dir):
        original = {candle.time: candle for candle in load_demo_dataset(demo_dir, "NQ")}
        extension = [
            candle
            for candle in served(demo_dir, WEDNESDAY, ms(2026, 8, 1))
            if candle.time not in original
        ]
        returns = [candle.close / candle.open - 1 for candle in extension]

        assert len(extension) > 20_000
        assert len(set(returns)) > len(returns) * 0.5
        # And it moves: not a flat line.
        assert max(candle.high for candle in extension) > min(candle.low for candle in extension)

    def test_every_session_rule_the_original_kept_the_extension_keeps(self, demo_dir):
        from app.providers.trading_hours import is_trading_minute

        found = served(demo_dir, WEDNESDAY, ms(2026, 8, 1))

        assert all(is_trading_minute(when(candle.time).astimezone(CHICAGO)) for candle in found)


class TestTheSameDayIsTheSameBars:
    def test_a_later_clock_only_adds_bars_at_the_end(self, demo_dir):
        # What makes saved runs and the candle cache safe: a bar served on
        # Wednesday is the same bar on Friday.
        earlier = served(demo_dir, WEDNESDAY, ms(2026, 10, 1))
        later = served(demo_dir, WEDNESDAY + 2 * DAY, ms(2026, 10, 1))

        assert len(later) > len(earlier)
        assert later[: len(earlier)] == earlier

    def test_a_fresh_provider_serves_the_same_bars(self, demo_dir):
        first = served(demo_dir, WEDNESDAY, ms(2026, 11, 1))
        again = asyncio.run(
            DemoProvider(demo_dir=demo_dir, now=lambda: WEDNESDAY).get_bars(
                "NQ", "5m", start_time=when(ms(2026, 11, 1)), end_time=when(WEDNESDAY)
            )
        )

        assert again == first

    def test_a_clock_inside_the_original_stretch_needs_nothing_more(self, demo_dir):
        june = ms(2026, 6, 10, 15, 7)

        found = served(demo_dir, june, ms(2026, 6, 1))

        assert found[-1].time == ms(2026, 6, 10, 15, 0)

    def test_the_available_range_follows_the_clock(self, demo_dir):
        provider = DemoProvider(demo_dir=demo_dir, now=lambda: WEDNESDAY)

        first, last = provider.available_range("NQ")

        assert first == 1769990400000
        assert last == ms(2026, 11, 18, 15, 0)

    def test_a_server_left_running_past_the_end_of_a_stretch_picks_up_the_next(self, demo_dir):
        # Each stretch is 180 days. The first extension ends on 28 January
        # 2027; a process that was already up on the 27th must not go empty on
        # the 3rd of February -- the very failure this replaces, on a timer.
        clock = {"now": ms(2027, 1, 27, 15, 7)}
        provider = DemoProvider(demo_dir=demo_dir, now=lambda: clock["now"])
        start = when(ms(2027, 1, 1))
        first = asyncio.run(
            provider.get_bars("NQ", "5m", start_time=start, end_time=when(clock["now"]))
        )

        clock["now"] = ms(2027, 2, 3, 15, 7)
        later = asyncio.run(
            provider.get_bars("NQ", "5m", start_time=start, end_time=when(clock["now"]))
        )

        assert later[: len(first)] == first
        assert later[-1].time == ms(2027, 2, 3, 15, 0)

    def test_the_join_between_two_extensions_is_as_seamless_as_the_first(self, demo_dir):
        now = ms(2027, 2, 3, 15, 7)

        around = served(demo_dir, now, ms(2027, 1, 27, 12), ms(2027, 1, 29))
        before = [candle for candle in around if candle.time < ms(2027, 1, 28)]
        after = [candle for candle in around if candle.time >= ms(2027, 1, 28)]

        assert before and after
        assert abs(after[0].open - before[-1].close) <= 0.25
