import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { GxtStrategyPanel } from '@/components/panels/GxtStrategyPanel'
import { GxtTradeEvidence } from '@/components/panels/GxtTradeEvidence'
import { buildGxtRequest } from '@/hooks/useBacktest'
import { useWorkspace } from '@/store/workspace'
import { DEFAULT_GXT_SETTINGS, DEFAULT_SEARCH_CONFIG, DEFAULT_TRADE_RULES, type GxtEvidence, type Trade } from '@/types/backtest'

const mutate = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/useBacktest', async (original) => ({
  ...await original<typeof import('@/hooks/useBacktest')>(),
  useRunBacktest: () => ({ mutate, isPending: false, isError: false }),
}))

beforeEach(() => {
  mutate.mockReset()
  useWorkspace.setState({
    primarySymbol: 'NQ', compareSymbols: ['ES'], interval: '1h', selection: null,
    testWindow: null, gxt: { ...DEFAULT_GXT_SETTINGS },
    rules: { ...DEFAULT_TRADE_RULES }, search: { ...DEFAULT_SEARCH_CONFIG },
    chartSync: { ...useWorkspace.getState().chartSync, interval: true }, intervalOverrides: {},
  })
})

describe('GXT research workflow', () => {
  it('takes one stage for continuation and two for the reversal model unless set', () => {
    render(<GxtStrategyPanel />)
    const twoStage = () => screen.getByRole('switch', { name: /Two-stage SMT/ })
    expect(twoStage()).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Backtest GXT research' }))
    // Left unset, the backend applies the same model default.
    expect(mutate.mock.calls[0][0].gxt.require_entry_smt).toBeUndefined()
    fireEvent.change(screen.getByLabelText('Sequence variant'), { target: { value: 'legacy_gap' } })
    expect(twoStage()).toBeChecked()
  })
  it('selects the source-linked continuation subset and an independent entry timeframe', () => {
    useWorkspace.setState({ interval: '4h', gxt: { ...DEFAULT_GXT_SETTINGS, entry_interval: '5m' } })
    render(<GxtStrategyPanel />)
    expect(screen.getByLabelText('Sequence variant')).toHaveValue('c2_continuation')
    fireEvent.click(screen.getByRole('button', { name: 'Backtest GXT research' }))
    const request = mutate.mock.calls[0][0]
    expect(request.interval).toBe('5m')
    expect(request.gxt.sequence_model).toBe('c2_continuation')
  })
  it('uses the primary pane interval when charts are unlinked', () => {
    useWorkspace.setState({
      interval: '4h', gxt: { ...DEFAULT_GXT_SETTINGS, entry_interval: null }, intervalOverrides: { NQ: '5m' },
      chartSync: { ...useWorkspace.getState().chartSync, interval: false },
    })
    render(<GxtStrategyPanel />)
    fireEvent.click(screen.getByRole('button', { name: 'Backtest GXT research' }))
    expect(mutate.mock.calls[0][0].interval).toBe('5m')
  })

  it('can run without a selected example and preserves the research identity', () => {
    render(<GxtStrategyPanel />)
    fireEvent.click(screen.getByRole('button', { name: 'Backtest GXT research' }))
    const request = mutate.mock.calls[0][0]
    expect(request.strategy).toBe('gxt_research')
    expect(request.trade.entry_type).toBe('next_open')
    expect(request.learning.enabled).toBe(false)
    expect(request.search.search_symbols).toEqual(['NQ'])
    expect(request.symbols).toEqual(['NQ', 'ES'])
    expect(screen.getByText(/not a trained GXT network/)).toBeInTheDocument()
  })

  it('blocks unsupported timeframes and absent comparison markets', () => {
    useWorkspace.setState({ interval: '4h', compareSymbols: [] })
    render(<GxtStrategyPanel />)
    expect(screen.getByRole('button', { name: 'Backtest GXT research' })).toBeDisabled()
    expect(screen.getByText(/Enable an ES, NQ or YM/)).toBeInTheDocument()
  })

  it('uses the actual window rather than an unrelated pattern selection', () => {
    const request = buildGxtRequest({
      primarySymbol: 'NQ', symbols: ['NQ', 'ES'], interval: '5m',
      rules: DEFAULT_TRADE_RULES, search: DEFAULT_SEARCH_CONFIG, gxt: DEFAULT_GXT_SETTINGS,
      rangeEnd: 10_000, testWindow: { start_time: 8_000, end_time: 4_000 },
    })
    expect(request.search.lookback_start).toBe(4_000)
    expect(request.search.lookback_end).toBe(8_000)
    expect(request.selection).toEqual({ start_time: 4_000, end_time: 8_000 })
    expect(request.detectors.require_fair_value_gap).toBe(false)
  })

  it('explains saved rule evidence without presenting a similarity score', () => {
    const evidence: GxtEvidence = {
      direction: 'long', profile: 'bullish_sweep_reclaim', context_start: 1_000,
      context_end: 2_000, confirmed_at: 3_000, signal_bar_time: 2_500,
      swept_level: 100, stop_price: 97.75, target_price: 140,
      gap_bottom: 105, gap_top: 107, reference_symbols: ['ES'],
      opposed_close_symbols: ['ES'], entry_session_ny: '2026-01-06T05:00:00-05:00',
      steps: ['C2 swept the prior low and reclaimed the range.'],
    }
    const trade = {
      trade_number: 1, direction: 'long', symbol: 'NQ', entry_price: 109,
      stop_price: 97.75, target_price: 140, same_bar_ambiguity: true,
      exit_reason: 'stop_loss',
    } as Trade
    render(<GxtTradeEvidence trade={trade} evidence={evidence} />)
    expect(screen.getByText(/C2 swept the prior low/)).toBeInTheDocument()
    expect(screen.getByText(/not a verified PSP/)).toBeInTheDocument()
    expect(screen.getByText(/stop assumed first/)).toBeInTheDocument()
    expect(screen.queryByText(/similarity/)).not.toBeInTheDocument()
  })

  it('shows the previous-day target, key level, markets at the sweep and killzone', () => {
    const evidence: GxtEvidence = {
      direction: 'long', profile: 'bullish_sweep_reclaim', context_start: 1_000,
      context_end: 2_000, confirmed_at: 3_000, signal_bar_time: 2_500,
      swept_level: 100, stop_price: 97.75, target_price: 130, gap_bottom: null, gap_top: null,
      reference_symbols: ['ES'],
      opposed_close_symbols: ['ES'], entry_session_ny: '2026-01-06T08:00:00-05:00', steps: [],
      target_source: 'previous_day', key_level: 98.5, killzone: 'New York AM',
      leading_symbols: ['NQ'], lagging_symbols: ['ES'], psp_symbols: ['ES'],
    }
    const trade = { trade_number: 1, direction: 'long', symbol: 'NQ', entry_price: 109,
      stop_price: 97.75, target_price: 130, same_bar_ambiguity: false,
      exit_reason: 'take_profit' } as Trade
    render(<GxtTradeEvidence trade={trade} evidence={evidence} />)
    expect(screen.getByText(/at the previous day's high/)).toBeInTheDocument()
    expect(screen.getByText(/reached the previous day's low/)).toBeInTheDocument()
    expect(screen.getByText(/New York AM killzone/)).toBeInTheDocument()
    expect(screen.getByText(/Took the level \(leading\): NQ/)).toBeInTheDocument()
  })

  it('sends the GXT-notes options the panel sets', () => {
    render(<GxtStrategyPanel />)
    fireEvent.change(screen.getByLabelText('Target'), { target: { value: 'previous_day' } })
    fireEvent.click(screen.getByRole('switch', { name: /previous day's key level/ }))
    fireEvent.click(screen.getByRole('switch', { name: /New York AM/ }))
    fireEvent.click(screen.getByRole('switch', { name: /C2 must close in the trade's direction/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Backtest GXT research' }))
    const gxt = mutate.mock.calls[0][0].gxt
    expect(gxt.target_mode).toBe('previous_day')
    expect(gxt.require_key_level).toBe(true)
    expect(gxt.killzones).toEqual(['new_york_am'])
    expect(gxt.require_c2_body).toBe(true)
  })

  it('keeps the daily-break cut by default and sends the hold option when switched on', () => {
    render(<GxtStrategyPanel />)
    const hold = screen.getByRole('switch', { name: /Hold through the session break/ })
    expect(hold).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(screen.getByRole('button', { name: 'Backtest GXT research' }))
    expect(mutate.mock.calls[0][0].gxt.hold_through_session_break).toBeFalsy()
    fireEvent.click(hold)
    fireEvent.click(screen.getByRole('button', { name: 'Backtest GXT research' }))
    expect(mutate.mock.calls[1][0].gxt.hold_through_session_break).toBe(true)
  })

  it('shows what the break switch does as visible text, not only on hover', () => {
    render(<GxtStrategyPanel />)
    expect(screen.getByText(/runs on across that break to its stop, target or time limit/)).toBeVisible()
    expect(screen.getByText(/Weekends and holidays\s+still end the trade/)).toBeInTheDocument()
  })

  it('suggests the break setting on an End of data trade only when the run had it off', () => {
    const trade = { trade_number: 1, direction: 'long', symbol: 'NQ', entry_price: 109,
      stop_price: 97.75, target_price: 130, same_bar_ambiguity: false,
      exit_reason: 'end_of_data' } as Trade
    const { rerender } = render(<GxtTradeEvidence trade={trade} />)
    expect(screen.getByText(/Hold through the session break/)).toBeInTheDocument()
    rerender(<GxtTradeEvidence trade={trade} heldThroughBreak />)
    expect(screen.getByText(/truncated at the end of available contiguous data/)).toBeInTheDocument()
    expect(screen.queryByText(/Hold through the session break/)).not.toBeInTheDocument()
  })
})
