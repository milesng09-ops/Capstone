/**
 * What a screen reader is told about a chart.
 *
 * The candles are drawn on a canvas and the drawing layer on another, and
 * neither says anything to assistive technology: the 26 Nov bug hunt found no
 * role, no label and no text on either (V4-03), so a blind user heard
 * nothing at all where the main thing on the screen is. The pane carries this
 * sentence as its name instead -- what is charted, how much of it, the last
 * price, and where the trades are listed.
 */

import { describe, expect, it } from 'vitest'

import { chartSummary } from '@/lib/chartSummary'
import type { Candle } from '@/types/market'

const DAY = 86_400_000
const bar = (index: number, close: number): Candle => ({
  symbol: 'NQ',
  time: Date.UTC(2026, 6, 1, 12) + index * DAY,
  open: close - 1,
  high: close + 2,
  low: close - 2,
  close,
  volume: 10,
})

describe('chartSummary', () => {
  const candles = [bar(0, 17000), bar(1, 17100), bar(2, 17441.25)]

  it('names the market and the bar size, and says it is a chart', () => {
    const text = chartSummary({ symbol: 'NQ', intervalLabel: '1H', candles, precision: 2 })

    expect(text).toMatch(/^NQ 1H chart\./)
  })

  it('says how many candles, over which dates, and the last price', () => {
    const text = chartSummary({ symbol: 'NQ', intervalLabel: '1H', candles, precision: 2 })

    expect(text).toContain('3 candles')
    expect(text).toMatch(/from .*Jul.* to .*Jul/)
    expect(text).toContain('Last price 17,441.25')
  })

  it('gives the move since the previous close, in words, when there is one', () => {
    const text = chartSummary({
      symbol: 'NQ',
      intervalLabel: '1H',
      candles,
      precision: 2,
      change: { percent: -0.87, since: "since the previous session's close" },
    })

    expect(text).toContain("-0.87% since the previous session's close")
  })

  it('points to the Trades table once a run is on screen', () => {
    const text = chartSummary({
      symbol: 'NQ',
      intervalLabel: '1H',
      candles,
      precision: 2,
      tradeCount: 25,
    })

    expect(text).toContain('25 trades')
    expect(text).toContain('Trades table')
  })

  it('does not mention trades when there are none', () => {
    const text = chartSummary({ symbol: 'NQ', intervalLabel: '1H', candles, precision: 2 })

    expect(text).not.toMatch(/Trades table/)
  })

  it('says so, rather than describing nothing, while no candles are loaded', () => {
    const text = chartSummary({ symbol: 'ES', intervalLabel: '5m', candles: [], precision: 2 })

    expect(text).toBe('ES 5m chart. No candles are loaded.')
  })

  it('uses the singular for one candle or one trade', () => {
    const text = chartSummary({
      symbol: 'NQ',
      intervalLabel: '1H',
      candles: [bar(0, 17000)],
      precision: 2,
      tradeCount: 1,
    })

    expect(text).toContain('1 candle ')
    expect(text).toContain('1 trade ')
  })
})
