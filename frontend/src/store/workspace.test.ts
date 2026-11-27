/**
 * Undo behaviour for drawings.
 *
 * The store is exercised directly rather than through a component: undo is
 * about the sequence of edits, and a render adds nothing to that.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { renderHook } from '@testing-library/react'

import {
  canReadBias,
  longestRange,
  mergeWorkspace,
  migrateWorkspace,
  useSymbolInterval,
  useWorkspace,
} from '@/store/workspace'
import { DEFAULT_DRAWING_WIDTH, type Drawing, type TextDrawing } from '@/types/drawing'
import {
  DEFAULT_CHART_SETTINGS,
  DEFAULT_CHART_SYNC,
  DEFAULT_FAVOURITE_INTERVALS,
  INTERVALS,
  MAX_RANGE_DAYS,
} from '@/types/market'
import {
  DEFAULT_LEARNING_SETTINGS,
  DEFAULT_SEARCH_CONFIG,
  DEFAULT_SIZING,
  DEFAULT_TRADE_RULES,
} from '@/types/backtest'
import { setSyncModes, syncModes } from '@/lib/chartSync'
import type { ChartSync, SymbolKey } from '@/types/market'

/**
 * What `useSymbolInterval` answers for one pane, right now.
 *
 * The hook itself is rendered rather than its rule being restated here: a
 * local copy of the logic would pass whether or not the component under the
 * chart agrees with it, which is the only thing worth knowing.
 */
function intervalFor(symbol: SymbolKey) {
  const { result, unmount } = renderHook(() => useSymbolInterval(symbol))
  const value = result.current
  unmount()
  return value
}
import { DEFAULT_ICT_SETTINGS, type IctSettings } from '@/types/ict'
import { DEFAULT_DETECTOR_FILTERS, type DetectorFilters } from '@/types/backtest'

function level(id: string, price = 100, symbol = 'NQ'): Drawing {
  return { id, kind: 'horizontal', symbol, color: '#818cf8',
  width: 2, createdAt: 0, price }
}

const ids = () => useWorkspace.getState().drawings.map((drawing) => drawing.id)

describe('drawing history', () => {
  beforeEach(() => {
    useWorkspace.setState({
      drawings: [],
      past: [],
      future: [],
      selectedDrawingId: null,
    })
  })

  it('starts with nothing to undo', () => {
    expect(useWorkspace.getState().past).toEqual([])
    // Undoing an empty history is a no-op rather than an error.
    useWorkspace.getState().undoDrawings()
    expect(ids()).toEqual([])
  })

  it('undoes and redoes an added drawing', () => {
    const store = useWorkspace.getState()
    store.addDrawing(level('a'))
    expect(ids()).toEqual(['a'])

    useWorkspace.getState().undoDrawings()
    expect(ids()).toEqual([])

    useWorkspace.getState().redoDrawings()
    expect(ids()).toEqual(['a'])
  })

  it('walks back through several edits in order', () => {
    const store = useWorkspace.getState()
    store.addDrawing(level('a'))
    useWorkspace.getState().addDrawing(level('b'))
    useWorkspace.getState().addDrawing(level('c'))

    useWorkspace.getState().undoDrawings()
    expect(ids()).toEqual(['a', 'b'])
    useWorkspace.getState().undoDrawings()
    expect(ids()).toEqual(['a'])
  })

  it('covers a move, and counts it as one step', () => {
    useWorkspace.getState().addDrawing(level('a', 100))
    useWorkspace.getState().updateDrawing('a', { price: 250 } as Partial<Drawing>)

    const moved = useWorkspace.getState().drawings[0]
    expect(moved.kind === 'horizontal' && moved.price).toBe(250)

    useWorkspace.getState().undoDrawings()
    const restored = useWorkspace.getState().drawings[0]
    expect(restored.kind === 'horizontal' && restored.price).toBe(100)
  })

  it('covers a delete and a clear', () => {
    useWorkspace.getState().addDrawing(level('a'))
    useWorkspace.getState().addDrawing(level('b'))

    useWorkspace.getState().removeDrawing('a')
    expect(ids()).toEqual(['b'])
    useWorkspace.getState().undoDrawings()
    expect(ids()).toEqual(['a', 'b'])

    useWorkspace.getState().clearDrawings()
    expect(ids()).toEqual([])
    useWorkspace.getState().undoDrawings()
    expect(ids()).toEqual(['a', 'b'])
  })

  it('drops the redo branch once a new edit is made', () => {
    useWorkspace.getState().addDrawing(level('a'))
    useWorkspace.getState().undoDrawings()
    expect(useWorkspace.getState().future).toHaveLength(1)

    useWorkspace.getState().addDrawing(level('b'))
    expect(useWorkspace.getState().future).toEqual([])

    // Redo must not resurrect 'a' from the abandoned branch.
    useWorkspace.getState().redoDrawings()
    expect(ids()).toEqual(['b'])
  })

  it('clears a selection that undo has removed from under it', () => {
    useWorkspace.getState().addDrawing(level('a'))
    expect(useWorkspace.getState().selectedDrawingId).toBe('a')

    useWorkspace.getState().undoDrawings()
    expect(useWorkspace.getState().selectedDrawingId).toBeNull()
  })

  it('keeps a selection that survives the step', () => {
    useWorkspace.getState().addDrawing(level('a'))
    useWorkspace.getState().addDrawing(level('b'))
    useWorkspace.getState().selectDrawing('a')

    // Undoing 'b' leaves 'a' on the chart, so it stays selected.
    useWorkspace.getState().undoDrawings()
    expect(ids()).toEqual(['a'])
    expect(useWorkspace.getState().selectedDrawingId).toBe('a')
  })

  it('caps the history rather than growing without bound', () => {
    for (let index = 0; index < 60; index += 1) {
      useWorkspace.getState().addDrawing(level(`d${index}`))
    }
    expect(useWorkspace.getState().past.length).toBeLessThanOrEqual(50)
  })
})

describe('the test window', () => {
  beforeEach(() => {
    useWorkspace.setState({ testWindow: null, selectedTradeId: null, activeBacktestId: null })
  })

  it('starts unset, meaning the whole loaded history', () => {
    expect(useWorkspace.getState().testWindow).toBeNull()
  })

  it('stores a window dragged right to left in order', () => {
    useWorkspace.getState().setTestWindow({ start_time: 500, end_time: 100 })
    expect(useWorkspace.getState().testWindow).toEqual({ start_time: 100, end_time: 500 })
  })

  it('can be cleared back to the whole history', () => {
    useWorkspace.getState().setTestWindow({ start_time: 100, end_time: 500 })
    useWorkspace.getState().setTestWindow(null)
    expect(useWorkspace.getState().testWindow).toBeNull()
  })
})

describe('trade selection', () => {
  beforeEach(() => {
    useWorkspace.setState({ selectedTradeId: null, activeBacktestId: null })
  })

  it('drops the selected trade when the run on screen changes', () => {
    // A trade id belongs to one run; carried across, it would highlight
    // nothing while claiming something was selected.
    useWorkspace.getState().selectTrade('trade-1')
    useWorkspace.getState().setActiveBacktestId('run-2')
    expect(useWorkspace.getState().selectedTradeId).toBeNull()
  })

  it('drops the selected trade when the charted instrument changes', () => {
    useWorkspace.setState({ primarySymbol: 'NQ' })
    useWorkspace.getState().selectTrade('trade-1')
    useWorkspace.getState().setPrimarySymbol('ES')
    expect(useWorkspace.getState().selectedTradeId).toBeNull()
  })
})

describe('clearing the drawings', () => {
  beforeEach(() => {
    useWorkspace.setState({
      drawings: [level('nq', 100, 'NQ'), level('es', 100, 'ES'), level('ym', 100, 'YM')],
      past: [],
      future: [],
      selectedDrawingId: null,
    })
  })

  it('takes only the markets named, keeping the ones not on screen', () => {
    // The rail's button cleared every market's, YM's unseen lines included.
    useWorkspace.getState().clearDrawings(['NQ', 'ES'])
    expect(ids()).toEqual(['ym'])

    useWorkspace.getState().undoDrawings()
    expect(ids()).toEqual(['nq', 'es', 'ym'])
  })
})

describe('drawings saved by another tab', () => {
  // Each tab wrote its whole workspace on every change, so one tab's next
  // edit overwrote the drawings made in the other.
  beforeEach(() => {
    useWorkspace.setState({
      primarySymbol: 'NQ',
      drawings: [level('a', 100)],
      past: [[]],
      future: [],
      selectedDrawingId: 'a',
    })
  })

  /** The other tab's save as it is written: stored, then announced here. */
  function saved(drawings: unknown[]) {
    return JSON.stringify({ state: { drawings, primarySymbol: 'YM' }, version: 5 })
  }

  function announce(value: string) {
    window.dispatchEvent(new StorageEvent('storage', { key: 'mrl.workspace', newValue: value }))
  }

  function saveFromAnotherTab(drawings: unknown[]) {
    const value = saved(drawings)
    window.localStorage.setItem('mrl.workspace', value)
    announce(value)
  }

  it("takes up the other tab's drawings, and nothing else of its workspace", () => {
    saveFromAnotherTab([level('a', 100), level('b', 200)])

    expect(ids()).toEqual(['a', 'b'])
    // Which market a tab shows stays that tab's own.
    expect(useWorkspace.getState().primarySymbol).toBe('NQ')
    // The history described drawings this tab no longer has.
    expect(useWorkspace.getState().past).toEqual([])
    expect(useWorkspace.getState().selectedDrawingId).toBe('a')
  })

  it('lets go of a selection the other tab deleted', () => {
    saveFromAnotherTab([level('b', 200)])
    expect(useWorkspace.getState().selectedDrawingId).toBeNull()
  })

  it('leaves equal drawings alone, so two tabs settle instead of trading writes', () => {
    const before = useWorkspace.getState()
    saveFromAnotherTab(JSON.parse(JSON.stringify(before.drawings)))

    expect(useWorkspace.getState()).toBe(before)
  })

  it("ignores another key's save, and one it cannot read", () => {
    const before = useWorkspace.getState()
    window.dispatchEvent(new StorageEvent('storage', { key: 'other', newValue: '{}' }))
    window.localStorage.setItem('mrl.workspace', '{not json')
    announce('{not json')

    expect(useWorkspace.getState()).toBe(before)
  })

  it('does not write back what it took up', () => {
    // Echoed, the save became one for the other tab to take up in turn, and
    // with two edits in flight the tabs traded the older and newer for ever.
    const value = saved([level('a', 100), level('b', 200)])
    window.localStorage.setItem('mrl.workspace', value)
    const write = vi.spyOn(Storage.prototype, 'setItem')
    try {
      announce(value)
      expect(ids()).toEqual(['a', 'b'])
      expect(write).not.toHaveBeenCalled()
    } finally {
      write.mockRestore()
    }
  })

  it('skips a save that a later one has already replaced', () => {
    const older = saved([level('a', 100), level('old', 1)])
    const newer = saved([level('a', 100), level('new', 2)])
    window.localStorage.setItem('mrl.workspace', newer)

    announce(older)
    expect(ids()).toEqual(['a'])

    announce(newer)
    expect(ids()).toEqual(['a', 'new'])
  })

  it('refuses a save holding a drawing it cannot paint', () => {
    // A note without its anchor made the overlay throw on every paint.
    saveFromAnotherTab([level('b', 200), { id: 'n', kind: 'text', symbol: 'NQ', color: '#fff', width: 2, createdAt: 0, text: 'Bias' }])
    expect(ids()).toEqual(['a'])

    saveFromAnotherTab([level('b', 200), null])
    expect(ids()).toEqual(['a'])
  })
})

describe('drawings read back on load', () => {
  it('keeps the ones it can paint and drops the rest', () => {
    const current = useWorkspace.getState()
    const merged = mergeWorkspace(
      {
        drawings: [
          level('kept', 100),
          { id: 'note', kind: 'text', symbol: 'NQ', color: '#fff', width: 2, createdAt: 0, text: 'x' },
          null,
          { id: 'future', kind: 'pitchfork', symbol: 'NQ', color: '#fff', width: 2, createdAt: 0 },
        ],
      },
      current,
    )

    expect(merged.drawings.map((drawing) => drawing.id)).toEqual(['kept'])
  })
})

describe('a drawing selected on a market that leaves the screen', () => {
  // Delete acts on whatever is selected, and a line on a market no longer
  // charted is one nobody can see -- the next Delete removed it silently.
  beforeEach(() => {
    useWorkspace.setState({
      primarySymbol: 'NQ',
      compareSymbols: ['ES'],
      drawings: [level('nq-line', 100, 'NQ'), level('es-line', 100, 'ES')],
      past: [],
      future: [],
      selectedDrawingId: null,
    })
  })

  it('is let go when its market stops being the primary', () => {
    useWorkspace.getState().selectDrawing('nq-line')
    useWorkspace.getState().setPrimarySymbol('YM')
    expect(useWorkspace.getState().selectedDrawingId).toBeNull()
  })

  it('is let go when its comparison pane is closed', () => {
    useWorkspace.getState().selectDrawing('es-line')
    useWorkspace.getState().toggleCompareSymbol('ES')
    expect(useWorkspace.getState().selectedDrawingId).toBeNull()
  })

  it('stays selected while its market is still charted', () => {
    useWorkspace.getState().selectDrawing('es-line')
    // ES becomes the primary: still on screen, so still the selection.
    useWorkspace.getState().setPrimarySymbol('ES')
    expect(useWorkspace.getState().selectedDrawingId).toBe('es-line')

    useWorkspace.getState().toggleCompareSymbol('YM')
    expect(useWorkspace.getState().selectedDrawingId).toBe('es-line')
  })
})

describe('overlay defaults', () => {
  it('paints no detections until asked, but still runs them', () => {
    // The clean chart Miles asked for: found either way, drawn only on
    // request, so the search is never silently weakened by hiding them.
    expect(DEFAULT_ICT_SETTINGS.enabled).toBe(true)
    expect(DEFAULT_ICT_SETTINGS.showSwings).toBe(false)
    expect(DEFAULT_ICT_SETTINGS.showGaps).toBe(false)
    expect(DEFAULT_ICT_SETTINGS.showSmt).toBe(false)
  })

  it('keeps the evidence for a selected trade on', () => {
    expect(DEFAULT_ICT_SETTINGS.showTradeEvidence).toBe(true)
  })
})

describe('how much history an interval can carry', () => {
  it('brings the range down when the interval can no longer hold it', () => {
    // 180 days of 5-minute bars is more than one request can carry, and the
    // backend refuses it outright. Before this, switching to 5m left every
    // chart showing an error until you worked out that the range -- not the
    // interval you had just pressed -- was the problem.
    useWorkspace.setState({ interval: '1h', rangeDays: 180 })
    useWorkspace.getState().setInterval('5m')

    expect(useWorkspace.getState().rangeDays).toBe(90)
  })

  it('leaves a range the new interval can carry alone', () => {
    useWorkspace.setState({ interval: '1h', rangeDays: 60 })
    useWorkspace.getState().setInterval('5m')

    expect(useWorkspace.getState().rangeDays).toBe(60)
  })

  it('does not widen the range again on the way back up', () => {
    // Coming back to 1h should not silently load six months the user never
    // asked for; widening is their call, and the presets are right there.
    useWorkspace.setState({ interval: '5m', rangeDays: 90 })
    useWorkspace.getState().setInterval('1h')

    expect(useWorkspace.getState().rangeDays).toBe(90)
  })

  it('refuses a preset the current interval cannot serve', () => {
    useWorkspace.setState({ interval: '5m', rangeDays: 30 })
    useWorkspace.getState().setRangeDays(365)

    expect(useWorkspace.getState().rangeDays).toBe(90)
  })

  it('names the longest preset each interval can serve', () => {
    expect(longestRange('5m')).toBe(90)
    expect(longestRange('15m')).toBe(180)
    expect(longestRange('1h')).toBe(730)
    expect(longestRange('1d')).toBe(730)
  })

  it('offers every interval a preset it can actually load', () => {
    // The guard that matters for the minute intervals: 1m runs out of stored
    // bars in three weeks, so without a preset below 30 days the shortest
    // offer would already be one the backend refuses -- a button that only
    // returns an error.
    for (const interval of INTERVALS) {
      expect(longestRange(interval)).toBeLessThanOrEqual(MAX_RANGE_DAYS[interval])
    }
  })

  it('holds the minute intervals to what the vendors keep', () => {
    expect(longestRange('1m')).toBe(7)
    expect(longestRange('2m')).toBe(14)
    expect(longestRange('90m')).toBe(180)
    expect(longestRange('1w')).toBe(730)
    expect(longestRange('1mo')).toBe(730)
  })

  it('brings a long range down when switching to a minute interval', () => {
    useWorkspace.setState({ interval: '1h', rangeDays: 730 })
    useWorkspace.getState().setInterval('1m')

    expect(useWorkspace.getState().rangeDays).toBe(7)
  })
})

describe('the interval link', () => {
  beforeEach(() => {
    useWorkspace.setState({
      interval: '1h',
      chartSync: DEFAULT_CHART_SYNC,
      intervalOverrides: {},
      primarySymbol: 'NQ',
    })
  })

  it('gives every chart the shared interval while it is linked', () => {
    useWorkspace.getState().setSymbolInterval('ES', '1w')

    // Stored, but not in effect: the link is what decides.
    expect(useWorkspace.getState().intervalOverrides.ES).toBe('1w')
    expect(intervalFor('ES')).toBe('1h')
  })

  it('lets each chart keep its own once the link is off', () => {
    useWorkspace.getState().setSymbolInterval('ES', '1w')
    useWorkspace.getState().updateChartSync({ interval: false })

    expect(intervalFor('ES')).toBe('1w')
    // A pane never set individually still follows the shared one.
    expect(intervalFor('NQ')).toBe('1h')
  })

  it('remembers each pane across a relink', () => {
    // Otherwise the arrangement is something you rebuild every time you
    // glance at the shared view.
    useWorkspace.getState().updateChartSync({ interval: false })
    useWorkspace.getState().setSymbolInterval('ES', '1w')
    useWorkspace.getState().updateChartSync({ interval: true })
    useWorkspace.getState().updateChartSync({ interval: false })

    expect(intervalFor('ES')).toBe('1w')
  })

  it('drops a selection when the primary chart changes interval', () => {
    // A selection names a run of candles at one bar size; it cannot survive
    // that bar size changing underneath it. Unlinked, because that is the
    // only time a pane's own interval is the one it is drawn at -- and the
    // only time the pane's own picker is on screen.
    useWorkspace.setState({
      chartSync: { ...DEFAULT_CHART_SYNC, interval: false },
      selection: { symbol: 'NQ', start_time: 1, end_time: 2, source_interval: '1h' },
    })

    useWorkspace.getState().setSymbolInterval('ES', '1w')
    expect(useWorkspace.getState().selection).not.toBeNull()

    useWorkspace.getState().setSymbolInterval('NQ', '4h')
    expect(useWorkspace.getState().selection).toBeNull()
  })

  it('pushes the links to the broadcast layer, not just into state', () => {
    /*
     * The broadcasts read a module variable rather than the store, because
     * crosshair movement fires on every mouse move. A toggle that only
     * reached the store would be a switch that visibly did nothing.
     *
     * Switched *on*, and from a known-off starting point. The links now
     * default to off, so a test that turned one off and asserted `false`
     * asserted the state it started in: deleting the push from the store
     * left the whole suite green.
     */
    setSyncModes({ interval: true, crosshair: false, time: false })

    useWorkspace.getState().updateChartSync({ crosshair: true })

    expect(syncModes().crosshair).toBe(true)
  })
})

describe('pinned intervals', () => {
  beforeEach(() => {
    useWorkspace.setState({ favouriteIntervals: DEFAULT_FAVOURITE_INTERVALS })
  })

  const pinned = () => useWorkspace.getState().favouriteIntervals

  it('pins an interval into the canonical order, not the order it was pressed', () => {
    // A toolbar whose buttons sit in the order they happened to be added is
    // one you have to read every time instead of reaching for by position.
    useWorkspace.getState().toggleFavouriteInterval('1w')
    useWorkspace.getState().toggleFavouriteInterval('3m')

    expect(pinned()).toEqual(['3m', '5m', '15m', '1h', '4h', '1d', '1w'])
  })

  it('unpins one that is already there', () => {
    useWorkspace.getState().toggleFavouriteInterval('4h')

    expect(pinned()).toEqual(['5m', '15m', '1h', '1d'])
  })

  it('refuses to empty the row', () => {
    // With nothing pinned there is no button showing which interval is
    // current, so the bar reads as though none is selected.
    useWorkspace.setState({ favouriteIntervals: ['1h'] })
    useWorkspace.getState().toggleFavouriteInterval('1h')

    expect(pinned()).toEqual(['1h'])
  })
})

describe('layout', () => {
  /**
   * Read what actually reached storage, not what the setter left in memory.
   *
   * An in-memory round-trip passes whether or not the field is persisted, so
   * it cannot tell "remembered across sessions" from "remembered until
   * reload" -- which is the entire claim these make.
   */
  const stored = () => JSON.parse(localStorage.getItem('mrl.workspace') ?? '{}').state ?? {}

  it('writes a collapsed panel to storage, so it is not back next session', () => {
    useWorkspace.getState().setSidePanel(null)
    expect(useWorkspace.getState().sidePanel).toBeNull()
    expect(stored()).toHaveProperty('sidePanel', null)

    useWorkspace.getState().setSidePanel('analysis')
    expect(stored()).toHaveProperty('sidePanel', 'analysis')
  })

  it('writes a collapsed results pane to storage', () => {
    useWorkspace.getState().setResultsOpen(false)
    expect(stored()).toHaveProperty('resultsOpen', false)
  })

  it('writes where the dividers were left to storage', () => {
    useWorkspace.getState().setSidebarRatio(0.9)
    useWorkspace.getState().setChartRatio(0.7)

    expect(stored()).toHaveProperty('sidebarRatio', 0.9)
    expect(stored()).toHaveProperty('chartRatio', 0.7)
  })
})

describe('migrating a stored workspace', () => {
  it('fills settings added since the state was saved', () => {
    // The case that prompted this: a version-2 workspace predates the
    // liquidity settings, and a number field handed `undefined` is an
    // uncontrolled input showing nothing.
    const stored = {
      interval: '1h',
      rangeDays: 30,
      ict: {
        enabled: true,
        swingStrength: 4,
        minGapPercent: 0.2,
        includeFilledGaps: true,
        includeInvalidSmt: false,
        showSwings: true,
        showGaps: false,
        showSmt: false,
        showTradeEvidence: true,
      },
    }

    const migrated = migrateWorkspace(stored, 2) as { ict: IctSettings }

    expect(migrated.ict.liquidityTolerancePercent).toBe(
      DEFAULT_ICT_SETTINGS.liquidityTolerancePercent,
    )
    expect(migrated.ict.liquidityMinTouches).toBe(DEFAULT_ICT_SETTINGS.liquidityMinTouches)
    expect(migrated.ict.showLiquidity).toBe(false)
    expect(migrated.ict.includeSweptPools).toBe(true)
  })

  it('fills the detector filters too, not just the chart settings', () => {
    // Zustand merges shallowly, so every persisted *object* has this hazard.
    // `detectors` gained three keys in the same change as `ict`, and a
    // missing boolean reaches a switch as `undefined` -- which JSON.stringify
    // drops, so the gap survives every reload until the control is clicked.
    const stored = {
      detectors: {
        require_fair_value_gap: true,
        require_smt_divergence: false,
        require_swing_point: false,
        within_bars: 10,
        align_with_direction: true,
        swing_strength: 2,
      },
    }

    const migrated = migrateWorkspace(stored, 2) as { detectors: DetectorFilters }

    expect(migrated.detectors.require_liquidity_sweep).toBe(false)
    expect(migrated.detectors.gap_past_midpoint).toBe(false)
    expect(migrated.detectors.liquidity_tolerance_percent).toBe(
      DEFAULT_DETECTOR_FILTERS.liquidity_tolerance_percent,
    )
    expect(migrated.detectors.liquidity_min_touches).toBe(
      DEFAULT_DETECTOR_FILTERS.liquidity_min_touches,
    )
    // And the choice that was already there survives.
    expect(migrated.detectors.require_fair_value_gap).toBe(true)
  })

  it('does not overwrite a setting the user had already chosen', () => {
    // Defaults are merged *under* the stored object, so backfilling a new key
    // must not quietly reset an old one.
    const stored = {
      ict: { ...DEFAULT_ICT_SETTINGS, swingStrength: 7, showSwings: true },
    }

    const migrated = migrateWorkspace(stored, 2) as { ict: IctSettings }

    expect(migrated.ict.swingStrength).toBe(7)
    expect(migrated.ict.showSwings).toBe(true)
  })

  it('still turns the overlays off when coming from version 1', () => {
    const stored = {
      ict: { ...DEFAULT_ICT_SETTINGS, showSwings: true, showGaps: true, showSmt: true },
    }

    const migrated = migrateWorkspace(stored, 1) as { ict: IctSettings }

    expect(migrated.ict.showSwings).toBe(false)
    expect(migrated.ict.showGaps).toBe(false)
    expect(migrated.ict.showSmt).toBe(false)
    // And the new keys are filled on that path too.
    expect(migrated.ict.liquidityMinTouches).toBe(DEFAULT_ICT_SETTINGS.liquidityMinTouches)
  })

  it('unlinks the scroll and the crosshair once, coming from version 3', () => {
    /*
     * The trap this exists for: every version before 4 saved these as
     * `true`, and a stored preference outlives a change of default. Without
     * this the one person who has actually been using the app is the one
     * person for whom panning NQ still drags ES along -- the fix would look
     * like it had not landed.
     */
    const stored = { chartSync: { interval: true, crosshair: true, time: true } }

    const migrated = migrateWorkspace(stored, 3) as { chartSync: ChartSync }

    expect(migrated.chartSync.crosshair).toBe(false)
    expect(migrated.chartSync.time).toBe(false)
    // Bar size is a different claim and was not part of the complaint.
    expect(migrated.chartSync.interval).toBe(true)
  })

  it('keeps a link that was chosen after the default moved', () => {
    // Forced once, on the way past version 4 -- not on every load, or the
    // switch would be one you could never turn on.
    const stored = { chartSync: { interval: false, crosshair: true, time: true } }

    const migrated = migrateWorkspace(stored, 4) as { chartSync: ChartSync }

    expect(migrated.chartSync).toEqual({ interval: false, crosshair: true, time: true })
  })

  it('fills a link that was saved before the switch existed', () => {
    // `chartSync` is restored whole, like `ict` and `detectors`, so a
    // missing key reaches a switch as `undefined` -- an uncontrolled input
    // that stays wrong until it is clicked.
    const stored = { chartSync: { time: true } as unknown as ChartSync }

    const migrated = migrateWorkspace(stored, 4) as { chartSync: ChartSync }

    expect(migrated.chartSync.interval).toBe(DEFAULT_CHART_SYNC.interval)
    expect(migrated.chartSync.crosshair).toBe(DEFAULT_CHART_SYNC.crosshair)
  })

  it('unlinks a workspace that never stored the links at all', () => {
    const migrated = migrateWorkspace({ interval: '1h' }, 3) as { chartSync: ChartSync }

    expect(migrated.chartSync).toEqual({ interval: true, crosshair: false, time: false })
  })

  it('still clamps a range the interval cannot carry', () => {
    const migrated = migrateWorkspace({ interval: '5m', rangeDays: 180 }, 2) as {
      rangeDays: number
    }
    expect(migrated.rangeDays).toBe(longestRange('5m'))
  })

  it('passes undefined straight through', () => {
    expect(migrateWorkspace(undefined, 2)).toBeUndefined()
  })
})

describe('the timeframe a bias is read from', () => {
  beforeEach(() => {
    useWorkspace.setState({ interval: '1h', higherTimeframe: '4h' })
  })

  it('keeps itself strictly coarser than the interval being entered on', () => {
    // A "1h bias" on an hourly backtest is the same structure consulted
    // twice, and the backend refuses the run rather than pretending.
    useWorkspace.getState().setHigherTimeframe('1h')

    expect(useWorkspace.getState().higherTimeframe).toBe('4h')
  })

  it('is carried up when the entry interval overtakes it', () => {
    // The two are set from opposite ends of the screen, so neither control
    // can be relied on to notice the other moved.
    useWorkspace.getState().setInterval('1d')

    expect(useWorkspace.getState().higherTimeframe).toBe('1w')
  })

  it('leaves a choice that is already coarser alone', () => {
    useWorkspace.getState().setHigherTimeframe('1d')

    expect(useWorkspace.getState().higherTimeframe).toBe('1d')
  })

  it('knows when there is nothing above the interval to read', () => {
    expect(canReadBias('1h')).toBe(true)
    expect(canReadBias('1mo')).toBe(false)
  })

  it('backfills the new conditions onto a workspace saved before them', () => {
    // `detectors` is restored whole, so one stored before these existed comes
    // back without them -- and a missing boolean reaches a switch as
    // `undefined`, which JSON.stringify drops on the way out again.
    const stored = {
      detectors: {
        require_fair_value_gap: true,
        require_smt_divergence: false,
        require_swing_point: false,
        within_bars: 10,
        align_with_direction: true,
        swing_strength: 2,
      },
    }

    const migrated = migrateWorkspace(stored, 4) as { detectors: DetectorFilters }

    expect(migrated.detectors.require_higher_timeframe_bias).toBe(false)
    expect(migrated.detectors.entry_model).toBe('any')
    expect(migrated.detectors.sessions).toEqual([])
    expect(migrated.detectors.min_wick_ratio).toBe(DEFAULT_DETECTOR_FILTERS.min_wick_ratio)
    // And the choice that was already there survives.
    expect(migrated.detectors.require_fair_value_gap).toBe(true)
  })
})

describe('a workspace saved by an earlier build', () => {
  /*
   * Through the real persist path, not `migrateWorkspace` alone: zustand only
   * calls `migrate` when the stored version differs from the current one, so
   * the test above passed while every workspace saved at the current version
   * came back unfilled.
   */
  async function reload(state: object, version: number) {
    localStorage.setItem('mrl.workspace', JSON.stringify({ state, version }))
    await useWorkspace.persist.rehydrate()
    return useWorkspace.getState()
  }

  // `detectors` exactly as the version-4 build wrote it, before the eight
  // settings that arrived without a version bump.
  const DETECTORS_AT_VERSION_4 = {
    require_fair_value_gap: true,
    gap_past_midpoint: false,
    require_smt_divergence: false,
    require_swing_point: false,
    require_liquidity_sweep: false,
    within_bars: 10,
    align_with_direction: true,
    swing_strength: 2,
    liquidity_tolerance_percent: 0.03,
    liquidity_min_touches: 2,
  }

  const biasOn = { ...DEFAULT_DETECTOR_FILTERS, require_higher_timeframe_bias: true }

  afterEach(() => {
    localStorage.removeItem('mrl.workspace')
    useWorkspace.setState(useWorkspace.getInitialState(), true)
  })

  it('fills the detector settings added after version 4, which crashed it', async () => {
    const state = await reload({ interval: '1h', detectors: DETECTORS_AT_VERSION_4 }, 4)

    // The Strategy panel reads `sessions.length` on every render.
    expect(state.detectors.sessions).toEqual([])
    expect(state.detectors.entry_model).toBe('any')
    expect(state.detectors.fib_low).toBe(DEFAULT_DETECTOR_FILTERS.fib_low)
    expect(state.detectors.require_reaction).toBe(false)
    // And what was already chosen survives.
    expect(state.detectors.require_fair_value_gap).toBe(true)
  })

  it('fills a stored object on every load, not only when the version changes', async () => {
    // Saved at the current version, so `migrate` is never called for it.
    const state = await reload({ learning: { enabled: true, train_fraction: 0.4 } }, 5)

    expect(state.learning).toEqual({
      ...DEFAULT_LEARNING_SETTINGS,
      enabled: true,
      train_fraction: 0.4,
    })
  })

  it('fills every stored object, not just the ones a migration named', async () => {
    const state = await reload(
      {
        rules: { direction: 'short' },
        search: { lookbackDays: 30 },
        sizing: { riskPercent: 0.5 },
        chartSettings: { showGrid: false },
      },
      5,
    )

    expect(state.rules).toEqual({ ...DEFAULT_TRADE_RULES, direction: 'short' })
    expect(state.search).toEqual({ ...DEFAULT_SEARCH_CONFIG, lookbackDays: 30 })
    expect(state.sizing).toEqual({ ...DEFAULT_SIZING, riskPercent: 0.5 })
    expect(state.chartSettings).toEqual({ ...DEFAULT_CHART_SETTINGS, showGrid: false })
  })

  it('gives a drawing saved before stroke widths existed the default one', async () => {
    const old = {
      id: 'old',
      kind: 'horizontal',
      symbol: 'NQ',
      color: '#818cf8',
      price: 1,
      createdAt: 0,
    }
    const state = await reload({ drawings: [old, { ...old, id: 'thick', width: 4 }] }, 4)
    const widths = state.drawings.map((drawing) => drawing.width)

    expect(widths).toEqual([DEFAULT_DRAWING_WIDTH, 4])
  })

  it('repairs a bias timeframe the stored interval cannot be built into', async () => {
    // Legal before the whole-bar rule; the panel kept reading "90m" while
    // every run quietly used 4h.
    const state = await reload({ interval: '1h', higherTimeframe: '90m' }, 4)

    expect(state.higherTimeframe).toBe('4h')
  })

  it('turns the bias off where there is nothing above the interval to read', async () => {
    const state = await reload({ interval: '1w', detectors: biasOn }, 4)

    expect(state.detectors.require_higher_timeframe_bias).toBe(false)
  })

  it('repairs the bias against the primary pane when the link is off', async () => {
    const state = await reload(
      {
        primarySymbol: 'NQ',
        interval: '1h',
        chartSync: { interval: false, crosshair: false, time: false },
        intervalOverrides: { NQ: '1mo' },
        detectors: biasOn,
      },
      5,
    )

    expect(state.detectors.require_higher_timeframe_bias).toBe(false)
  })

  it('clamps a stored range the interval cannot carry', async () => {
    const state = await reload({ interval: '5m', rangeDays: 180 }, 4)

    expect(state.rangeDays).toBe(longestRange('5m'))
  })

  it('falls back from an interval the list no longer has', async () => {
    const state = await reload({ interval: '2h', rangeDays: 30 }, 5)

    expect(INTERVALS).toContain(state.interval)
    expect(state.rangeDays).toBe(30)
  })

  it('leaves a fresh install exactly as it starts', () => {
    const initial = useWorkspace.getInitialState()

    expect(mergeWorkspace(undefined, initial)).toBe(initial)
  })
})

describe('the primary pane interval and the setup drawn on it', () => {
  const setup = { symbol: 'NQ', start_time: 1, end_time: 2, source_interval: '5m' as const }
  const state = () => useWorkspace.getState()
  const biasOn = { ...DEFAULT_DETECTOR_FILTERS, require_higher_timeframe_bias: true }

  beforeEach(() => {
    // Unlinked, with the primary on its own 5m under a 1h toolbar.
    useWorkspace.setState({
      primarySymbol: 'NQ',
      interval: '1h',
      higherTimeframe: '4h',
      chartSync: { ...DEFAULT_CHART_SYNC, interval: false },
      intervalOverrides: { NQ: '5m' },
      detectors: DEFAULT_DETECTOR_FILTERS,
      selection: setup,
    })
  })

  it('keeps the setup when the toolbar moves under a primary on its own interval', () => {
    // The chart the setup was drawn on did not change.
    state().setInterval('4h')

    expect(state().selection).toEqual(setup)
  })

  it('drops it when the primary follows the toolbar and the toolbar moves', () => {
    useWorkspace.setState({ intervalOverrides: {} })

    state().setInterval('4h')

    expect(state().selection).toBeNull()
  })

  it('drops it when the link is switched and the primary changes bar size with it', () => {
    // Relinking moves the primary from its own 5m to the shared 1h, which
    // used to leave a 5m setup drawn over hourly bars.
    state().updateChartSync({ interval: true })

    expect(state().selection).toBeNull()
  })

  it('keeps it when the link is switched but the primary stays where it was', () => {
    useWorkspace.setState({ intervalOverrides: {} })

    state().updateChartSync({ interval: true })

    expect(state().selection).toEqual(setup)
  })

  it('keeps it when the primary setting changes while the link overrides it', () => {
    useWorkspace.setState({ chartSync: DEFAULT_CHART_SYNC })

    state().setSymbolInterval('NQ', '15m')

    expect(state().selection).toEqual(setup)
  })

  it('reads a bias timeframe against the primary pane, not the toolbar', () => {
    // 15m is made of whole 5m bars; against the 1h toolbar it was "corrected"
    // to 4h.
    state().setHigherTimeframe('15m')

    expect(state().higherTimeframe).toBe('15m')
  })

  it('carries the bias timeframe up when the primary pane moves past it', () => {
    useWorkspace.setState({ higherTimeframe: '15m' })

    state().setSymbolInterval('NQ', '1h')

    expect(state().higherTimeframe).toBe('4h')
  })

  it('turns the bias off when the primary moves to where nothing is above it', () => {
    useWorkspace.setState({ detectors: biasOn })

    state().setSymbolInterval('NQ', '1w')

    expect(state().detectors.require_higher_timeframe_bias).toBe(false)
  })

  it('leaves the bias on when only the toolbar goes weekly', () => {
    useWorkspace.setState({ detectors: biasOn })

    state().setInterval('1w')

    expect(state().detectors.require_higher_timeframe_bias).toBe(true)
  })
})

describe('pressing what is already selected', () => {
  const setup = { symbol: 'NQ', start_time: 1, end_time: 2, source_interval: '1h' as const }

  beforeEach(() => {
    useWorkspace.setState({
      primarySymbol: 'NQ',
      interval: '1h',
      chartSync: DEFAULT_CHART_SYNC,
      selection: setup,
      selectedTradeId: 'trade-1',
    })
  })

  it('keeps the setup when the active interval is pressed again', () => {
    useWorkspace.getState().setInterval('1h')

    expect(useWorkspace.getState().selection).toEqual(setup)
  })

  it('keeps the setup and the picked trade when the active market is pressed again', () => {
    useWorkspace.getState().setPrimarySymbol('NQ')

    expect(useWorkspace.getState().selection).toEqual(setup)
    expect(useWorkspace.getState().selectedTradeId).toBe('trade-1')
  })
})

describe('typing into a note', () => {
  function note(id: string): Drawing {
    return { id, kind: 'text', symbol: 'NQ', color: '#818cf8', width: 2, createdAt: 0,
      at: { time: 1, price: 1 }, text: 'Note' }
  }

  /** One `updateDrawing` per keystroke, which is what the note's input sends. */
  function type(id: string, text: string) {
    for (let index = 1; index <= text.length; index += 1) {
      const patch = { text: text.slice(0, index) } as Partial<Drawing>
      useWorkspace.getState().updateDrawing(id, patch)
    }
  }

  const textOf = (id: string) => {
    const drawing = useWorkspace.getState().drawings.find((item) => item.id === id)
    return (drawing as TextDrawing | undefined)?.text
  }
  const undo = () => useWorkspace.getState().undoDrawings()
  const sentence = 'Bias is bullish while price holds above the London low'

  beforeEach(() => {
    useWorkspace.setState({
      drawings: [],
      past: [],
      future: [],
      selectedDrawingId: null,
      historyGroup: null,
    })
  })

  it('is one undo step however long the note is', () => {
    useWorkspace.getState().addDrawing(note('n'))
    const before = useWorkspace.getState().past.length

    type('n', sentence)

    expect(useWorkspace.getState().past).toHaveLength(before + 1)
    undo()
    expect(textOf('n')).toBe('Note')
  })

  it('no longer pushes an earlier step out of the history', () => {
    // Fifty-four characters used to be fifty-four steps against a cap of
    // fifty: a level deleted just before could not be got back.
    useWorkspace.getState().addDrawing(level('a'))
    useWorkspace.getState().addDrawing(note('n'))
    useWorkspace.getState().removeDrawing('a')

    type('n', sentence)
    undo()
    undo()

    expect(ids()).toEqual(['a', 'n'])
  })

  it('redoes the typing as one step too', () => {
    useWorkspace.getState().addDrawing(note('n'))
    type('n', 'Asia high swept')

    undo()
    useWorkspace.getState().redoDrawings()

    expect(textOf('n')).toBe('Asia high swept')
  })

  it('starts a new step once anything else has been done to the note', () => {
    useWorkspace.getState().addDrawing(note('n'))
    type('n', 'Bias')
    useWorkspace.getState().updateDrawing('n', { color: '#f43f5e' })
    type('n', 'Bias long')

    undo()
    expect(textOf('n')).toBe('Bias')
    undo()
    expect(useWorkspace.getState().drawings[0].color).toBe('#818cf8')
  })

  it('starts a new step when the note is picked again later', () => {
    useWorkspace.getState().addDrawing(note('n'))
    type('n', 'Bias')
    useWorkspace.getState().selectDrawing(null)
    useWorkspace.getState().selectDrawing('n')
    type('n', 'Bias long')

    undo()

    expect(textOf('n')).toBe('Bias')
  })
})

describe('the run on screen, across a reload (BUG-013)', () => {
  async function reload(state: object, version = 5) {
    localStorage.setItem('mrl.workspace', JSON.stringify({ state, version }))
    await useWorkspace.persist.rehydrate()
    return useWorkspace.getState()
  }

  afterEach(() => {
    localStorage.removeItem('mrl.workspace')
    useWorkspace.setState(useWorkspace.getInitialState(), true)
  })

  it('is written to storage when a run is opened', () => {
    // Held in memory only, a new tab or a reload read "No results yet" with
    // saved runs on the server and, below 1024px, nothing to open them with.
    useWorkspace.getState().setActiveBacktestId('run-9')

    const saved = JSON.parse(localStorage.getItem('mrl.workspace') ?? '{}')
    expect(saved.state.activeBacktestId).toBe('run-9')
  })

  it('comes back after a reload', async () => {
    const state = await reload({ activeBacktestId: 'run-9' })

    expect(state.activeBacktestId).toBe('run-9')
  })

  it('is empty for a workspace saved before the run was kept', async () => {
    const state = await reload({ interval: '1h' }, 4)

    expect(state.activeBacktestId).toBeNull()
  })

  it('does not carry a selected trade across, since a trade id belongs to one visit', async () => {
    useWorkspace.getState().setActiveBacktestId('run-9')
    useWorkspace.getState().selectTrade('trade-1')

    const saved = JSON.parse(localStorage.getItem('mrl.workspace') ?? '{}')
    expect(saved.state.selectedTradeId).toBeUndefined()
  })
})
