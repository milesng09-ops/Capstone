/** Backtesting request/response types. Mirrors the backend schemas. */

import type { Interval, SelectionRange } from '@/types/market'

export type Direction = 'long' | 'short'
export type EntryType = 'selection_close' | 'next_open'
export type StopLossType = 'percentage' | 'fixed_price' | 'pattern_extreme' | 'atr_multiple'
export type TakeProfitType = 'percentage' | 'fixed_price' | 'risk_reward' | 'liquidity'
export type ExitReason = 'stop_loss' | 'take_profit' | 'timeout' | 'end_of_data'

export const MAX_PATTERN_MATCHES = 25

export const EXIT_REASON_LABELS: Record<ExitReason, string> = {
  stop_loss: 'Stop loss',
  take_profit: 'Take profit',
  timeout: 'Timeout',
  end_of_data: 'End of data',
}

export interface TradeRules {
  direction: Direction
  entry_type: EntryType
  stop_loss_type: StopLossType
  stop_loss_value: number
  take_profit_type: TakeProfitType
  take_profit_value: number
  maximum_holding_bars: number
  fee_percent: number
  slippage_percent: number
  allow_overlapping_trades: boolean
  atr_period: number
}

export interface SearchSettings {
  lookback_start: number
  lookback_end: number
  pattern_length: number | null
  maximum_matches: number
  minimum_similarity: number
  minimum_separation_bars: number | null
  search_symbols: string[] | null
}

/**
 * Conditions a match must meet at its entry bar to be traded at all.
 *
 * All off by default, so a run that asks for nothing behaves exactly as it
 * did before the detectors could decide anything.
 */
export interface DetectorFilters {
  /** The entry price sat inside a fair value gap that was unfilled then. */
  require_fair_value_gap: boolean
  /**
   * Narrow that condition to the deeper half of the zone -- consequent
   * encroachment. "You either hit the gap, get a setup, and then move up. Or
   * you hit the middle line of the gap, then set up, then move up": two
   * entries off one zone, and this asks for the second.
   */
  gap_past_midpoint: boolean
  require_smt_divergence: boolean
  require_swing_point: boolean
  /**
   * A shelf of equal highs or lows had been swept. The stop hunt: price
   * clears the level, takes the orders resting past it, and turns back.
   * Measured from the sweep, not from when the shelf formed.
   */
  require_liquidity_sweep: boolean
  /** How recently a swing, divergence or sweep must have happened to count. */
  within_bars: number
  align_with_direction: boolean
  swing_strength: number
  /** How far apart two pivots may sit and still read as one level, in %. */
  liquidity_tolerance_percent: number
  /** Pivots needed before a level counts as a shelf. */
  liquidity_min_touches: number

  /**
   * Only take entries the higher timeframe is behind: longs while it is
   * bullish, shorts while it is bearish. A timeframe that has not broken
   * structure either way is behind nothing, and takes no trades.
   *
   * Needs `higher_timeframe` on the request to say which timeframe.
   */
  require_higher_timeframe_bias: boolean
  /**
   * The bar at the level has to look like a rejection: closed back through
   * its own open, with a wick and a move worth the name.
   */
  require_reaction: boolean
  /** Rejection wick as a share of the bar's whole range, 0..1. */
  min_wick_ratio: number
  /** How far price came back off the extreme, as a percentage of price. */
  min_reaction_percent: number
  /**
   * Which of the two entries off a level to take. `immediate` turns straight
   * off it; `fib_retrace` waits for price to come back into the retracement
   * of the last swing leg. `any` is the behaviour before there was a choice.
   */
  entry_model: EntryModel
  /** The retracement band, as fractions of the leg. 0.62-0.79 is the OTE. */
  fib_low: number
  fib_high: number
  /**
   * Named killzones an entry must fall inside. Empty means no filter at all
   * — not "every session", which behaves the same today but would start
   * excluding trades the moment a session is added.
   */
  sessions: SessionKey[]
}

/** Which entry off a level a run is asking for. */
export type EntryModel = 'any' | 'immediate' | 'fib_retrace'

/** The named killzones, in New York time, as the backend defines them. */
export type SessionKey = 'asia' | 'london' | 'new_york_am' | 'new_york_pm'

export const SESSION_LABELS: Record<SessionKey, string> = {
  asia: 'Asia',
  london: 'London',
  new_york_am: 'New York AM',
  new_york_pm: 'New York PM',
}

/** The window each one covers, for the label under the switch. */
export const SESSION_HOURS: Record<SessionKey, string> = {
  asia: '20:00–00:00 NY',
  london: '02:00–05:00 NY',
  new_york_am: '07:00–10:00 NY',
  new_york_pm: '13:30–16:00 NY',
}

export const SESSION_KEYS: SessionKey[] = [
  'asia',
  'london',
  'new_york_am',
  'new_york_pm',
]

export const DEFAULT_DETECTOR_FILTERS: DetectorFilters = {
  require_fair_value_gap: false,
  gap_past_midpoint: false,
  require_smt_divergence: false,
  require_swing_point: false,
  require_liquidity_sweep: false,
  within_bars: 10,
  align_with_direction: true,
  swing_strength: 2,
  liquidity_tolerance_percent: 0.03,
  liquidity_min_touches: 2,
  require_higher_timeframe_bias: false,
  require_reaction: false,
  min_wick_ratio: 0.5,
  min_reaction_percent: 0,
  entry_model: 'any',
  fib_low: 0.62,
  fib_high: 0.79,
  sessions: [],
}

/**
 * Phase two: fit the similarity weights rather than take them as given.
 *
 * Off by default. When on, the lookback is split in two — the weights are
 * fitted on the earlier part and the backtest runs on the later part, so the
 * result is never read off the data the model was chosen on.
 */
export interface LearningSettings {
  enabled: boolean
  /** Share of the lookback used to fit; the rest is the out-of-sample half. */
  train_fraction: number
  /**
   * How many windows across the training half are used as queries. Fitting to
   * one asks "which weights made *this* window's neighbours pay", which seven
   * parameters can answer by memorising the neighbourhood. Fitting across many
   * asks whether similarity is predictive at all. 1 fits the selection alone.
   */
  query_samples: number
  /**
   * Fit three grouped weights — path, candle, context — instead of seven
   * block weights. Fewer parameters against a noisy objective, and a space
   * small enough to enumerate rather than walk.
   */
  grouped: boolean
  /**
   * What the fit maximises. `expectancy` is mean net return — what the tool
   * reports, but it rewards magnitude. `win_rate` counts only whether each
   * trade finished up.
   */
  objective: 'expectancy' | 'win_rate'
}

export const DEFAULT_LEARNING_SETTINGS: LearningSettings = {
  enabled: false,
  train_fraction: 0.5,
  query_samples: 60,
  grouped: false,
  objective: 'expectancy',
}

/** A fitted weight set and what it is worth. The whole model: seven numbers. */
export interface LearnedWeightsSummary {
  weights: Record<string, number>
  train_score: number
  default_score: number
  /** Beat the defaults on its own training data. Weak evidence alone. */
  improved: boolean
  labelled_windows: number
  /** Windows used as queries. 1 means the fit saw only the selection. */
  query_windows: number
  top_k: number
  passes: number
  objective: string
  dropped_blocks: string[]
  /** Present for the coarse model: the three numbers actually searched over. */
  group_weights: Record<string, number> | null
  /** True when the whole space was enumerated, not walked. */
  exhaustive: boolean
  holdout_score: number | null
  holdout_default_score: number | null
  holdout_windows: number
  /** Mean per-query margin over the hand-set weights, and its uncertainty. */
  holdout_margin: number | null
  holdout_margin_stderr: number | null
  /**
   * The verdict that matters, judged against the margin's own noise.
   * `null` means nothing was measured — not the same as no difference.
   */
  holdout_verdict: 'better' | 'indistinguishable' | 'worse' | null
  /** True only for a `better` verdict, never for a margin inside the noise. */
  generalised: boolean | null
  train_start: number
  train_end: number
}

export type StrategyKind = 'pattern' | 'gxt_research'

export interface GxtSettings {
  require_rulebook_etf?: boolean
  sequence_model?: 'legacy_gap' | 'c2_continuation'
  /** Reversal entry: close through the last opposite candle's open (CISD), or the older gap rule. */
  entry_trigger?: 'cisd' | 'gap' | '4h_open'
  /** Two-stage SMT, stage two: an entry-timeframe swing SMT before the CISD (default on). */
  require_entry_smt?: boolean
  entry_smt_strength?: number
  entry_interval?: '1m' | '2m' | '3m' | '5m' | '15m' | '30m' | '1h' | null
  /** Scan stored Massive candles only: instant, but limited to what was loaded. */
  use_cached_data_only?: boolean
  direction: 'both' | 'long' | 'short'
  require_cross_asset: boolean
  confirmation_bars: number
  minimum_body_fraction: number
  stop_buffer_ticks: number
  minimum_reward_risk: number
  ny_morning_only: boolean
  /** Miles's notes (12 Dec 2026); all off by default. */
  target_mode?: 'setup' | 'previous_day'
  require_key_level?: boolean
  key_level_tolerance_percent?: number
  /** Continuation only: C2 must close in the trade's direction too. */
  require_c2_body?: boolean
  killzones?: GxtKillzone[]
  /** Off by default (Miles's conservative rule): trades open at the daily break are closed there as 'End of data'. */
  hold_through_session_break?: boolean
}

export type GxtKillzone = 'asia' | 'london' | 'new_york_am' | 'new_york_pm'

export const DEFAULT_GXT_SETTINGS: GxtSettings = {
  require_rulebook_etf: true, entry_interval: '5m',
  direction: 'both', require_cross_asset: true, confirmation_bars: 12,
  minimum_body_fraction: 0.5, stop_buffer_ticks: 1, minimum_reward_risk: 1.5,
  ny_morning_only: false,
}

export interface GxtSmtWitness {
  stage: 'profile' | 'entry'
  interval: string
  reference_symbol: string
  start_time: number
  end_time: number
  primary_start_price: number
  primary_end_price: number
  reference_start_price: number
  reference_end_price: number
}

export interface GxtEvidence {
  swept_candle_time?: number | null
  cisd_close_price?: number | null
  smt_witnesses?: GxtSmtWitness[] | null
  sequence_model?: string
  source_links?: string[]
  direction: 'long' | 'short'
  profile: string
  context_start: number
  context_end: number
  confirmed_at: number
  signal_bar_time: number
  swept_level: number
  stop_price: number
  target_price: number
  gap_bottom: number | null
  gap_top: number | null
  /** The CISD line the entry candle closed through, and that candle's open time. */
  cisd_level?: number | null
  cisd_candle_time?: number | null
  entry_smt_symbols?: string[]
  entry_smt_start_time?: number | null
  entry_smt_end_time?: number | null
  reference_symbols: string[]
  opposed_close_symbols: string[]
  /** Recorded on runs from 12 Dec 2026; absent before. */
  psp_symbols?: string[]
  leading_symbols?: string[]
  lagging_symbols?: string[]
  target_source?: 'setup' | 'previous_day'
  key_level?: number | null
  killzone?: string | null
  entry_session_ny: string
  steps: string[]
}

export interface GxtRunDetails {
  cached_only?: boolean
  version: string
  status: string
  trained: boolean
  evidence: Record<string, GxtEvidence>
  diagnostics: Record<string, number>
  skipped: Record<string, string>
}

export interface BacktestRequest {
  strategy?: StrategyKind
  gxt?: GxtSettings
  symbols: string[]
  primary_symbol: string
  interval: Interval
  /**
   * The timeframe the bias is read from, when one is asked for. Aggregated
   * from `interval` on the backend rather than fetched, so it costs no
   * provider calls and is arithmetically the same data as the entry bars.
   * Must be strictly coarser than `interval`, which the backend enforces.
   */
  higher_timeframe: Interval | null
  selection: { start_time: number; end_time: number }
  trade: TradeRules
  search: SearchSettings
  detectors: DetectorFilters
  learning: LearningSettings
}

export interface PatternMatch {
  id: string
  symbol: string
  interval: Interval
  start_time: number
  end_time: number
  similarity_score: number
  euclidean_distance: number
  entry_price: number
  rank: number
  normalized_series: number[] | null
  outcome: string | null
  net_return: number | null
}

export interface Trade {
  id: string
  trade_number: number
  pattern_match_id: string
  symbol: string
  direction: Direction
  entry_time: number
  exit_time: number
  entry_price: number
  exit_price: number
  stop_price: number
  target_price: number
  gross_return: number
  fees: number
  net_return: number
  exit_reason: ExitReason
  holding_bars: number
  similarity_score: number
  same_bar_ambiguity: boolean
}

export interface EquityPoint {
  trade_number: number
  time: number
  equity: number
  drawdown: number
}

/**
 * The same trade rules run at windows chosen at random from the pool the
 * similarity search ranked. The reference point the win rate is read against:
 * same candles, same costs, same stop and target, chance instead of
 * resemblance.
 */
export interface BaselineSummary {
  samples: number
  trades_executed: number
  win_rate: number
  average_return: number
  expectancy: number
  /** Derived from the query, so a rerun reproduces this exact draw. */
  seed: number
}

export interface BacktestSummary {
  gxt?: GxtRunDetails | null
  total_matches: number
  trades_executed: number
  skipped_matches: number
  wins: number
  losses: number
  breakeven: number
  timeouts: number
  win_rate: number
  gross_return: number
  net_return: number
  average_return: number
  median_return: number
  average_winner: number
  average_loser: number
  risk_reward_achieved: number
  /** `null` when no trade lost: the ratio is undefined, not large. */
  profit_factor: number | null
  expectancy: number
  maximum_drawdown: number
  longest_winning_streak: number
  longest_losing_streak: number
  average_holding_bars: number
  /** 95% Wilson interval around `win_rate`, in percent. */
  win_rate_low: number
  win_rate_high: number
  /** `null` when there was not enough history to draw a baseline. */
  baseline: BaselineSummary | null
  /**
   * P(a win rate at least this high | no edge over the baseline). Does not
   * account for the setup being chosen by eye, nor for repeated attempts on
   * the same selection.
   */
  baseline_p_value: number | null
  /**
   * Distinct configurations run against a window overlapping this one, this
   * run included. 1 means this is the first thing tried here.
   */
  /** Present only when weights were fitted for this run. */
  learned_weights: LearnedWeightsSummary | null
  configurations_tried: number
  /** Chance that *any* of those configurations looks this good by chance. */
  family_wise_p_value: number | null
  /** Matches found, then dropped for not meeting the detector conditions. */
  condition_filtered_matches: number
  /** One line per condition that was required. */
  conditions_applied: string[]
  sample_size_warning: string | null
  same_bar_ambiguity_count: number
  equity_curve: EquityPoint[]
  assumptions: string[]
  data_quality: string[]
}

export interface BacktestResult {
  id: string
  created_at: number
  status: string
  primary_symbol: string
  symbols: string[]
  interval: Interval
  selection: { start_time: number; end_time: number }
  provider: string
  configuration: BacktestRequest
  summary: BacktestSummary | null
  matches: PatternMatch[]
  trades: Trade[]
  error_message: string | null
}

export interface BacktestListItem {
  id: string
  created_at: number
  primary_symbol: string
  interval: Interval
  status: string
  /** The setup this run tested. Runs against the same window are comparable. */
  selection_start: number
  selection_end: number
  /** A few words on what made this run different from its neighbours. */
  label: string
  trades_executed: number | null
  win_rate: number | null
  net_return: number | null
}

export const DEFAULT_TRADE_RULES: TradeRules = {
  direction: 'long',
  entry_type: 'selection_close',
  stop_loss_type: 'percentage',
  stop_loss_value: 1,
  take_profit_type: 'risk_reward',
  take_profit_value: 2,
  maximum_holding_bars: 24,
  fee_percent: 0.02,
  slippage_percent: 0.01,
  allow_overlapping_trades: true,
  atr_period: 14,
}

/**
 * How much money stands behind a trade, and how much of it one trade may lose.
 *
 * Kept apart from `TradeRules` on purpose: the rules describe the *trade* and
 * are sent to the engine, which sizes nothing and answers in percentages.
 * These two numbers never leave the browser -- they only translate what the
 * engine already said into money.
 */
export interface SizingConfig {
  /** Account equity the risk percentage is taken from. */
  accountEquity: number
  /** Share of the account a single stop-out is allowed to cost. */
  riskPercent: number
}

export const DEFAULT_SIZING: SizingConfig = {
  accountEquity: 100_000,
  riskPercent: 1,
}

/** Risk sizes offered as one click, the range a risk-of-ruin table lives in. */
export const RISK_PRESETS = [0.25, 0.5, 1, 2] as const

export interface SearchConfig {
  lookbackDays: number
  maximumMatches: number
  minimumSimilarity: number
  patternLength: number | null
  searchSymbols: string[]
}

export const DEFAULT_SEARCH_CONFIG: SearchConfig = {
  lookbackDays: 180,
  maximumMatches: 25,
  /**
   * Similarity is a cosine over a multi-block, standardised feature vector,
   * not a raw price correlation, so real matches score lower than the number
   * suggests. Measured against six months of hourly index futures, 0.75
   * returns nothing at all while 0.6 fills the match list; a default that
   * always yields an empty result is worse than one that yields a few weak
   * matches the user can tighten.
   */
  minimumSimilarity: 0.6,
  patternLength: null,
  searchSymbols: ['ES', 'NQ', 'YM'],
}

/** Everything needed to turn a selection plus form state into a request. */
export interface BacktestFormState {
  selection: SelectionRange | null
  rules: TradeRules
  search: SearchConfig
  detectors: DetectorFilters
  learning: LearningSettings
}

/**
 * A backtest running on the server in the background. Progress fields are the
 * latest report from the data layer: which market is loading, how many of its
 * slices are done, and whether a provider's quota is being waited out.
 */
export interface BacktestJob {
  id: string
  status: 'running' | 'succeeded' | 'failed'
  strategy: string
  stage: string
  detail: string | null
  done: number | null
  total: number | null
  /** Epoch seconds, as the server keeps them. */
  started_at: number
  updated_at: number
  finished_at: number | null
  waiting_until: number | null
  backtest_id: string | null
  error: string | null
  error_status: number | null
}
