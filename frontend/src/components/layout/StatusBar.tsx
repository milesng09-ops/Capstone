/**
 * The strip along the bottom: how much history is loaded, what the held tool
 * does, and the disclaimer.
 *
 * The range presets belong down here next to the time axis they stretch, which
 * is the convention every charting platform settled on. The tool hint used to
 * be a banner that pushed the charts down each time a tool was picked; a fixed
 * strip says the same thing without the layout moving underneath the pointer.
 *
 * The disclaimer is last but not optional. This tool produces win rates from
 * historical data, and a number like that has to travel with the caveat that
 * it was measured against the past.
 */

import { useEffect, useState } from 'react'

import { SegmentedControl } from '@/components/ui/fields'
import { ErrorLogButton } from '@/components/layout/ErrorLog'
import { useSymbols } from '@/hooks/useMarketData'
import {
  longestRange,
  RANGE_PRESETS,
  useTimeZone,
  useWorkspace,
  type RangeDays,
} from '@/store/workspace'
import { TOOL_HINTS, TOOL_LABELS } from '@/types/drawing'
import { INTERVAL_LABELS } from '@/types/market'
import { cn } from '@/utils/cn'
import { formatClock } from '@/utils/format'
import { offsetLabel, TIME_ZONES, timeZoneLabel } from '@/utils/timezone'

const DISCLAIMER =
  'Educational and research use only. Historical results do not guarantee future performance, and a backtest measures a rule against the past, not the market you will actually trade.'

/** The same caveat, for a bar too narrow to finish the sentence. */
const SHORT_DISCLAIMER = 'Educational use only — past results are not future performance.'

/**
 * The running clock, and the zone every timestamp in the app is read against.
 *
 * It ticks for a reason beyond decoration. The same bar is a different hour to
 * a trader in London and one in Chicago, and a session boundary read off the
 * wrong clock is a wrong answer; a clock that moves says which one the charts
 * are using right now. The offset beside it is computed from the current
 * instant, so it follows the twice-yearly daylight-saving shift that a fixed
 * label would get wrong for weeks at a time.
 */
function Clock({ className }: { className?: string }) {
  // The choice drives the picker; the resolved zone drives the clock, since
  // `Exchange` and `Local` are answers rather than zones.
  const choice = useWorkspace((state) => state.timeZone)
  const zone = useTimeZone()
  const setTimeZone = useWorkspace((state) => state.setTimeZone)

  const primarySymbol = useWorkspace((state) => state.primarySymbol)
  const setExchangeZone = useWorkspace((state) => state.setExchangeZone)
  const symbols = useSymbols()

  const [now, setNow] = useState(() => Date.now())

  // Where the instrument trades is the backend's answer, not ours: it travels
  // with the symbol, so charting something that is not a CME future later
  // moves the clock without any change here.
  useEffect(() => {
    const instrument = symbols.data?.find((item) => item.symbol === primarySymbol)
    if (instrument?.timezone) setExchangeZone(instrument.timezone)
  }, [symbols.data, primarySymbol, setExchangeZone])

  useEffect(() => {
    // Tick on the second boundary rather than every 1000ms from mount, so the
    // seconds never sit a fraction behind the wall clock they claim to show.
    let timer = 0
    const schedule = () => {
      timer = window.setTimeout(() => {
        setNow(Date.now())
        schedule()
      }, 1000 - (Date.now() % 1000))
    }
    schedule()
    return () => window.clearTimeout(timer)
  }, [])

  return (
    <div className={cn('flex shrink-0 items-center gap-1.5 pl-2', className)}>
      <span className="numeric text-2xs tabular-nums text-foreground">
        {formatClock(now, zone)}
      </span>
      <span className="text-2xs text-muted-foreground">{offsetLabel(zone, now)}</span>
      <select
        aria-label="Time zone"
        title={`Charts and timestamps are shown in ${timeZoneLabel(choice)} time (${zone})`}
        className="cursor-pointer rounded bg-transparent px-1 py-0.5 text-base text-muted-foreground outline-none md:text-2xs hover:bg-secondary hover:text-foreground"
        value={choice}
        onChange={(event) => setTimeZone(event.target.value)}
      >
        {TIME_ZONES.map((zone) => (
          <option key={zone.value} value={zone.value}>
            {zone.label}
          </option>
        ))}
      </select>
    </div>
  )
}

export function StatusBar() {
  const rangeDays = useWorkspace((state) => state.rangeDays)
  const interval = useWorkspace((state) => state.interval)
  const setRangeDays = useWorkspace((state) => state.setRangeDays)
  const tool = useWorkspace((state) => state.tool)

  /*
   * A strip that wraps instead of scrolling, and never cuts a sentence short.
   *
   * It was a single 28px row that scrolled sideways. At 390px it was 524px
   * wide, so the clock and the time zone picker sat off the screen with
   * nothing to say the bar scrolled (V4-04); below 640px the disclaimer was
   * hidden outright, with a win rate on screen and no caveat anywhere, and at
   * every other width it was cut off mid-clause with an ellipsis (V4-01). A
   * caveat that is cut short is no better than one that is missing, and a
   * control that is off the screen is not a control, so the bar now wraps:
   * one row where everything fits, two where it does not, three at the very
   * narrowest.
   *
   * On a phone (`order-*` below `sm`) that is the history presets and the
   * error log on the first row, the disclaimer beside the clock on the second.
   * From `sm` the error log and the clock are one block, pushed to the right
   * wherever it lands; from `lg` the disclaimer sits against it, as it always
   * did.
   */
  return (
    <footer className="panel flex min-h-7 shrink-0 flex-wrap items-center gap-x-2 gap-y-0.5 border-t border-border px-2">
      <div className="flex shrink-0 items-center gap-2">
        <span className="label-caps hidden sm:block">History</span>
        <SegmentedControl<string>
          variant="plain"
          value={String(rangeDays)}
          options={RANGE_PRESETS.map((days) => {
            // Shown but disabled rather than hidden: a row of presets that
            // changes length as you switch interval is harder to read than one
            // that stays put and says why a button is out of reach.
            const tooMuch = days > longestRange(interval)
            return {
              value: String(days),
              label: days >= 365 ? `${days / 365}y` : `${days}d`,
              disabled: tooMuch,
              title: tooMuch
                ? `${days} days of ${INTERVAL_LABELS[interval]} candles is more than one ` +
                  'request can carry. Load less history, or use a larger interval.'
                : `Load ${days} days of candles`,
            }
          })}
          onChange={(value) => setRangeDays(Number(value) as RangeDays)}
        />
      </div>

      {tool !== 'cursor' && (
        <>
          <span className="bar-divider hidden sm:block" />
          {/*
           * `basis-0`: it takes the room that is left and never asks for any, so
           * picking a tool cannot push the strip onto a new row -- the layout
           * moving under the pointer is what this strip replaced a banner to
           * avoid. Hidden on a phone, where there was never room to read it.
           */}
          <p className="hidden min-w-0 flex-1 basis-0 truncate text-2xs text-foreground sm:block">
            <span className="font-medium">{TOOL_LABELS[tool]}</span>
            <span className="text-muted-foreground"> — {TOOL_HINTS[tool]}</span>
          </p>
        </>
      )}

      {/*
       * Two lengths of the same caveat. The full sentence is about 960px long,
       * which fits beside everything else in this strip only from about 1700px,
       * so until then the short form runs -- all of it, wrapping onto a second
       * line where it must, never ending in an ellipsis. The full text stays
       * on the tooltip. It shortens; it never disappears and is never cut.
       */}
      <p
        className="order-3 min-w-0 flex-[1_1_8rem] text-2xs leading-snug text-muted-foreground sm:order-none sm:flex-none lg:ml-auto"
        title={DISCLAIMER}
      >
        <span className="min-[1700px]:hidden">{SHORT_DISCLAIMER}</span>
        <span className="hidden min-[1700px]:inline">{DISCLAIMER}</span>
      </p>

      {/* `contents` below `sm`: the two are then separate items, one to each row. */}
      <div className="contents sm:ml-auto sm:flex sm:shrink-0 sm:items-center sm:gap-2 lg:ml-0">
        <ErrorLogButton className="order-2 ml-auto sm:order-none sm:ml-0" />
        <Clock className="order-4 max-sm:ml-auto sm:order-none" />
      </div>
    </footer>
  )
}
