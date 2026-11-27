"""Bundled demo-data provider.

This provider is the guaranteed floor of the fallback chain: it has no network
dependency and no credentials, so the product is always fully usable.

The series it serves runs up to the clock it is given, not to a date written
into the code: the 26 Nov 2026 bug hunt found demo mode opening onto "No
candles" because the bundled data ended on 31 July (V4-02). The first 180 days
are the bundled ones, untouched; what follows is generated deterministically
(see :mod:`app.services.demo_data`), so a bar that has been served is the same
bar on any later day, and only bars that have *closed* by the clock are served.
"""

from __future__ import annotations

import logging
import threading
from bisect import bisect_left, bisect_right
from collections.abc import Callable
from datetime import datetime
from pathlib import Path

from app.config import get_settings
from app.models.domain import Candle, Instrument
from app.providers.base import MarketDataProvider, ProviderDataError
from app.providers.instruments import get_instrument, list_instruments
from app.services.demo_data import (
    DEMO_LABEL,
    FIVE_MIN_MS,
    candles_from_rows,
    covered_until_ms,
    load_demo_rows,
)
from app.utils.timeutils import now_ms, to_ms

logger = logging.getLogger(__name__)


class _Series:
    """One symbol's rows, with their times kept apart so a window is a slice."""

    __slots__ = ("rows", "times", "covered_until")

    def __init__(self, rows: list[list[float]], covered_until: int) -> None:
        self.rows = rows
        self.times = [int(row[0]) for row in rows]
        self.covered_until = covered_until


class DemoProvider(MarketDataProvider):
    name = "demo"
    display_name = "Demo Data"
    native_intervals = {"5m"}
    quality = "demo"

    def __init__(self, demo_dir: Path | None = None, now: Callable[[], int] | None = None) -> None:
        self._demo_dir = demo_dir or get_settings().demo_dir
        #: Milliseconds since the epoch. Injected by the tests that are about
        #: the calendar; everything else gets the real clock.
        self._now = now or now_ms
        self._cache: dict[str, _Series] = {}
        self._lock = threading.Lock()

    async def is_configured(self) -> bool:
        return True

    async def get_symbols(self) -> list[Instrument]:
        instruments = list_instruments()
        for instrument in instruments:
            instrument.contract_note = (
                f"{DEMO_LABEL} Synthetic continuous series generated from a fixed seed."
            )
        return instruments

    def _series(self, symbol: str) -> _Series:
        """Loaded once per process, and again once the clock passes what it covers.

        The rows are immutable, so holding them is safe; what changes with the
        clock is only how many stretches of the series exist yet.
        """

        now = self._now()
        with self._lock:
            cached = self._cache.get(symbol)
            if cached is None or now >= cached.covered_until:
                rows = load_demo_rows(self._demo_dir, symbol, until_ms=now)
                if not rows:
                    raise ProviderDataError(
                        f"Demo dataset for {symbol} is empty", provider=self.name
                    )
                cached = _Series(rows, covered_until_ms(now))
                self._cache[symbol] = cached
                logger.info("Loaded %s demo bars for %s", len(rows), symbol)
            return cached

    async def get_bars(
        self,
        symbol: str,
        interval: str,
        start_time: datetime,
        end_time: datetime,
    ) -> list[Candle]:
        instrument = get_instrument(symbol)
        if interval not in self.native_intervals:
            # The candle service aggregates; a direct call is a programming error.
            raise ProviderDataError(
                f"Demo provider serves {sorted(self.native_intervals)} only", provider=self.name
            )

        series = self._series(instrument.symbol)
        # A bar opening at `latest_open` or earlier has closed by now; the one
        # after it is still forming, and a provider with a real feed would not
        # have served it as a finished bar either.
        latest_open = self._now() - FIVE_MIN_MS
        low = bisect_left(series.times, to_ms(start_time))
        high = bisect_right(series.times, min(to_ms(end_time), latest_open))
        return candles_from_rows(instrument.symbol, series.rows[low:high])

    def available_range(self, symbol: str) -> tuple[int, int] | None:
        try:
            series = self._series(symbol)
        except ProviderDataError:  # pragma: no cover - defensive
            return None
        closed = bisect_right(series.times, self._now() - FIVE_MIN_MS)
        if closed == 0:
            return None
        return series.times[0], series.times[closed - 1]
