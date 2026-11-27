# Market Replay Lab

Mark a setup on a chart, test it against history, and read the win rate —
instead of spending months stepping through bar replay by hand.

Educational and research use only. Historical results do not guarantee future
performance.

---

## Running it

Errors appear in the on-screen **Error log**. Open it to see timestamps,
operations, HTTP status and server reference IDs, or download its JSON log.
The last 100 distinct failures are kept in this browser tab's session storage;
repeated failures are grouped. Dismissing a notification preserves its log.
Cancelled requests are excluded. Browser failures are also logged to the console.

Backend warnings, failed requests and exception traces are saved to
`backend/var/logs/backend.log` (5 MB rotation, three backups). `LOG_FILE` can
override the path. Match an on-screen reference ID to the backend log when
investigating a failure. Logged messages redact common credential fields;
request bodies, headers and query strings are excluded from request diagnostics.
Backend tests use a temporary diagnostic log, so intentionally simulated
provider outages, rate limits and crashes do not appear as application failures.

Two processes: a FastAPI backend on port 8000 and a Vite frontend on 5173.

After installing the backend and frontend dependencies below, run **`npm run dev` from the repository root**.
This starts both servers, waits for backend readiness, and opens the frontend
at `http://localhost:5173`. Keep that terminal running; Ctrl+C stops both.
Local API requests use Vite's proxy, avoiding localhost IPv4/IPv6 and CORS mismatches.

For Massive CME Group futures, set `DATA_PROVIDER=massive` in `backend/.env`
alongside `MASSIVE_API_KEY`. This mode uses Massive exclusively and invalidates
cached prices from other sources on startup while preserving saved backtests.
ES and NQ are CME products; YM is CBOT (also CME Group). The application
stitches individual quarterly contracts without back-adjustment.

**Requirements: Python 3.10 or newer** (3.12 recommended) and Node 18+.

> The `python3` that ships with macOS is usually 3.9, which is too old — the
> models use `str | None` annotations that Pydantic and SQLAlchemy evaluate at
> import time. Check with `python3 --version`; if it is below 3.10, install a
> newer one (`brew install python@3.12`) and use `python3.12` explicitly when
> creating the virtual environment. Building the venv with the wrong
> interpreter is the one mistake that is awkward to undo — everything installs
> cleanly and then fails at startup.

### Backend

<details open>
<summary><b>macOS / Linux</b></summary>

```bash
cd backend && python3.12 -m venv .venv && .venv/bin/pip install -r requirements.txt
```

```bash
cd backend && .venv/bin/python -m uvicorn app.main:app --reload --port 8000
```
</details>

<details>
<summary><b>Windows</b></summary>

```powershell
cd backend; python -m venv .venv; .venv\Scripts\pip install -r requirements.txt
```

```powershell
cd backend; .venv\Scripts\python -m uvicorn app.main:app --reload --port 8000
```
</details>

The difference is only the layout of the virtual environment: POSIX puts
executables in `.venv/bin`, Windows in `.venv\Scripts`. Everything after that
is identical. Calling the interpreter through its full path means you never
have to remember whether the environment is activated.

### Frontend

Same on every platform, in a second terminal:

```bash
cd frontend && npm install && npm run dev
```

Then open http://localhost:5173. Interactive API docs are at
http://localhost:8000/docs.

No API key is needed to start: without one the backend uses Yahoo Finance, and
with a Massive key it tries Massive first and falls back to Yahoo
(`DATA_PROVIDER=auto`, the default). Bundled demo data is in neither chain, so a
quota or an outage never quietly swaps generated candles in for real prices; ask
for it by name with `DATA_PROVIDER=demo`. Demo data is synthetic and generated
from fixed seeds, and runs up to the latest closed bar so every history
preset has candles; the UI labels it as such everywhere it appears, so a win
rate computed on it can never be mistaken for one computed on real prices.
To use live data, put `MASSIVE_API_KEY=...` in `backend/.env` (see
`backend/.env.example`; keys come from https://massive.com/dashboard/keys).

Massive serves individual contracts, not continuous series, so `ES`, `NQ` and
`YM` are stitched from whichever contract was front month at the time, rolling
on the second Thursday of each quarterly delivery month. The stitched series is
**not** back-adjusted: prices step at every roll, because those are the prices
that actually traded. The free Massive tier allows 5 requests per minute; the
candle cache is what keeps that workable.

### Tests

```bash
cd backend && .venv/bin/python -m pytest tests/ -q      # .venv\Scripts\ on Windows
```

```bash
cd frontend && npm test
```

### Housekeeping

Saved backtest runs store their metrics as computed at the time and are never
recalculated on read, so a change to the metrics leaves old runs inconsistent
with new ones. To clear them (the candle cache is left alone):

```bash
cd backend && .venv/bin/python -m scripts.clear_backtests        # dry run
```

Add `--yes` to delete, or `--before YYYY-MM-DD` to keep recent runs.

**Real and generated bars are never stored in the same series.** Demo data is a
stand-in for a provider that could not answer, and a chart draws every candle
the same way — nothing on screen would say which ones were invented, and a win
rate measured across the join would be neither measured nor simulated. So a
demo fetch into a series that holds real prices is declined and reported as a
range that could not be filled, real bars arriving for a demo series evict the
placeholders, and the backend removes any leftover mixture on startup, naming
what it dropped in the log. Whatever remains, a window is labelled by what it
actually contains rather than by whichever provider wrote to it last.

---

## How it fits together

```
Market data provider  ->  backend cache  ->  ICT detectors  ->  chart overlays
   (Massive/Yahoo)         (SQLite)         swings, FVG, SMT        (canvas)
                                 |
                                 +-------->  pattern search  ->  backtest engine
                                             (deterministic)      win rate, equity,
                                                                  trade list
```

- `backend/app/providers/` — vendor adapters behind one interface, with a
  health registry and automatic fallback.
- `backend/app/services/candle_service.py` — cache lookup, gap-only fetching,
  aggregation. Every bar in the app comes through here.
- `backend/app/analysis/` — the ICT detectors. Pure, deterministic, no training.
- `backend/app/backtesting/` — event-based simulation, one bar at a time.
- `frontend/src/components/chart/` — Lightweight Charts plus our own overlay.

### The detectors

| Detector | Rule |
|---|---|
| **Swing point** | A candle whose high is not exceeded by the `strength` candles either side. Reports `confirmed_time` — the bar at which it became knowable — so nothing trades on a pivot that had not formed yet. |
| **Fair value gap** | Three candles where the first and third do not overlap. Tracks first touch, full fill, and how deep price traded back in. |
| **SMT divergence** | Two correlated markets at the same two bar times, where exactly one took the level. Bearish at a high, bullish at a low. |

An SMT divergence is only reported as valid when both anchors are meaningful on
the *reference* chart too — either both are swing points (`swing_pair`), or an
anchor sits exactly on the high or low of a fair value gap (`fvg_edge`).
Anything else is `unconfirmed` and hidden by default.

---

## Running a test

1. **Mark the setup.** Drag the *Select setup* tool across the candles that
   form it. Five candles is the minimum a pattern can be described in.
2. **Say where to look.** Drag the *Test window* tool across the stretch of
   history to search. Candles outside it stay on the chart, drawn exactly as
   before, and are simply not searched — the context either side of a run is
   how you tell whether the run asked a sensible question. Without a window,
   the lookback field decides, counting back from the end of the loaded range.
3. **Set the stop and the target**, then press *Test strategy*. There is no buy
   or sell button: the engine takes every match it finds and reports what
   happened.
4. **Read the trades on the chart.** Each one is drawn as the long or short
   position box it would have been marked up as by hand — reward one side of
   the entry, risk the other, the box running from entry to exit so its width
   is the holding period.
5. **Check its reasoning.** Click a trade, on the chart or in the table, and
   the results panel states it in order: the window that matched the setup,
   what the detectors had standing there at the time, the prices the rules put
   the stop and target at, and how it ended. The chart draws that same
   evidence over the bars it came from.

### The chart starts clean

Every detector runs on every bar — the pattern search needs them — but
**none of them are drawn** until you ask. Painted all at once, swings, gaps and
divergences cover an index future end to end, which is exactly when the chart
stops being readable. The switches are in the Analysis panel, and the evidence
for a selected trade appears whatever they say.

Drawings are directly editable: click one to select it, drag its body to move
it or a handle to reshape it, recolour or delete it from the bar that appears
against it, and Ctrl+Z takes back the last change. A drag is one undo step, not
a hundred.

---

## Two decisions worth knowing

**Lightweight Charts, not Advanced Charts.** TradingView's Advanced Charts
licence covers companies shipping public web projects and explicitly excludes
personal use, hobby study and prototyping — which is what this is. Lightweight
Charts is Apache-2.0 and can be used freely. The cost is that it ships no
drawing tools, so `ChartOverlay.tsx` implements them: a trend line between two
points, a horizontal level, and a zone.

Drawings are stored in **market coordinates** (time and price), never pixels.
That is what lets a level stay on the same candle through zooming, panning and
an interval change, and it is why drawings survive a page reload.

**Correlated charts are stacked and locked together.** SMT divergence is read by
looking straight down a vertical line — the same candle on NQ and on ES, one
above the other. `chartSync.ts` keeps the crosshair and scroll position
identical across panels so that line means the same moment on every chart.

---

## GXT research backtesting

The strategy panel now offers **Backtest model → GXT research (experimental)**.
It scans complete 4H sweep/reclaim profiles, checks synchronized comparison
markets, and waits for lower-timeframe displacement-gap confirmation. Signals
use the existing execution simulator and appear as labelled chart positions
with saved entry evidence. No example selection is required.

This is a documented research hypothesis, **not a trained neural network or a
verified implementation of Garrett's complete GXT Model**. PSP, Strength Switch
and the full Universal Sequence still need precise rules and reviewed examples.
See [the executable rules and training prerequisites](backend/GXT_RESEARCH.md).

## Not built yet

- **Machine learning.** Deliberately deferred. The plan is to wire the pipeline
  end to end first, then let a model consume the detector output as features —
  XGBoost, MiniRocket and TS2Vec are the candidates. The detectors are rule-based
  and stay that way; a model would sit above them in the strategy builder.
- **Forward testing.** Live alerts when a setup appears in real time. Needs a
  live data feed, which backtesting does not.
