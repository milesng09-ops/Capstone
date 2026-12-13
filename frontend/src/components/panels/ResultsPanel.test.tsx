/**
 * A win rate quoted alone is the one number in this app that can be read as
 * a promise. These cover the three things that stop it: the span the sample
 * actually supports, what an arbitrary entry paid under the same rules, and
 * how often chance alone matches the result.
 *
 * The legacy case matters as much as the live one. Runs saved before any of
 * this existed have no interval stored, and inventing a confident-looking
 * "0-0% at 95%" for them would be worse than showing nothing.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ResultsPanel } from '@/components/panels/ResultsPanel'
import { api } from '@/services/api'
import { useWorkspace } from '@/store/workspace'
import type { BacktestListItem, BacktestResult, BacktestSummary } from '@/types/backtest'

const useBacktestResult = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/useBacktest', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useBacktest')>()),
  useBacktestResult,
}))

const SUMMARY: BacktestSummary = {
  total_matches: 25,
  trades_executed: 13,
  skipped_matches: 0,
  wins: 6,
  losses: 7,
  breakeven: 0,
  timeouts: 0,
  win_rate: 46.1538,
  gross_return: 0.9,
  net_return: 0.68,
  average_return: 0.05,
  median_return: 0.0,
  average_winner: 0.9,
  average_loser: -0.64,
  risk_reward_achieved: 1.4,
  profit_factor: 1.2,
  expectancy: 0.05,
  maximum_drawdown: 2.35,
  longest_winning_streak: 2,
  longest_losing_streak: 3,
  average_holding_bars: 9.2,
  win_rate_low: 23.21,
  win_rate_high: 70.86,
  baseline: {
    samples: 500,
    trades_executed: 500,
    win_rate: 37.6,
    average_return: -0.09,
    expectancy: -0.09,
    seed: 10532413940444770088,
  },
  baseline_p_value: 0.355816,
  learned_weights: null,
  configurations_tried: 1,
  family_wise_p_value: 0.355816,
  condition_filtered_matches: 0,
  conditions_applied: [],
  sample_size_warning: null,
  same_bar_ambiguity_count: 0,
  equity_curve: [],
  assumptions: [],
  data_quality: [],
}

function result(summary: BacktestSummary): BacktestResult {
  return {
    id: 'bt-1',
    created_at: 1_789_000_000_000,
    status: 'complete',
    primary_symbol: 'ES',
    symbols: ['ES'],
    interval: '1h',
    selection: { start_time: 1, end_time: 2 },
    provider: 'massive',
    error_message: null,
    configuration: {} as BacktestResult['configuration'],
    summary,
    matches: [],
    trades: [],
  }
}

function show(summary: BacktestSummary) {
  useBacktestResult.mockReturnValue({
    data: result(summary),
    isLoading: false,
    isError: false,
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  return render(<ResultsPanel />, { wrapper: Wrapper })
}

beforeEach(() => {
  useBacktestResult.mockReset()
  useWorkspace.getState().setActiveBacktestId('bt-1')
  // The panel carries the saved-run picker below 1024px, which asks the server
  // for the list; none of these cases is about it, so it is kept off the network.
  vi.spyOn(api, 'listBacktests').mockResolvedValue([])
})

it('does not present an empty run as a zero percent win rate', () => {
  show({ ...SUMMARY, trades_executed: 0, wins: 0, losses: 0, win_rate: 0 })
  expect(screen.getByText('Win rate').parentElement).toHaveTextContent('N/A')
  expect(screen.getByText(/No trades executed — win rate is undefined/)).toBeInTheDocument()
  expect(screen.queryByText(/at 95%/)).not.toBeInTheDocument()
})

it('shows GXT rejection counts and entry failures without opening Notes', () => {
  show({ ...SUMMARY, trades_executed: 0, gxt: {
    version: 'gxt-research-v1', status: 'experimental_unverified', trained: false,
    evidence: {}, diagnostics: { complete_4h_profiles: 20, cross_asset_rejected: 4 },
    skipped: { signal: 'The next-open reward/risk is below the configured minimum.' },
  } })
  expect(screen.getByText('Why this GXT run has no trades')).toBeInTheDocument()
  expect(screen.getByText('cross asset rejected: 4')).toBeInTheDocument()
  expect(screen.getByText(/next-open reward\/risk/)).toBeInTheDocument()
})

it('clearly identifies a GXT run using quota-limited cached CME data', () => {
  show({ ...SUMMARY, gxt: {
    version: 'gxt-c2-continuation-v2', status: 'experimental_unverified', trained: false,
    evidence: {}, diagnostics: {}, skipped: {}, cached_only: true,
  } })
  expect(screen.getByText('Cached CME data only')).toBeInTheDocument()
})

it('shows an undefined achieved ratio when no trade lost', () => {
  show({ ...SUMMARY, losses: 0, average_loser: 0, risk_reward_achieved: 0 })
  expect(screen.getByText('Achieved R:R').parentElement).toHaveTextContent('--')
  expect(screen.getByText('Achieved R:R').parentElement).not.toHaveTextContent('0.00x')
})

describe('the win rate is never quoted alone', () => {
  it('shows the span the sample supports beside the rate', () => {
    show(SUMMARY)
    expect(screen.getByText('46.2%')).toBeInTheDocument()
    // 13 trades cannot pin a rate to a point, and the panel says so.
    expect(screen.getByText(/23.+71% at 95%/)).toBeInTheDocument()
  })

  it('names what an arbitrary entry paid under the same rules', () => {
    show(SUMMARY)
    expect(screen.getByText(/Random entry 37\.6%/)).toBeInTheDocument()
  })

  it('puts the p-value in odds rather than a decimal', () => {
    // "0.36" reads as a small number to anyone skimming. "1 in 3" does not.
    show(SUMMARY)
    expect(screen.getByText(/chance alone: 1 in 3/)).toBeInTheDocument()
  })

  it('reports long odds without claiming a precision it does not have', () => {
    show({ ...SUMMARY, baseline_p_value: 0.0002 })
    expect(screen.getByText(/under 1 in 1,000/)).toBeInTheDocument()
  })
})

describe('runs saved before any of this existed', () => {
  const legacy: BacktestSummary = {
    ...SUMMARY,
    win_rate_low: 0,
    win_rate_high: 0,
    baseline: null,
    baseline_p_value: null,
  }

  it('shows the rate but claims no interval for it', () => {
    show(legacy)
    expect(screen.getByText('46.2%')).toBeInTheDocument()
    expect(screen.queryByText(/at 95%/)).not.toBeInTheDocument()
  })

  it('offers no baseline it never measured', () => {
    show(legacy)
    expect(screen.queryByText(/Random entry/)).not.toBeInTheDocument()
    expect(screen.queryByText(/chance alone/)).not.toBeInTheDocument()
  })
})

describe('once the same window has been asked more than once', () => {
  it('quotes the family-wise odds, not the single-test ones', () => {
    // The flattering version of this panel shows 1 in 33 here. Ten draws at
    // that threshold clear it a quarter of the time on their own.
    show({
      ...SUMMARY,
      baseline_p_value: 0.03,
      configurations_tried: 10,
      family_wise_p_value: 0.2626,
    })
    expect(screen.getByText(/1 in 4/)).toBeInTheDocument()
    expect(screen.queryByText(/1 in 33/)).not.toBeInTheDocument()
  })

  it('says how many configurations the odds cover', () => {
    show({
      ...SUMMARY,
      baseline_p_value: 0.03,
      configurations_tried: 10,
      family_wise_p_value: 0.2626,
    })
    expect(screen.getByText(/across 10 configurations tried here/)).toBeInTheDocument()
  })

  it('leaves a first run reading as a single test', () => {
    show({ ...SUMMARY, baseline_p_value: 0.03, configurations_tried: 1, family_wise_p_value: 0.03 })
    expect(screen.getByText(/1 in 33/)).toBeInTheDocument()
    expect(screen.queryByText(/configurations tried/)).not.toBeInTheDocument()
  })
})

describe('when the similarity weights were fitted', () => {
  const fit = {
    weights: { normalised_close: 1, returns: 0, body: 0.6 },
    train_score: 0.1413,
    default_score: -0.0056,
    improved: true,
    labelled_windows: 1462,
    query_windows: 60,
    top_k: 25,
    passes: 2,
    objective: 'expectancy',
    dropped_blocks: ['returns'],
    group_weights: null,
    exhaustive: false,
    holdout_score: -0.1044,
    holdout_default_score: -0.0702,
    holdout_windows: 1434,
    holdout_margin: -0.0342,
    holdout_margin_stderr: 0.0071,
    holdout_verdict: 'worse' as const,
    generalised: false,
    train_start: 1,
    train_end: 2,
  }

  it('leads with the holdout verdict, not the training one', () => {
    // `improved` is true here. Leading with it would sell a fit that hurt.
    show({ ...SUMMARY, learned_weights: fit })
    expect(screen.getByText(/did worse than the hand-set ones/)).toBeInTheDocument()
  })

  it('shows both halves so the gap is visible', () => {
    show({ ...SUMMARY, learned_weights: fit })
    const banner = screen.getByText(/did worse than the hand-set ones/)
    expect(banner.textContent).toMatch(/0\.141/)
    expect(banner.textContent).toMatch(/0\.403|-0\.006/)
  })

  it('prints the whole model', () => {
    // Seven numbers is small enough to read, and a model you can read is one
    // you can argue with.
    show({ ...SUMMARY, learned_weights: fit })
    expect(screen.getByText(/normalised close/)).toBeInTheDocument()
  })

  it('says so when the fit did hold up', () => {
    show({
      ...SUMMARY,
      learned_weights: {
        ...fit,
        holdout_score: -0.02,
        holdout_margin: 0.05,
        holdout_margin_stderr: 0.008,
        holdout_verdict: 'better' as const,
        generalised: true,
      },
    })
    expect(screen.getByText(/beat the hand-set ones/)).toBeInTheDocument()
    // And says on what grounds, not merely that it was ahead.
    expect(screen.getByText(/more than the measurement's own noise/)).toBeInTheDocument()
  })

  it('claims no verdict when there was no holdout to judge on', () => {
    show({
      ...SUMMARY,
      learned_weights: { ...fit, holdout_verdict: null, generalised: null },
    })
    expect(screen.getByText(/too small to judge/)).toBeInTheDocument()
  })

  it('calls a margin inside the noise level, not a win', () => {
    /*
     * The case the banner was rebuilt for: ahead on the raw numbers by 0.004
     * on a base of 0.40, which used to render green as "beat the hand-set
     * ones". Being ahead is not the same as being better.
     */
    show({
      ...SUMMARY,
      learned_weights: {
        ...fit,
        holdout_score: 0.407,
        holdout_default_score: 0.403,
        holdout_margin: 0.004,
        holdout_margin_stderr: 0.011,
        holdout_verdict: 'indistinguishable' as const,
        generalised: false,
      },
    })
    expect(screen.getByText(/came out level with the hand-set ones/)).toBeInTheDocument()
    expect(screen.getByText(/smaller than its own error bar/)).toBeInTheDocument()
    expect(screen.queryByText(/beat the hand-set ones/)).not.toBeInTheDocument()
  })

  it('reports the margin with the uncertainty it carries', () => {
    show({ ...SUMMARY, learned_weights: fit })
    expect(screen.getByText(/give or take/)).toBeInTheDocument()
  })
})

describe('a run with no trades, 26 Nov bug hunt (V4-07)', () => {
  const EMPTY = {
    ...SUMMARY,
    trades_executed: 0,
    wins: 0,
    losses: 0,
    win_rate: 0,
    gross_return: 0,
    net_return: 0,
    expectancy: 0,
    maximum_drawdown: 0,
    profit_factor: null,
  } as unknown as BacktestSummary

  it('shows a dash, not 0.00%, for every figure it has no basis for', () => {
    show(EMPTY)
    for (const label of ['Net return', 'Expectancy', 'Max drawdown']) {
      const tile = screen.getByText(label).parentElement as HTMLElement
      expect(tile, label).toHaveTextContent('--')
      expect(tile, label).not.toHaveTextContent('0.00%')
    }
  })

  it('does not paint an empty run drawdown red, but still paints a real one', () => {
    show(EMPTY)
    const empty = screen.getByText('Max drawdown').nextElementSibling as HTMLElement
    expect(empty.className).not.toContain('text-bear')
    cleanup()

    show(SUMMARY)
    const real = screen.getByText('Max drawdown').nextElementSibling as HTMLElement
    expect(real.className).toContain('text-bear')
  })

  it('puts a dash on the Notes figures too, where nothing was traded', () => {
    show(EMPTY)
    fireEvent.click(screen.getByRole('button', { name: 'Notes' }))

    for (const label of ['Average winner', 'Average loser', 'Median return', 'Gross return']) {
      const tile = screen.getByText(label).parentElement as HTMLElement
      expect(tile, label).toHaveTextContent('--')
      expect(tile, label).not.toHaveTextContent('0.00%')
    }
    expect(screen.getByText('Best streak').parentElement).toHaveTextContent('--')
  })

  it('still prints the Notes figures of a run that did trade', () => {
    show(SUMMARY)
    fireEvent.click(screen.getByRole('button', { name: 'Notes' }))

    expect(screen.getByText('Average winner').parentElement).toHaveTextContent('+0.90%')
    expect(screen.getByText('Best streak').parentElement).toHaveTextContent('2 wins')
  })

  it('does not paint a drawdown of exactly zero red even when trades were taken', () => {
    show({ ...SUMMARY, maximum_drawdown: 0 })
    const value = screen.getByText('Max drawdown').nextElementSibling as HTMLElement
    expect(value.className).not.toContain('text-bear')
  })
})

describe('the saved runs, from the results panel (BUG-013)', () => {
  const RUN: BacktestListItem = {
    id: 'run-1',
    created_at: 1_789_000_000_000,
    primary_symbol: 'NQ',
    interval: '1h',
    status: 'complete',
    selection_start: 1_788_000_000_000,
    selection_end: 1_788_010_000_000,
    label: 'default rules',
    trades_executed: 12,
    win_rate: 41.6,
    net_return: 1.2,
  }

  beforeEach(() => {
    vi.spyOn(api, 'listBacktests').mockResolvedValue([RUN])
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('offers them from the empty state, where the top bar hides them below 1024px', async () => {
    useWorkspace.getState().setActiveBacktestId(null)
    show(SUMMARY)

    // The top bar's own picker is `hidden lg:flex`; this one is the way in
    // for every width that one is hidden at, so it must hand over exactly there.
    const picker = await screen.findByRole('combobox', { name: /run/i })
    expect(picker.closest('label')?.className).toMatch(/(^|\s)lg:hidden(\s|$)/)

    fireEvent.change(picker, { target: { value: 'run-1' } })
    expect(useWorkspace.getState().activeBacktestId).toBe('run-1')
  })

  it('offers them from the header of a run on screen, so another can be opened', async () => {
    vi.spyOn(api, 'listBacktests').mockResolvedValue([{ ...RUN, id: 'bt-1' }, { ...RUN, id: 'run-2' }])
    show(SUMMARY)

    const picker = await screen.findByRole('combobox', { name: /run/i })
    expect(picker.closest('label')?.className).toMatch(/(^|\s)lg:hidden(\s|$)/)
    await screen.findAllByRole('option', { name: /default rules/ })
    expect(picker).toHaveValue('bt-1')

    fireEvent.change(picker, { target: { value: 'run-2' } })
    expect(useWorkspace.getState().activeBacktestId).toBe('run-2')
  })

  it('offers nothing when nothing is saved', async () => {
    vi.spyOn(api, 'listBacktests').mockResolvedValue([])
    useWorkspace.getState().setActiveBacktestId(null)
    show(SUMMARY)

    expect(await screen.findByText('No results yet')).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: /run/i })).toBeNull()
  })
})

it('loads the equity chart on demand when the Equity tab opens', { timeout: 20000 }, async () => {
  show(SUMMARY)
  fireEvent.click(screen.getByRole('button', { name: 'Equity' }))
  expect(await screen.findByText(/no equity curve to draw/, {}, { timeout: 15000 })).toBeInTheDocument()
  expect(screen.queryByRole('status')).toBeNull()
})
