import { CalendarRange, Play } from 'lucide-react'

import { NumberField, SelectField, ToggleField } from '@/components/ui/fields'
import { Button, Disclosure, Spinner } from '@/components/ui/primitives'
import { RunProgress } from '@/components/panels/RunProgress'
import { buildGxtRequest, effectiveLookbackDays, useRunBacktest } from '@/hooks/useBacktest'
import { useChartRange } from '@/hooks/useChartRange'
import { useChartedSymbols, useSymbolInterval, useTimeZone, useWorkspace } from '@/store/workspace'
import { formatDateTime } from '@/utils/format'
import type { GxtKillzone } from '@/types/backtest'

/** The named windows of app.analysis.sessions, New York time. */
const KILLZONES: [GxtKillzone, string][] = [
  ['asia', 'Asia 20:00–00:00'], ['london', 'London 02:00–05:00'],
  ['new_york_am', 'New York AM 07:00–10:00'], ['new_york_pm', 'New York PM 13:30–16:00'],
]

export function GxtStrategyPanel() {
  useTimeZone()
  const symbols = useChartedSymbols()
  const state = useWorkspace()
  const interval = useSymbolInterval(state.primarySymbol)
  const range = useChartRange(interval)
  const run = useRunBacktest()
  // The store's job, not only this hook: a run resumed after a refresh, or
  // started before this panel remounted, is still a run in progress.
  const runJob = useWorkspace((s) => s.runJob)
  const running = run.isPending || runJob?.status === 'running'
  const runError = useWorkspace((s) => s.runError)
  const { gxt, rules, search, testWindow } = state
  const sequenceModel = gxt.sequence_model ?? 'c2_continuation'
  const continuation = sequenceModel === 'c2_continuation'
  // CISD is the default for both models; each keeps its older rule selectable.
  const entryTrigger = gxt.entry_trigger ?? 'cisd'
  const cisd = entryTrigger === 'cisd'
  const entryInterval = gxt.entry_interval ?? interval
  const intervals = gxt.require_rulebook_etf
    ? (['1m', '3m', '5m'] as const)
    : (['1m', '2m', '3m', '5m', '15m', '30m', '1h'] as const)
  const supported = intervals.some(value => value === entryInterval)
  const missingReference = gxt.require_cross_asset && symbols.length < 2
  const start =
    testWindow?.start_time ??
    range.to - effectiveLookbackDays(state.gxtLookbackDays, state.interval) * 86_400_000
  const end = testWindow?.end_time ?? range.to

  const submit = () => {
    const request = buildGxtRequest({
      primarySymbol: state.primarySymbol, symbols, interval,
      rules, search: { ...search, lookbackDays: state.gxtLookbackDays }, gxt: { ...gxt, sequence_model: sequenceModel }, rangeEnd: range.to, testWindow,
    })
    // useRunBacktest puts the finished run on screen and focuses its first trade.
    run.mutate(request)
  }

  return (
    <div className="flex h-full min-h-0 flex-col p-3">
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
        <p className="rounded border border-amber-500/30 bg-amber-500/10 p-2 text-2xs leading-relaxed">
          Experimental rules, not a trained GXT network. The continuation variant models
          the 4H-open / 1H-C2 sequence from Garrett’s public lessons. Gap selection,
          full narrative, PSP and Strength Switch still require reviewed definitions.
        </p>
        <ToggleField label="Use cached data only (fast)" checked={Boolean(gxt.use_cached_data_only)}
          onChange={(use_cached_data_only) => state.updateGxt({ use_cached_data_only })} />
        <p className="text-2xs text-muted-foreground">
          {gxt.use_cached_data_only
            ? 'Scans only the Massive CME candles already stored here: no requests and no waiting, but only history the chart has loaded.'
            : "Fetches any missing history from Massive at its free-tier pace (5 requests a minute), so a long window can take minutes. If Massive refuses further requests, the run continues on the stored candles."}
        </p>
        <Button size="sm" variant="secondary" disabled={run.isPending} onClick={state.loadGxtExampleWeek}>
          Load example week · 1H research baseline · NQ / ES · July 6–12, 2026 UTC
        </Button>
        <SelectField label="Sequence variant" value={sequenceModel}
          options={[{ value: 'c2_continuation', label: '4H continuation / 1H C2 (lesson subset)' },
            { value: 'legacy_gap', label: 'Legacy 4H reversal + new gap hypothesis' }]}
          onChange={(sequence_model) => state.updateGxt({ sequence_model, entry_trigger: 'cisd', require_entry_smt: undefined })} />
        <SelectField label="Entry trigger" value={entryTrigger}
          options={[{ value: 'cisd', label: 'CISD: close through the last opposite candle' },
            continuation ? { value: '4h_open', label: 'New 4H open (no confirmation)' }
              : { value: 'gap', label: 'Three-candle displacement gap' }]}
          onChange={(entry_trigger) => state.updateGxt({ entry_trigger })} />
        {cisd && <ToggleField label="Two-stage SMT (entry-timeframe SMT before the CISD)"
          checked={gxt.require_entry_smt ?? !continuation}
          hint="Stage one is the 4H/1H sweep a comparison market did not join. Stage two needs a swing SMT on the entry timeframe with the trade's bias, confirmed by the CISD candle. On by default for reversals, off for continuation (one stage), as in the rulebook."
          onChange={(require_entry_smt) => state.updateGxt({ require_entry_smt })} />}
        {continuation ? <>
          <ol className="list-decimal space-y-1 pl-4 text-2xs text-muted-foreground">
            <li>Confirm a closed 1H C2 reversal in the final hour of the prior 4H candle.</li>
            <li>Optionally require a comparison market not to sweep at the same 1H timestamps.</li>
            {cisd
              ? <li>In the new 4H candle, wait for an entry-timeframe close through the open of the last candle against the trade (CISD). Enter at that close.</li>
              : <li>Enter the new 4H open, which is the start of 1H C3. No confirmation is required.</li>}
            <li>Research stop: beyond 1H C2. Research target: prior 4H extreme. Check reward/risk at entry.</li>
          </ol>
          <a className="block text-2xs text-primary underline" href="https://www.youtube.com/watch?v=BueHY7EFUx0&t=86" target="_blank" rel="noreferrer">Garrett: continuation sequence, 1:26</a>
          <a className="block text-2xs text-primary underline" href="https://www.youtube.com/watch?v=ayW4VPUw2yk&t=32" target="_blank" rel="noreferrer">Garrett: C2 closure, 0:32</a>
        </> :
        <ol className="list-decimal space-y-1 pl-4 text-2xs text-muted-foreground">
          <li>Wait for C2 to sweep one side of C1 and close back inside, with its body pointing toward reversal.</li>
          <li>Optionally require another market not to sweep that side at the same 4H timestamps.</li>
          {cisd
            ? <li>After C2 closes, wait for an entry-timeframe close through the open of the last candle against the trade (CISD).</li>
            : <li>Wait for a new three-candle displacement gap on the chart timeframe after C2 closes.</li>}
          <li>Enter at that close (the next open). Stop beyond C2; target the opposite C1 extreme. Skip insufficient reward/risk.</li>
        </ol>}
        <p className="text-2xs text-muted-foreground">
          Trade {state.primarySymbol} on {entryInterval}; compare {symbols.filter(s => s !== state.primarySymbol).join(', ') || 'none'}.
          {' '}4H context is built from complete chart candles on the 18:00 New York session grid.
          One entry attempt per profile; expires before the next 4H close.
        </p>
        <ToggleField label="Use GXT rulebook execution timeframes" checked={Boolean(gxt.require_rulebook_etf)}
          hint="H4+ sets context. M90, H1, M30 and M15 align the swing. Execute on M5, M3 or M1. The scanner currently checks only the documented research subset."
          onChange={(enabled) => state.updateGxt({ require_rulebook_etf: enabled,
            ...(enabled && !['1m', '3m', '5m'].includes(entryInterval) ? { entry_interval: '5m' } : {}) })} />
        <SelectField label="Entry timeframe" value={gxt.entry_interval ?? 'chart'}
          options={[{ value: 'chart', label: `Use chart (${interval})` },
            ...intervals.map(value => ({ value, label: value }))]}
          onChange={(value) => state.updateGxt({ entry_interval: value === 'chart' ? null : value as NonNullable<typeof gxt.entry_interval> })} />
        <p className="text-2xs text-muted-foreground">4H context stays fixed. Entry confirmation and execution use {entryInterval} candles, independent of the displayed chart.</p>
        {!continuation && entryInterval === '1h' && <p className="text-2xs text-amber-300">1h entries allow only three closed candles before the 4H opportunity expires. The 12-bar setting cannot extend that expiry. Select a finer entry timeframe to test lower-timeframe confirmations.</p>}
        <SelectField label="Direction" value={gxt.direction}
          options={[{ value: 'both', label: 'Both' }, { value: 'long', label: 'Long' }, { value: 'short', label: 'Short' }]}
          onChange={(direction) => state.updateGxt({ direction })} />
        <ToggleField label="Require cross-asset sweep divergence" checked={gxt.require_cross_asset}
            hint={`All enabled comparisons need matched ${continuation ? '1H' : '4H'} data; at least one must not sweep the corresponding extreme.`}
          onChange={(require_cross_asset) => state.updateGxt({ require_cross_asset })} />
        <ToggleField label="Entries only 09:30–11:00 New York" checked={gxt.ny_morning_only}
          onChange={(ny_morning_only) => state.updateGxt({ ny_morning_only })} />
        <p className="pt-1 text-2xs font-semibold">From the GXT notes (off unless switched on)</p>
        <SelectField label="Target" value={gxt.target_mode ?? 'setup'}
          options={[{ value: 'setup', label: continuation ? 'Prior 4H extreme (setup)' : 'Opposite C1 extreme (setup)' },
            { value: 'previous_day', label: "Previous day's high / low (ERL)" }]}
          onChange={(target_mode) => state.updateGxt({ target_mode })} />
        <ToggleField label="C2 must reach the previous day's key level" checked={Boolean(gxt.require_key_level)}
          hint="Longs: C2's low reaches the previous session day's low. Shorts: C2's high reaches its high. Days start 18:00 New York."
          onChange={(require_key_level) => state.updateGxt({ require_key_level })} />
        {gxt.require_key_level && <NumberField label="Key level tolerance (%)" value={gxt.key_level_tolerance_percent ?? 0.1}
          min={0} max={2} step={0.05}
          onChange={(key_level_tolerance_percent) => state.updateGxt({ key_level_tolerance_percent })} />}
        {continuation && <ToggleField label="C2 must close in the trade's direction" checked={Boolean(gxt.require_c2_body)}
          hint={"\"C2 must be a reversal\". The reversal model always checks this."}
          onChange={(require_c2_body) => state.updateGxt({ require_c2_body })} />}
        <div className="space-y-1">
          <p className="text-2xs text-muted-foreground">Killzones for the entry (none chosen = any time)</p>
          {KILLZONES.map(([key, label]) => <ToggleField key={key} label={label}
            checked={(gxt.killzones ?? []).includes(key)}
            onChange={(on) => state.updateGxt({ killzones: on
              ? [...(gxt.killzones ?? []), key]
              : (gxt.killzones ?? []).filter(k => k !== key) })} />)}
        </div>
        <ToggleField label="Hold through the session break" checked={Boolean(gxt.hold_through_session_break)}
          onChange={(hold_through_session_break) => state.updateGxt({ hold_through_session_break })} />
        <p className="text-2xs leading-relaxed text-muted-foreground">
          Off (default): a trade still open at the daily break (4:00 pm Chicago, 5:00 pm New York) is closed at the last
          bar before it as "End of data". On: it runs on across that break to its stop, target or time limit; the
          price can reopen beyond its stop or target, and it then fills at the reopen price. Weekends and holidays
          still end the trade.
        </p>
        <div className="grid grid-cols-2 gap-2">
          <NumberField label="Minimum reward/risk" value={gxt.minimum_reward_risk} min={0.1} max={20} step={0.1}
            onChange={(minimum_reward_risk) => state.updateGxt({ minimum_reward_risk })} />
          <NumberField label="Stop buffer (ticks)" value={gxt.stop_buffer_ticks} min={1} max={100}
            onChange={(stop_buffer_ticks) => state.updateGxt({ stop_buffer_ticks })} />
          {(!continuation || cisd) && <NumberField label="Confirmation bars" value={gxt.confirmation_bars} min={3} max={240}
            onChange={(confirmation_bars) => state.updateGxt({ confirmation_bars })} />
          }
          {!continuation && entryTrigger === 'gap' && <NumberField label="Min body / range" value={gxt.minimum_body_fraction} min={0} max={1} step={0.05}
            hint="Minimum middle-candle body fraction for the displacement gap."
            onChange={(minimum_body_fraction) => state.updateGxt({ minimum_body_fraction })} />}
        </div>
        <Disclosure label="Test window" defaultOpen summary="No example selection needed">
          <p className="text-2xs">{formatDateTime(start)} → {formatDateTime(end)}</p>
          <Button size="sm" variant="secondary" onClick={() => state.setTool('window')}>
            <CalendarRange size={12} /> Draw test window
          </Button>
          {testWindow ? <Button size="sm" variant="ghost" onClick={() => state.setTestWindow(null)}>Use lookback</Button> :
            <NumberField label="Lookback days" value={state.gxtLookbackDays} min={1} max={730}
              onChange={state.setGxtLookbackDays} />}
          <NumberField label="First signals to test" value={search.maximumMatches} min={1} max={25}
            hint="Earliest signals in time, including signals skipped at entry. Never ranked by their outcome."
            onChange={(maximumMatches) => state.updateSearch({ maximumMatches })} />
        </Disclosure>
        <Disclosure label="Execution costs and holding period" defaultOpen>
          <NumberField label="Maximum holding bars" value={rules.maximum_holding_bars} min={1} max={2000}
            onChange={(maximum_holding_bars) => state.updateRules({ maximum_holding_bars })} />
          <div className="grid grid-cols-2 gap-2">
            <NumberField label="Fees per side (%)" value={rules.fee_percent} min={0} max={5} step={0.01}
              onChange={(fee_percent) => state.updateRules({ fee_percent })} />
            <NumberField label="Slippage (%)" value={rules.slippage_percent} min={0} max={5} step={0.01}
              onChange={(slippage_percent) => state.updateRules({ slippage_percent })} />
          </div>
          <ToggleField label="Allow overlapping trades" checked={rules.allow_overlapping_trades}
            onChange={(allow_overlapping_trades) => state.updateRules({ allow_overlapping_trades })} />
        </Disclosure>
      </div>
      <div className="mt-3 shrink-0 space-y-2 border-t border-border pt-3">
        {!supported && <p className="text-2xs text-amber-300">Choose an entry timeframe of {intervals.join(', ')}.</p>}
        {missingReference && <p className="text-2xs text-amber-300">Enable an ES, NQ or YM comparison chart.</p>}
        <RunProgress />
        {runError && !running && <p role="alert" className="text-2xs text-bear">{runError}</p>}
        <Button className="w-full" variant="primary" disabled={!supported || missingReference || running}
          onClick={submit}>{running ? <Spinner /> : <Play size={14} />}
          {running ? 'Testing...' : 'Backtest GXT research'}
        </Button>
      </div>
    </div>
  )
}
