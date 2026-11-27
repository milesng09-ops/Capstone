/**
 * What a screen reader is told about a chart.
 *
 * The candles are drawn on a canvas, and so is the layer of drawings over them;
 * neither carries any text. The 26 Nov bug hunt found no role, no label and no
 * text on either (V4-03), so where the main thing on the screen is, a blind
 * user heard nothing. The pane is named with this sentence instead: what is
 * charted, how much of it, where it ends, and where the trades are listed.
 */

import type { Candle } from '@/types/market'
import { formatDate, formatInteger, formatPercent, formatPrice } from '@/utils/format'

export interface ChartSummaryInput {
  symbol: string
  /** As the legend prints it: `1H`, `5m`. */
  intervalLabel: string
  candles: Candle[]
  precision: number
  /** The move since the previous close, as the legend shows it. */
  change?: { percent: number; since: string } | null
  /** Trades of the run on screen that were taken on this market. */
  tradeCount?: number
}

export function chartSummary({
  symbol,
  intervalLabel,
  candles,
  precision,
  change,
  tradeCount = 0,
}: ChartSummaryInput): string {
  const head = `${symbol} ${intervalLabel} chart.`
  const first = candles[0]
  const last = candles[candles.length - 1]
  if (!first || !last) return `${head} No candles are loaded.`

  const parts = [
    head,
    `${formatInteger(candles.length)} ${candles.length === 1 ? 'candle' : 'candles'} ` +
      `from ${formatDate(first.time)} to ${formatDate(last.time)}.`,
    `Last price ${formatPrice(last.close, precision)}` +
      `${change ? `, ${formatPercent(change.percent)} ${change.since}` : ''}.`,
  ]
  if (tradeCount > 0) {
    parts.push(
      `${formatInteger(tradeCount)} ${tradeCount === 1 ? 'trade' : 'trades'} from the run on ` +
        `screen ${tradeCount === 1 ? 'is' : 'are'} listed in the Trades table.`,
    )
  }
  return parts.join(' ')
}
