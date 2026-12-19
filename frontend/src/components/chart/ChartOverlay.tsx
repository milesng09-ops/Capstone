/**
 * Everything drawn on top of the candles.
 *
 * Lightweight Charts has no drawing tools and no way to render arbitrary
 * shapes, so this is a plain `<canvas>` stretched over the chart that converts
 * market coordinates to pixels itself. It renders, back to front:
 *
 *   1. fair value gap zones
 *   2. the evidence behind the selected trade
 *   3. the veil over history the backtest is not allowed to search
 *   4. the backtest selection band
 *   5. SMT divergence lines
 *   6. swing point markers
 *   7. simulated trades, as long/short position boxes
 *   8. user drawings (trend lines, levels, zones)
 *   9. the shape currently being dragged
 *
 * **Almost none of that is on by default.** Drawn all at once, the detectors
 * cover an index future end to end -- a gap or a pivot on nearly every bar --
 * and the chart stops being readable exactly where it matters. So the
 * overlays start off, the detectors keep running for the search, and what
 * gets painted is what was asked for: the trades a run produced, and the
 * evidence behind whichever one is selected.
 *
 * **Pointer ownership.** Two input models want the same mouse: the chart pans
 * and zooms with it, and the overlay draws with it. They are separated by
 * making the canvas `pointer-events: none` by default, so the chart is in
 * charge, and handing it the pointer only for as long as the overlay has
 * something to do with it -- while a drawing tool is held, or while the
 * cursor is actually over a drawing. Hover is tracked by listening on the
 * *parent* element, which still receives the move events that pass straight
 * through the transparent canvas.
 *
 * That is what makes a drawing directly editable without the chart seizing up
 * around it: click one to select, drag its body to move it, drag a corner to
 * reshape it, and everywhere else the chart pans exactly as before.
 *
 * **One edit, one undo step.** A drag previews locally and writes to the
 * store once, on release. Dragging a line across the pane is therefore a
 * single Ctrl+Z, not a hundred.
 *
 * **Cross-interval survival.** Times that fall on the chart are snapped to the
 * nearest current bar, so a level drawn on the 1-hour chart still lands in the
 * right place after switching to 4-hour, where its exact timestamp may not be
 * a bar at all.
 *
 * **Drawing off the data.** Snapping applies only *within* the bar range.
 * Beyond either edge there is no bar to snap to, so the raw timestamp is kept
 * and converted through the chart's logical scale, which stays defined in
 * empty space. That is what lets a trend line be projected forward past the
 * last candle -- the ordinary way a level is drawn ahead of price. Selections
 * are the exception: a backtest range has to cover real bars, so it is still
 * clamped to them.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  magnetPrice,
  medianBarSpacingMs,
  nearestBarTime,
  snapWithinBars,
} from '@/lib/chart'
import {
  handlePositions,
  hitKey,
  hitTestChips,
  hitTestDrawings,
  isProjectedPosition,
  rangeChip,
  CHIP_HEIGHT_PX,
  type PaneExtent,
  type RangeChip,
  projectDrawing,
  resizeDrawing,
  shiftByBars,
  translateDrawing,
  type DrawingHit,
  type ProjectedDrawing,
  type ProjectedPlannedTrade,
  type ProjectedSegment,
} from '@/lib/drawings'
import {
  hitTestPositions,
  positionBox,
  type PositionBox,
  type ProjectedPosition,
  type TradeEvidence,
} from '@/lib/trades'
import type { ChartHandle } from '@/components/chart/useChartInstance'
import type { Trade, GxtEvidence } from '@/types/backtest'
import { INTERVAL_MS } from '@/types/market'
import type { Candle, Interval, SelectionRange, TimeWindow } from '@/types/market'
import {
  BRUSH_MIN_STEP_PX,
  DEFAULT_NOTE,
  fibLevels,
  hasTwoPoints,
  isDragTool,
  isPathTool,
  isPointTool,
  isRangeTool,
  positionDraft,
  TEXT_CHAR_PX,
  TEXT_LINE_PX,
  type FibDrawing,
  type PositionDrawing,
} from '@/types/drawing'
import type { Drawing, DrawingDraft, DrawingPoint, ToolMode } from '@/types/drawing'
import type {
  FairValueGap,
  IctAnalysis,
  IctSettings,
  LiquidityPool,
  SwingPoint,
} from '@/types/ict'
import type { ChartPalette } from '@/lib/chart'

/** Pointer distance, in pixels, within which a drag snaps to a swing point. */
const SNAP_RADIUS = 14

/**
 * How close, in pixels, the pointer has to be to a bar's open, high, low or
 * close before the magnet takes the price. Smaller than the swing snap: the
 * four levels of one bar sit close together, and a wide reach would have the
 * point flick between them.
 */
const MAGNET_RADIUS_PX = 12

/** Radius of the grips painted on a selected drawing. */
const GRIP_RADIUS_PX = 5

/**
 * Hand the keyboard back to the chart when it is pressed.
 *
 * The press is suppressed so the chart does not pan under a drag, which also
 * stops the browser taking focus out of a text box the way a click normally
 * would. After editing a note's words and then dragging the note, Ctrl+Z went
 * to the box -- undoing the words, not the move.
 */
function releaseTypingFocus(): void {
  const active = document.activeElement
  if (
    active instanceof HTMLElement &&
    (active.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName))
  ) {
    active.blur()
  }
}

/** Minimum drag distance before a gesture counts as a shape, not a stray click. */
const MIN_DRAG_PX = 4

/**
 * Does a shape between these two points actually cover anything?
 *
 * Asked in **market** coordinates rather than pixels, because the answer must
 * not depend on how far the chart happens to be zoomed: a zone that is valid
 * at one zoom and refused at another is a tool that behaves differently on
 * Tuesday. A pixel test also has to pick a threshold, and any threshold
 * refuses shapes somebody legitimately wanted -- a thin price band is a real
 * annotation, not a mistake.
 *
 * So the only thing rejected is genuine degeneracy. A line needs to move in
 * some direction; a zone needs to span both a stretch of time and a range of
 * price, because collapsed on either side it has no area at all. That is the
 * shape that painted nothing while staying selectable -- the bug this guards.
 * The pixel-level "was this a drag or a stray click" question is separate,
 * and `gesture.moved` already answers it.
 */
function isVisiblySized(
  kind: 'trendline' | 'rectangle' | 'ray' | 'arrow' | 'fib',
  from: DrawingPoint,
  to: DrawingPoint,
): boolean {
  const spansTime = from.time !== to.time
  const spansPrice = from.price !== to.price
  // A zone needs extent on both axes or it is a line pretending to be a box.
  // A retracement needs price above all: every level collapses onto one line
  // when the two swings are at the same price, which is a tool that paints
  // seven lines on top of each other and measures nothing.
  if (kind === 'rectangle') return spansTime && spansPrice
  if (kind === 'fib') return spansPrice
  // The line-like shapes need only one: a perfectly flat trend line is a
  // legitimate thing to draw, and a ray needs a direction, which either axis
  // can supply.
  return spansTime || spansPrice
}

/** Narrowest a position box may be drawn, so a one-bar trade is still visible. */
const MIN_POSITION_WIDTH_PX = 5

/** One bar, in milliseconds: measured from the candles, else the interval's. */
function barSpacing(candles: Candle[], interval: Interval): number {
  return medianBarSpacingMs(candles) ?? INTERVAL_MS[interval]
}

/** Smallest a user-drawn shape is ever painted, so none is invisible. */
const MIN_SHAPE_PX = 2

interface Props {
  symbol: string
  handle: ChartHandle
  candles: Candle[]
  /** The interval on screen. A selection is defined in terms of these bars. */
  interval: Interval
  ict?: IctAnalysis
  ictSettings: IctSettings
  drawings: Drawing[]
  selection: SelectionRange | null
  /** History the backtest may search. Outside it the candles are veiled. */
  testWindow: TimeWindow | null
  /** Simulated trades taken on *this* instrument. */
  trades: Trade[]
  strategyLabel?: string
  gxtTradeSymbol?: string
  gxtSmtWitnesses?: GxtEvidence['smt_witnesses']
  gxtEvidence?: GxtEvidence
  selectedTradeId: string | null
  /** Detections behind the selected trade, or null when none is selected. */
  evidence: TradeEvidence | null
  tool: ToolMode
  drawingColor: string
  drawingWidth: number
  selectedDrawingId: string | null
  snapToSwings: boolean
  magnet: boolean
  /** Only the primary chart defines the backtest selection. */
  allowSelection: boolean
  /**
   * False while the candles on screen are the previous interval's, kept up
   * while the new ones load. A range drawn then was stamped with the new
   * interval but made of the old bars, so the setup tested was not the one
   * marked; the range tools wait for the bars they describe.
   */
  rangesReady?: boolean
  /** Decimals the instrument is quoted to, for the prices painted on shapes. */
  precision?: number
  /**
   * How far down the pane the range tabs start. The legend sits in the same
   * top-left corner, and the tabs were painted under it -- "setup" across the
   * symbol, "test window" across the OHLC row -- so the panel says where the
   * legend ends.
   */
  chipTop?: number
  /**
   * The corner the legend covers, as `right` and `bottom` from the pane's
   * top-left. A trade label that would be painted under it is left out, like
   * one that would land on another label.
   */
  legendClear?: { right: number; bottom: number }
  onCreateDrawing: (drawing: DrawingDraft) => void
  onUpdateDrawing: (id: string, drawing: Drawing) => void
  onSelectDrawing: (id: string | null) => void
  onSelectionChange: (selection: SelectionRange | null) => void
  onTestWindowChange: (window: TimeWindow | null) => void
  onSelectTrade: (id: string | null) => void
  /**
   * A gesture ended. `committed` is false when nothing was placed -- a
   * misfire, an Escape, or a drag that collapsed onto a single bar -- so the
   * caller can keep the tool held rather than making the user pick it again
   * for a shape they never got.
   */
  onGestureComplete: (committed: boolean) => void
}

/** A shape being drawn for the first time. */
interface PendingGesture {
  start: DrawingPoint
  current: DrawingPoint
  startX: number
  startY: number
  currentX: number
  currentY: number
  moved: boolean
  /**
   * The first point is placed and the pointer is free.
   *
   * Two-point shapes can be drawn either way: press-drag-release, or click
   * once to drop the first point, move, and click again. The second is what
   * every charting platform does and is markedly easier over a long
   * distance, since it does not ask the hand to hold a button steady across
   * half the screen. Supporting both costs one flag and takes nothing away.
   */
  armed: boolean
  /**
   * The second click of an armed shape has been pressed on the candles.
   *
   * Only a release that follows one finishes the shape. The press is refused
   * over an axis, but the release still arrived, and it placed the shape at
   * the plot's edge -- a click on the price scale finished the line.
   */
  confirmed?: boolean
  /**
   * The pointer's path, for the tools that are the path rather than its ends.
   *
   * Thinned as it is collected: a pointer stream is hundreds of samples a
   * second, and a stroke that kept them all would be a drawing in
   * `localStorage` larger than the rest of the workspace. Only the brush
   * fills this in; for every other tool it stays empty.
   */
  path: DrawingPoint[]
  /** Screen position of the last recorded path point, for the thinning test. */
  pathX: number
  pathY: number
}

/** An existing shape being moved or reshaped. */
interface ActiveDrag {
  hit: DrawingHit
  /** The drawing as it was when grabbed; every frame transforms from this. */
  original: Drawing
  /** What to paint until the drag is committed. */
  preview: Drawing
  /** Unsnapped market point under the pointer at the moment of the grab. */
  origin: DrawingPoint
  startX: number
  startY: number
  moved: boolean
}

export function ChartOverlay({
  symbol,
  handle,
  candles,
  interval,
  ict,
  ictSettings,
  drawings,
  selection,
  testWindow,
  trades,
  strategyLabel,
  gxtEvidence,
  gxtSmtWitnesses,
  gxtTradeSymbol,
  selectedTradeId,
  evidence,
  tool,
  drawingColor,
  drawingWidth,
  selectedDrawingId,
  snapToSwings,
  magnet,
  allowSelection,
  rangesReady = true,
  precision = 2,
  chipTop = 6,
  legendClear,
  onCreateDrawing,
  onUpdateDrawing,
  onSelectDrawing,
  onSelectionChange,
  onTestWindowChange,
  onSelectTrade,
  onGestureComplete,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  // Read by the window-level drag listener, which is registered once.
  const candlesRef = useRef(candles)
  candlesRef.current = candles
  const intervalRef = useRef(interval)
  intervalRef.current = interval

  // Each gesture is mirrored into a ref so that the imperative redraw -- which
  // the chart triggers on every pan and zoom -- never paints a stale frame,
  // and so that cancelling can take effect before React has re-rendered.
  const [pending, setPending] = useState<PendingGesture | null>(null)
  const pendingRef = useRef<PendingGesture | null>(null)
  const [drag, setDrag] = useState<ActiveDrag | null>(null)
  const dragRef = useRef<ActiveDrag | null>(null)
  const [hover, setHover] = useState<DrawingHit | null>(null)
  const hoverRef = useRef<DrawingHit | null>(null)
  /** Set while a drawing is being dragged; see `suppress` below. */
  const suppressRef = useRef(false)
  /**
   * A press on the chart that has not yet become anything.
   *
   * Clicking a trade selects it, but the same press is also how the chart is
   * panned, so the two cannot be told apart until the pointer comes back up:
   * travelled, and it was a pan; still, and it was a click.
   */
  const pressRef = useRef<{ x: number; y: number; tradeId: string | null } | null>(null)
  /** A pan in progress with a tool held; see `handlePointerDown`. */
  const panRef = useRef<{ pointerId: number; lastX: number } | null>(null)
  /** Space is down: a left drag pans instead of drawing while it is. */
  const spaceHeldRef = useRef(false)

  /**
   * One repaint per animation frame, however many events asked for it.
   *
   * The chart notifies on every step of a pan and a price-scale drag, and a
   * gesture adds a move event of its own on top. Painting synchronously for
   * each of those did the same work several times inside one frame, none of
   * which the screen ever showed -- which is what "it takes a minute to be
   * there" looks like from the outside.
   */
  const drawRef = useRef<() => void>(() => {})
  const frameRef = useRef(0)
  const scheduleDraw = useCallback(() => {
    if (frameRef.current) return
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = 0
      drawRef.current()
    })
  }, [])

  // The handle is cleared as well as cancelled. StrictMode runs this cleanup
  // and then mounts the same instance again, refs intact: a cancelled frame
  // left in the ref reads as "a paint is already on its way", so every later
  // request returned early and the overlay never painted again -- no
  // drawings, no setup band, no trades, anywhere `npm run dev` was used.
  useEffect(
    () => () => {
      if (frameRef.current) window.cancelAnimationFrame(frameRef.current)
      // StrictMode replays effects with the same refs. A cancelled frame
      // must not leave the scheduler permanently believing a paint is queued.
      frameRef.current = 0
    },
    [],
  )

  /**
   * The ref is the truth; the state only records whether a gesture is running.
   *
   * `draw` reads the refs, so re-rendering React on every pointer move bought
   * nothing and cost a full render of the overlay per move. The state is still
   * needed -- the cursor and the Escape handler ask whether a gesture exists,
   * and `hit` is fixed for the life of one -- so it is written on the
   * transitions only, not on every frame of the movement between them.
   */
  const updatePending = useCallback(
    (value: PendingGesture | null) => {
      const wasRunning = pendingRef.current != null
      pendingRef.current = value
      if (wasRunning !== (value != null)) setPending(value)
      scheduleDraw()
    },
    [scheduleDraw],
  )

  const updateDrag = useCallback(
    (value: ActiveDrag | null) => {
      const wasRunning = dragRef.current != null
      dragRef.current = value
      if (wasRunning !== (value != null)) setDrag(value)
      scheduleDraw()
    },
    [scheduleDraw],
  )

  // A new symbol is a new chart under the same overlay: an armed first point
  // left over from the old one would finish on the new symbol at the old
  // symbol's price.
  useEffect(() => {
    updatePending(null)
    updateDrag(null)
  }, [tool, symbol, updatePending, updateDrag])

  const updateHover = useCallback((value: DrawingHit | null) => {
    hoverRef.current = value
    setHover(value)
  }, [])

  /**
   * True while a tool is held, i.e. the next press starts a new shape. The
   * range tools are inert on a comparison chart -- a backtest runs on the
   * primary -- which leaves the pointer free to edit drawings there exactly
   * as the cursor tool would.
   */
  const drawingActive = isDragTool(tool) && (!isRangeTool(tool) || allowSelection)

  /**
   * Market time -> x for objects that always sit on a bar (ICT detections,
   * selections). Snapping keeps them aligned across interval changes.
   */
  const xOf = useCallback(
    (ms: number): number | null => {
      const snapped = nearestBarTime(candles, ms)
      return handle.timeToX(snapped ?? ms)
    },
    [candles, handle],
  )

  /**
   * Market time -> x for user drawings, which may legitimately sit off the
   * ends of the data. Falls back to the logical scale out there.
   */
  const xOfDrawing = useCallback(
    (ms: number): number | null => handle.timeToXFree(ms),
    [handle],
  )

  /** Trades as boxes, in market units. Projected to pixels at paint time. */
  const boxes = useMemo(() => trades.map(positionBox), [trades])

  // The last painted geometry, kept so a click can be tested against exactly
  // what is on screen rather than against a fresh projection that a pan in
  // flight may already have invalidated.
  const projectedRef = useRef<ProjectedPosition[]>([])

  /*
   * The dismiss tabs on the backtest ranges.
   *
   * Stacked at the pane's left rather than at each band's own edge: the two
   * commonly start within a few pixels of each other, and two tabs sharing a
   * corner are two targets you cannot tell apart. Fixed, they are always in
   * the same place and always separate.
   *
   * Computed here rather than inside `draw` because their position depends on
   * nothing the chart projects -- only on which ranges exist. That keeps what
   * is clickable defined even in a frame that painted nothing.
   */
  const rangeChips = useMemo<RangeChip[]>(() => {
    if (!allowSelection) return []
    const chips: RangeChip[] = []
    if (selection) chips.push(rangeChip('selection', 'setup', 6, chipTop))
    if (testWindow) {
      chips.push(rangeChip('window', 'test window', 6, chipTop + CHIP_HEIGHT_PX + 4))
    }
    return chips
  }, [allowSelection, chipTop, selection, testWindow])

  const chipsRef = useRef<RangeChip[]>(rangeChips)
  chipsRef.current = rangeChips

  // ---- rendering -------------------------------------------------------
  const draw = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const parent = canvas.parentElement
    if (!parent) return

    const ratio = window.devicePixelRatio || 1
    const width = parent.clientWidth
    const height = parent.clientHeight
    if (width === 0 || height === 0) return

    // The backing store only. The element's size on screen is set in CSS
    // above; writing it here as well made painting the thing that decided how
    // big it was, which is how it came to be 300x150 whenever the first frame
    // never arrived.
    //
    // Whole device pixels. At a fractional ratio -- 125% display scaling, 110%
    // browser zoom -- `width * ratio` is not an integer, the assignment
    // truncated it, and the comparison never matched again, so the bitmap was
    // reallocated on every frame. The transform maps the rounding back.
    const pixelWidth = Math.round(width * ratio)
    const pixelHeight = Math.round(height * ratio)
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth
      canvas.height = pixelHeight
    }

    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0)
    ctx.clearRect(0, 0, width, height)

    // Everything is clipped to the candle area. The canvas covers the whole
    // pane, axes included, so a shelf or a Fibonacci band running to the
    // right edge crossed the price labels and struck through the dates.
    const plot = handle.plotSize?.()
    const plotWidth = plot ? Math.min(width, plot.width) : width
    const plotHeight = plot ? Math.min(height, plot.height) : height
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, plotWidth, plotHeight)
    ctx.clip()

    /*
     * And so is the canvas itself, to the same rectangle, so the axes stay
     * the chart's while a tool is held.
     *
     * A held tool hands the canvas the pointer, and the canvas covers the
     * whole pane -- its size is CSS's business, and the pane is the box CSS
     * can name. So a press on the price axis landed on the canvas, was
     * refused there as no point on the chart, and never reached the chart
     * either: the scales could not be dragged until the tool was put down.
     * A clip-path takes the axes out of where the canvas can be hit without
     * touching its size, and hides nothing, since nothing is painted there.
     * Set from the paint because the paint is what knows the plot: until a
     * first frame the canvas simply takes the whole pane, as it always did.
     */
    const clip =
      plotWidth < width || plotHeight < height
        ? `inset(0px ${width - plotWidth}px ${height - plotHeight}px 0px)`
        : ''
    if (canvas.dataset.clip !== clip) {
      canvas.dataset.clip = clip
      canvas.style.clipPath = clip
    }

    const palette = handle.palette()
    const yOf = handle.priceToY

    /*
     * What the pane can actually show, as a pair of timestamps.
     *
     * The detectors run over the whole loaded history, and on a 180-day
     * hourly ES chart that is six hundred fair value gaps. Painting all of
     * them every frame meant six hundred binary searches through the candles
     * and six hundred sets of canvas calls, almost all of it landing far
     * outside the pane. Two conversions here turn that into one integer
     * comparison apiece.
     */
    const viewFrom = handle.xToTimeFree(0)
    const viewTo = handle.xToTimeFree(width)
    const onScreen = (start: number, end: number) =>
      viewFrom == null || viewTo == null || (end >= viewFrom && start <= viewTo)

    if (ict && ictSettings.showGaps) {
      for (const gap of ict.fair_value_gaps) {
        if (!onScreen(gap.start_time, gap.end_time)) continue
        paintGap(ctx, gap, xOf, yOf, width, palette.bull, palette.bear)
      }
    }

    // The detections behind one trade, drawn whether or not the overlay for
    // that class is on -- that is the whole point of asking for them. What is
    // already on screen is not painted twice.
    if (evidence) {
      paintEvidenceWindow(ctx, evidence.window, xOf, height, palette)
      if (!ictSettings.showGaps) {
        for (const gap of evidence.gaps) {
          if (!onScreen(gap.start_time, gap.end_time)) continue
          paintGap(ctx, gap, xOf, yOf, width, palette.bull, palette.bear)
        }
      }
    }

    // Veiled last among the background layers, so it dims the detections too:
    // everything under it is out of scope, not just the candles.
    if (testWindow) {
      paintTestWindow(ctx, testWindow, xOf, width, height, chipTop - 6, palette)
    }

    if (selection) {
      paintSelection(ctx, selection, xOf, height, palette.accent)
    }

    for (const chip of rangeChips) {
      paintRangeChip(
        ctx,
        chip,
        palette,
        chip.kind === 'selection' ? palette.accent : palette.muted,
      )
    }

    // Shelves sit above the zones and below the markers: they are levels, so
    // they read as part of the background a trade is judged against rather
    // than as an annotation on top of it.
    if (ict && ictSettings.showLiquidity) {
      for (const pool of ict.liquidity_pools) {
        // A standing shelf runs to the right edge, so it is on screen
        // whenever its first pivot is behind the right edge of the pane.
        const end = pool.swept ? (pool.swept_time ?? pool.end_time) : Number.MAX_SAFE_INTEGER
        if (!onScreen(pool.start_time, end)) continue
        paintLiquidityPool(ctx, pool, xOf, yOf, width, palette)
      }
    }

    if (ict && ictSettings.showSmt) {
      for (const divergence of ict.smt_divergences) {
        if (!onScreen(divergence.start_time, divergence.end_time)) continue
        paintSmt(ctx, divergence, xOf, yOf, palette.bull, palette.bear)
      }
    }

    if (ict && ictSettings.showSwings) {
      for (const point of ict.swing_points) {
        if (!onScreen(point.time, point.time)) continue
        paintSwing(ctx, point, xOf, yOf, palette.muted)
      }
    }

    if (evidence) {
      if (!ictSettings.showSmt) {
        for (const divergence of evidence.divergences) {
          if (!onScreen(divergence.start_time, divergence.end_time)) continue
          paintSmt(ctx, divergence, xOf, yOf, palette.bull, palette.bear)
        }
      }
      if (!ictSettings.showSwings) {
        for (const point of evidence.swings) {
          if (!onScreen(point.time, point.time)) continue
          paintSwing(ctx, point, xOf, yOf, palette.muted)
        }
      }
      // The shelf a liquidity trade was taken against, and the one it aimed
      // at. Without these, selecting a trade from the sweep preset showed
      // every other detector's working and not the one that decided it.
      if (!ictSettings.showLiquidity) {
        for (const pool of evidence.pools) {
          const end = pool.swept
            ? (pool.swept_time ?? pool.end_time)
            : Number.MAX_SAFE_INTEGER
          if (!onScreen(pool.start_time, end)) continue
          paintLiquidityPool(ctx, pool, xOf, yOf, width, palette)
        }
      }
    }

    // Trades, as the long/short position tool a chart is normally marked up
    // with: entry in the middle, risk one side, reward the other, running the
    // length of the hold.
    const projected: ProjectedPosition[] = []
    const evidenceLine = (start: number, end: number, p1: number, p2: number, label: string, colour: string) => {
      const x1 = xOfDrawing(start), x2 = xOfDrawing(end), y1 = yOf(p1), y2 = yOf(p2)
      if (x1 == null || x2 == null || y1 == null || y2 == null) return
      ctx.save()
      ctx.strokeStyle = colour
      ctx.fillStyle = colour
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.moveTo(x1, y1)
      ctx.lineTo(Math.max(x1 + 2, x2), y2)
      ctx.stroke()
      ctx.font = '10px ui-monospace, monospace'
      ctx.fillText(label, x2 + 3, y2 - 4)
      ctx.restore()
    }
    for (const w of gxtSmtWitnesses ?? []) {
      const primary = symbol === gxtTradeSymbol
      if (!primary && symbol !== w.reference_symbol) continue
      evidenceLine(w.start_time, w.end_time,
        primary ? w.primary_start_price : w.reference_start_price,
        primary ? w.primary_end_price : w.reference_end_price,
        `${w.stage === 'profile' ? 'Profile' : 'Entry'} SMT · ${w.interval} · ${primary ? w.reference_symbol : gxtTradeSymbol}`, palette.accent)
    }
    if (gxtEvidence) {
      const exit = trades.find(t => t.id === selectedTradeId)?.exit_time ?? gxtEvidence.confirmed_at
      const tf = gxtEvidence.sequence_model === 'c2_continuation' ? '1H' : '4H'
      const side = gxtEvidence.direction === 'long' ? 'low' : 'high'
      evidenceLine(gxtEvidence.swept_candle_time ?? gxtEvidence.context_end, gxtEvidence.confirmed_at,
        gxtEvidence.swept_level, gxtEvidence.swept_level, `${tf} swept ${side}`, palette.text)
      evidenceLine(gxtEvidence.context_end, exit, gxtEvidence.target_price, gxtEvidence.target_price,
        gxtEvidence.target_source === 'previous_day' ? 'Previous-day target' : '4H target', palette.bull)
    }
    if (gxtEvidence && gxtEvidence.gap_bottom != null && gxtEvidence.gap_top != null) {
      // The gap becomes actionable only at confirmation. Never draw it as
      // available throughout the earlier 4H context.
      const left = xOfDrawing(gxtEvidence.confirmed_at)
      const right = xOfDrawing(trades.find(t => t.id === selectedTradeId)?.exit_time ?? gxtEvidence.confirmed_at)
      const top = yOf(gxtEvidence.gap_top)
      const bottom = yOf(gxtEvidence.gap_bottom)
      if (left != null && right != null && top != null && bottom != null) {
        ctx.save()
        ctx.fillStyle = palette.bull
        ctx.globalAlpha = 0.15
        ctx.fillRect(left, Math.min(top, bottom), Math.max(2, right - left), Math.abs(bottom - top))
        ctx.globalAlpha = 0.9
        ctx.fillStyle = palette.text
        ctx.font = '10px ui-monospace, monospace'
        ctx.fillText('GXT research confirmation gap', left, Math.min(top, bottom) - 4)
        ctx.restore()
      }
    }
    if (gxtEvidence && gxtEvidence.cisd_level != null && gxtEvidence.cisd_candle_time != null) {
      // The CISD line: from the opposite candle whose open it is to the
      // candle that closed through it, which is where the entry was taken.
      const from = xOfDrawing(gxtEvidence.cisd_candle_time)
      const to = xOfDrawing(gxtEvidence.signal_bar_time)
      const y = yOf(gxtEvidence.cisd_level)
      if (from != null && to != null && y != null) {
        ctx.save()
        ctx.strokeStyle = palette.text
        ctx.fillStyle = palette.text
        ctx.globalAlpha = 0.9
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.moveTo(from, y)
        ctx.lineTo(Math.max(to, from + 2), y)
        ctx.stroke()
        ctx.font = '10px ui-monospace, monospace'
        ctx.fillText('CISD', from, y - 4)
        ctx.restore()
      }
    }
    // The legend is the first thing a label can land on.
    const paintedLabels: LabelRect[] = legendClear
      ? [{ left: 0, top: 0, right: legendClear.right, bottom: legendClear.bottom }]
      : []
    for (const box of boxes) {
      const item = paintPosition(ctx, box, xOfDrawing, yOf, palette, {
        label: strategyLabel,
        labels: paintedLabels,
        selected: box.id === selectedTradeId,
        // With one trade picked, the rest step back rather than disappear:
        // where this trade sits among the others is part of reading it.
        dimmed: selectedTradeId != null && box.id !== selectedTradeId,
      })
      if (item) projected.push(item)
    }
    projectedRef.current = projected

    // An in-flight drag is painted in place of the stored shape, so the store
    // is written once on release rather than on every frame.
    const preview = dragRef.current?.preview ?? null
    const hoveredId = hoverRef.current?.id ?? null
    const extent: PaneExtent = { width, height }
    let offData = 0
    for (const drawing of drawings) {
      const shown = preview && preview.id === drawing.id ? preview : drawing
      const painted = paintDrawing(ctx, shown, xOfDrawing, yOf, extent, {
        selected: shown.id === selectedDrawingId,
        hovered: shown.id === hoveredId,
        background: palette.background,
        palette,
        precision,
      })
      if (!painted) offData += 1
    }

    // A drawing that cannot be placed is not painted, and until now that was
    // the whole story: it simply was not there, with nothing to say whether it
    // had been deleted, had moved, or was sitting outside the candles this
    // interval loaded. "I don't know if the line disappeared or what's going
    // on" is a fair reading of silence. Say it instead.
    if (offData > 0) {
      paintOffDataNote(ctx, offData, plotWidth, plotHeight, palette)
    }

    const gesture = pendingRef.current
    if (gesture) {
      // Where the chart puts the gesture *now*. The pixels stored with it are
      // where it was when the pointer last moved, and the chart can have
      // panned, zoomed or been resized since -- F, R, a splitter -- which left
      // the preview starting somewhere the commit would not.
      const place = (point: DrawingPoint, x: number, y: number) => ({
        x: xOfDrawing(point.time) ?? x,
        y: yOf(point.price) ?? y,
      })
      const start = place(gesture.start, gesture.startX, gesture.startY)
      const current = place(gesture.current, gesture.currentX, gesture.currentY)
      const path = gesture.path
        .map((point) => place(point, Number.NaN, Number.NaN))
        .filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y))

      // A position previews as the trade the release will place, painted by
      // the same code that paints it once placed.
      const draft =
        tool === 'long' || tool === 'short'
          ? positionDraft(tool, gesture.start, gesture.current, barSpacing(candles, interval))
          : null
      const painted =
        draft != null &&
        (tool === 'long' || tool === 'short') &&
        paintDrawing(
          ctx,
          {
            id: 'pending',
            kind: tool,
            symbol,
            color: drawingColor,
            width: drawingWidth,
            createdAt: 0,
            ...draft,
          },
          xOfDrawing,
          yOf,
          extent,
          {
            selected: false,
            hovered: false,
            background: palette.background,
            palette,
            precision,
          },
        )
      if (!painted) {
        paintPending(
          ctx,
          { ...gesture, startX: start.x, startY: start.y, currentX: current.x, currentY: current.y },
          path,
          tool,
          width,
          height,
          drawingColor,
          palette.accent,
          precision,
        )
      }
    }
    ctx.restore()
  }, [
    boxes,
    trades,
    strategyLabel,
    gxtEvidence,
    gxtSmtWitnesses,
    gxtTradeSymbol,
    candles,
    chipTop,
    legendClear,
    drawingColor,
    drawingWidth,
    drawings,
    interval,
    precision,
    symbol,
    evidence,
    handle,
    ict,
    ictSettings.showGaps,
    ictSettings.showLiquidity,
    ictSettings.showSmt,
    ictSettings.showSwings,
    selectedDrawingId,
    selectedTradeId,
    rangeChips,
    selection,
    testWindow,
    tool,
    xOf,
    xOfDrawing,
  ])

  // Redraw on pan, zoom and resize -- the chart notifies us imperatively so
  // that scrolling does not re-render the React tree, and the frame scheduler
  // collapses a burst of notifications into the one paint the screen can use.
  drawRef.current = draw
  useEffect(() => handle.subscribe(scheduleDraw), [handle, scheduleDraw])
  useEffect(() => {
    scheduleDraw()
  }, [draw, hover, scheduleDraw])

  /*
   * The wheel still zooms and scrolls the chart while a tool is held.
   *
   * Over the candles the canvas has to keep the pointer, since that is where
   * shapes are drawn, so the wheel landed on it and went nowhere: zooming in
   * to place a point precisely meant putting the tool down, zooming, and
   * picking it up again. The canvas does nothing with a wheel itself, so it
   * passes each one to the chart, and cancels it only if the chart did.
   */
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !drawingActive || !handle.forwardWheel) return
    const forward = (event: WheelEvent) => {
      if (handle.forwardWheel?.(event)) event.preventDefault()
    }
    canvas.addEventListener('wheel', forward, { passive: false })
    return () => canvas.removeEventListener('wheel', forward)
  }, [drawingActive, handle])

  /*
   * Space held with a tool armed turns a left drag into a pan (see
   * `handlePointerDown`). Typing a space into a field is left alone, and the
   * key is otherwise kept from scrolling the page or pressing a focused button.
   */
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !drawingActive) return
    const editable = (target: EventTarget | null) =>
      target instanceof HTMLElement &&
      (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
    const down = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || editable(event.target)) return
      event.preventDefault()
      if (spaceHeldRef.current) return
      spaceHeldRef.current = true
      if (!panRef.current) canvas.style.cursor = 'grab'
    }
    const up = (event: KeyboardEvent) => {
      if (event.code !== 'Space') return
      spaceHeldRef.current = false
      if (!panRef.current) canvas.style.cursor = 'crosshair'
    }
    const reset = () => {
      spaceHeldRef.current = false
      if (!panRef.current) canvas.style.cursor = 'crosshair'
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', reset)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', reset)
      reset()
    }
  }, [drawingActive])

  // ---- hit-testing -----------------------------------------------------
  const hitTestAt = useCallback(
    (x: number, y: number): DrawingHit | null => {
      if (drawings.length === 0) return null
      // The pane's size, as the painter used it, so a ray is grabbable along
      // the whole of the extension it is drawn with.
      const parent = canvasRef.current?.parentElement
      const extent: PaneExtent | undefined =
        parent && parent.clientWidth > 0 && parent.clientHeight > 0
          ? { width: parent.clientWidth, height: parent.clientHeight }
          : undefined
      const projected: ProjectedDrawing[] = []
      for (const drawing of drawings) {
        const item = projectDrawing(drawing, xOfDrawing, handle.priceToY, extent)
        if (item) projected.push(item)
      }
      return hitTestDrawings(projected, x, y, selectedDrawingId)
    },
    [drawings, handle, selectedDrawingId, xOfDrawing],
  )

  // ---- pointer handling ------------------------------------------------
  const pointAt = useCallback(
    (clientX: number, clientY: number, useSwingSnap: boolean) => {
      const canvas = canvasRef.current
      if (!canvas) return null
      const rect = canvas.getBoundingClientRect()
      // Held to the candle area. The overlay spans the axes as well, and a
      // point placed over them is painted nowhere -- the paint is clipped to
      // the plot -- so a shape dragged off the edge stops at it instead.
      const plot = handle.plotSize?.()
      const x = plot ? Math.min(Math.max(clientX - rect.left, 0), plot.width) : clientX - rect.left
      const y = plot ? Math.min(Math.max(clientY - rect.top, 0), plot.height) : clientY - rect.top
      // Every snap below is refused when it would carry the point back out of
      // the plot: zoomed in, the nearest bar to a press at the edge can be the
      // one just off screen, and a point there was never seen again.
      const within = (px: number | null, py: number | null) =>
        plot == null ||
        (px != null && py != null && px >= -0.5 && px <= plot.width + 0.5 && py >= -0.5 && py <= plot.height + 0.5)

      // `xToTime` is null everywhere past the last bar, which used to abort
      // the gesture before it started. The free conversion stays defined.
      const rawTime = handle.xToTimeFree(x)
      const rawPrice = handle.yToPrice(y)
      if (rawTime == null || rawPrice == null) return null

      // Snap only where there is a bar to snap to; keep the free timestamp
      // outside the data so the point stays under the cursor.
      let time = snapWithinBars(candles, rawTime) ?? rawTime
      if (!within(handle.timeToXFree(time), y)) time = rawTime
      let price = rawPrice

      // The magnet: pull the price onto the nearest of the bar's own four
      // levels. Applied before the swing snap, which is the stronger claim --
      // a swing point is a specific bar *and* a specific price, so when one is
      // in range it should win outright rather than be nudged off its level.
      //
      // A weak magnet: it takes the price only when the pointer is already
      // within reach of the level. Pulling unconditionally pinned an end being
      // dragged to the bar's high or low whenever the pointer went beyond
      // them, and flicked it between the four levels on the way -- an end that
      // did not follow the hand. Close to a level it still lands exactly on
      // it, which is what the magnet is for.
      if (magnet) {
        const level = magnetPrice(candles, time, price)
        const levelY = level == null ? null : handle.priceToY(level)
        if (
          level != null &&
          levelY != null &&
          Math.abs(levelY - y) <= MAGNET_RADIUS_PX &&
          within(x, levelY)
        ) {
          price = level
        }
      }

      // Snapping to a swing point is what makes "connect these two highs"
      // land exactly on the highs instead of near them.
      // Only snap to markers the chart is actually showing. Detectors run on
      // every bar whether or not their overlay is on, so with swings hidden
      // this pulled endpoints up to 14px towards targets the user could not
      // see -- indistinguishable from the tool being inaccurate.
      if (useSwingSnap && ictSettings.showSwings && ict?.swing_points.length) {
        const snapped = findSnapTarget(ict.swing_points, x, y, xOf, handle.priceToY)
        if (snapped && within(xOf(snapped.time), handle.priceToY(snapped.price))) {
          time = snapped.time
          price = snapped.price
        }
      }

      return {
        point: { time, price },
        raw: { time: rawTime, price: rawPrice },
        x,
        y,
      }
    },
    [candles, handle, ict, ictSettings.showSwings, magnet, xOf],
  )

  /**
   * A note's anchor moved so its whole plate fits inside the plot.
   *
   * The plate runs right and up from the anchor, so an anchor kept inside the
   * plot was not enough: at the right edge only the "N" of "Note" showed, and
   * at the top the words were cut through.
   */
  const fitNote = useCallback(
    (at: DrawingPoint, text: string): DrawingPoint => {
      const plot = handle.plotSize?.()
      const x = handle.timeToXFree(at.time)
      const y = handle.priceToY(at.price)
      if (!plot || x == null || y == null) return at

      const plate = Math.max(1, text.length) * TEXT_CHAR_PX + 8
      const maxX = plot.width - plate - 2
      const minY = TEXT_LINE_PX + 2
      const fitX = Math.max(6, Math.min(maxX, x))
      const fitY = Math.max(minY, Math.min(plot.height - 6, y))
      if (fitX === x && fitY === y) return at

      return {
        time: fitX === x ? at.time : (handle.xToTimeFree(fitX) ?? at.time),
        price: fitY === y ? at.price : (handle.yToPrice(fitY) ?? at.price),
      }
    },
    [handle],
  )

  /**
   * Editing existing drawings, driven from the parent element.
   *
   * The overlay canvas stays transparent to the pointer while no tool is
   * held, so the chart keeps its pan, zoom and wheel exactly as before. That
   * means the press has to be intercepted on the way *down* to the chart --
   * hence the capture phase, which runs on this element before the chart's
   * own listeners run on its children.
   *
   * The chart binds `mousedown` and `touchstart` rather than `pointerdown`,
   * so cancelling the pointer event is not enough on its own: those two are
   * suppressed separately for as long as a drag is in progress.
   */
  useEffect(() => {
    const canvas = canvasRef.current
    const parent = canvas?.parentElement
    if (!canvas || !parent) return

    if (drawingActive) {
      // A tool is held. The canvas owns the pointer and shows its own cursor,
      // and a hover highlight would only compete with the shape being drawn.
      updateHover(null)
      parent.style.cursor = ''
      return
    }

    // The axes belong to the chart: a press there drags the scale, and a
    // drawing clipped out of sight under them is not something to grab.
    const insidePlot = (x: number, y: number) => {
      const plot = handle.plotSize?.()
      return !plot || (x <= plot.width && y <= plot.height)
    }

    const locate = (event: PointerEvent): DrawingHit | null => {
      const rect = canvas.getBoundingClientRect()
      const x = event.clientX - rect.left
      const y = event.clientY - rect.top
      return insidePlot(x, y) ? hitTestAt(x, y) : null
    }

    const offsetOf = (event: PointerEvent) => {
      const rect = canvas.getBoundingClientRect()
      return { x: event.clientX - rect.left, y: event.clientY - rect.top }
    }

    const handleMove = (event: PointerEvent) => {
      if (dragRef.current) return
      const hit = locate(event)
      if (hitKey(hit) !== hitKey(hoverRef.current)) updateHover(hit)

      // A trade is clickable but not draggable, so it only wants a cursor.
      // Set here rather than through state: a hover that changes nothing
      // React renders should not cost a render.
      if (!hit) {
        const { x, y } = offsetOf(event)
        const clickable =
          hitTestChips(chipsRef.current, x, y) != null ||
          hitTestPositions(projectedRef.current, x, y) != null
        parent.style.cursor = clickable ? 'pointer' : ''
      }
    }

    const handleLeave = () => {
      if (dragRef.current || !hoverRef.current) return
      updateHover(null)
    }

    const handleDown = (event: PointerEvent) => {
      if (event.button !== 0) return
      // The legend and a drawing's toolbar float in this same element. A press
      // anywhere on them -- a badge, the toolbar's label, the gap between two
      // swatches -- is not a press on the chart, and must not deselect the
      // drawing or the trade underneath.
      if (
        event.target instanceof Element &&
        event.target.closest(
          'button, a, input, textarea, select, [role="toolbar"], .chart-legend',
        )
      ) {
        return
      }
      releaseTypingFocus()

      // A range tab is tested before anything else on the surface. It is
      // small, deliberately placed, and the only way to take a band off the
      // chart by pointer -- losing it to a drawing that happens to lie under
      // the corner would put the user straight back where they started.
      const rect = canvas.getBoundingClientRect()
      if (!insidePlot(event.clientX - rect.left, event.clientY - rect.top)) return
      const chip = hitTestChips(
        chipsRef.current,
        event.clientX - rect.left,
        event.clientY - rect.top,
      )
      if (chip) {
        event.preventDefault()
        event.stopPropagation()
        if (chip.kind === 'selection') onSelectionChange(null)
        else onTestWindowChange(null)
        return
      }

      // Re-tested rather than read from the last hover, because a touch
      // arrives with no hover behind it.
      const hit = locate(event)
      onSelectDrawing(hit?.id ?? null)

      if (!hit) {
        // Nothing to grab. Remember where the press landed and what was under
        // it; `handleUp` decides whether that turns out to be a click.
        const { x, y } = offsetOf(event)
        pressRef.current = { x, y, tradeId: hitTestPositions(projectedRef.current, x, y) }
        return
      }
      pressRef.current = null

      const target = drawings.find((drawing) => drawing.id === hit.id)
      const resolved = pointAt(event.clientX, event.clientY, false)
      if (!target || !resolved) return

      event.preventDefault()
      suppressRef.current = true
      updateHover(hit)
      updateDrag({
        hit,
        original: target,
        preview: target,
        origin: resolved.raw,
        startX: resolved.x,
        startY: resolved.y,
        moved: false,
      })
    }

    /**
     * A press that never travelled is a click: it selects the trade under it,
     * or clears the selection when there was none. A press that panned the
     * chart selects nothing, which is what keeps the two gestures apart.
     */
    const handleUp = (event: PointerEvent) => {
      const press = pressRef.current
      pressRef.current = null
      if (!press) return

      const { x, y } = offsetOf(event)
      if (Math.abs(x - press.x) > MIN_DRAG_PX || Math.abs(y - press.y) > MIN_DRAG_PX) return
      onSelectTrade(press.tradeId)
    }

    const suppress = (event: Event) => {
      if (!suppressRef.current) return
      event.stopPropagation()
      event.preventDefault()
    }

    parent.addEventListener('pointermove', handleMove)
    parent.addEventListener('pointerleave', handleLeave)
    parent.addEventListener('pointerdown', handleDown, { capture: true })
    // At the window, so a press released off the pane still resolves rather
    // than leaving a stale candidate behind.
    window.addEventListener('pointerup', handleUp)
    parent.addEventListener('mousedown', suppress, { capture: true })
    parent.addEventListener('touchstart', suppress, { capture: true, passive: false })

    return () => {
      parent.removeEventListener('pointermove', handleMove)
      parent.removeEventListener('pointerleave', handleLeave)
      parent.removeEventListener('pointerdown', handleDown, { capture: true })
      window.removeEventListener('pointerup', handleUp)
      parent.removeEventListener('mousedown', suppress, { capture: true })
      parent.removeEventListener('touchstart', suppress, { capture: true })
      parent.style.cursor = ''
      pressRef.current = null
    }
  }, [
    drawingActive,
    drawings,
    hitTestAt,
    onSelectDrawing,
    onSelectTrade,
    onSelectionChange,
    onTestWindowChange,
    pointAt,
    updateDrag,
    updateHover,
  ])

  /**
   * A drag continues at the window, so it survives the pointer leaving the
   * pane and does not depend on any element having captured it. Registered
   * once and inert unless a drag is actually running.
   */
  useEffect(() => {
    const move = (event: PointerEvent) => {
      const active = dragRef.current
      if (!active) return
      const resolved = pointAt(event.clientX, event.clientY, snapToSwings)
      if (!resolved) return

      // Moving the whole shape follows the raw pointer, so it does not jump
      // between bars under the hand. A grabbed endpoint snaps, because that
      // is the case where landing exactly on a high is the entire point.
      // The move is counted in bars, not milliseconds, so a point across a
      // session gap travels as far on screen as the one under the pointer.
      const moved =
        active.hit.part === 'body'
          ? translateDrawing(
              active.original,
              shiftByBars(candlesRef.current, active.origin.time, resolved.raw.time),
              resolved.raw.price - active.origin.price,
            )
          : resizeDrawing(
              active.original,
              active.hit,
              resolved.point,
              barSpacing(candlesRef.current, intervalRef.current),
            )
      const preview =
        moved.kind === 'text' ? { ...moved, at: fitNote(moved.at, moved.text) } : moved

      updateDrag({
        ...active,
        preview,
        moved:
          active.moved ||
          Math.abs(resolved.x - active.startX) > MIN_DRAG_PX ||
          Math.abs(resolved.y - active.startY) > MIN_DRAG_PX,
      })
    }

    const finish = () => {
      const active = dragRef.current
      suppressRef.current = false
      if (!active) return
      updateDrag(null)
      // A press that never moved is a plain click. The shape is already
      // selected, and writing it back unchanged would spend an undo step on
      // nothing.
      if (!active.moved) return
      // Dragging a corner past its opposite collapses the shape exactly as a
      // degenerate first drag does, and with the same result: something
      // stored, selectable and invisible. Refuse the write and leave the
      // drawing as it was, which is still on screen to try again from.
      const shape = active.preview
      if (hasTwoPoints(shape) && !isVisiblySized(shape.kind, shape.from, shape.to)) {
        return
      }
      onUpdateDrawing(active.original.id, shape)
    }

    // A cancelled pointer is an interruption, not a release -- the rule a new
    // shape already follows. Finishing here wrote the drawing wherever a touch
    // happened to be when the browser took it over for a scroll.
    const abandon = () => {
      suppressRef.current = false
      if (dragRef.current) updateDrag(null)
    }

    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', abandon)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', abandon)
    }
  }, [candles, fitNote, onUpdateDrawing, pointAt, snapToSwings, updateDrag])

  /*
   * A drag holds a copy of the drawing as it was when grabbed, and writes the
   * whole of it back on release. If the stored drawing changes in between --
   * Ctrl+Z pressed with the button still down, a Delete -- that copy is
   * stale, and writing it back undid the undo: the colour it had just taken
   * away came back, and the redo step was thrown out with it. The store is
   * the truth, so a drag whose drawing has moved on under it is dropped.
   */
  useEffect(() => {
    const active = dragRef.current
    if (!active) return
    const stored = drawings.find((drawing) => drawing.id === active.original.id)
    if (stored === active.original) return
    suppressRef.current = false
    updateDrag(null)
  }, [drawings, updateDrag])

  /**
   * Cursor feedback lives on the parent rather than the canvas: the canvas is
   * transparent to the pointer here, and an element that cannot be hit cannot
   * set a cursor. The chart leaves its own price pane at `auto`, so this
   * cascades through cleanly.
   */
  useEffect(() => {
    const parent = canvasRef.current?.parentElement
    if (!parent || drawingActive) return
    parent.style.cursor = cursorFor(drag, hover)
  }, [drag, drawingActive, hover])

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingActive) return
    // Panning with a tool held: the middle button, or the left with Space
    // down. The canvas has the pointer while a tool is armed, so the chart
    // could not be dragged at all -- the view had to be set up before picking
    // the tool, and re-picked after every pan. Plain drags stay with the tool:
    // they draw. An armed first point survives the pan, so the second can be
    // placed somewhere that was off screen.
    if (event.button === 1 || (event.button === 0 && spaceHeldRef.current)) {
      if (!handle.panBy) return
      event.preventDefault()
      event.currentTarget.setPointerCapture(event.pointerId)
      panRef.current = { pointerId: event.pointerId, lastX: event.clientX }
      event.currentTarget.style.cursor = 'grabbing'
      return
    }
    if (event.button !== 0) return
    // A press on an axis is not a point on the chart. With a tool held the
    // overlay takes the whole pane, axes included, and a level begun there
    // was stored below the candles where nothing draws it.
    const plot = handle.plotSize?.()
    if (plot) {
      const rect = event.currentTarget.getBoundingClientRect()
      if (event.clientX - rect.left > plot.width || event.clientY - rect.top > plot.height) {
        return
      }
    }

    // Not yet: the bars on screen are still the last interval's.
    if (isRangeTool(tool) && !rangesReady) return
    releaseTypingFocus()

    // A range is made of bars, not of shapes, so it never snaps to a swing
    // point -- that would move the window off the candles it names.
    const resolved = pointAt(event.clientX, event.clientY, !isRangeTool(tool) && snapToSwings)
    if (!resolved) return

    // Already armed: this press is the *second* click of a two-click
    // placement, so the gesture already holds the first point and must be
    // left alone for the release to commit it -- marked as pressed here, on
    // the candles, which is what entitles that release to.
    const armed = pendingRef.current
    if (armed?.armed) {
      updatePending({ ...armed, confirmed: true })
      return
    }

    event.currentTarget.setPointerCapture(event.pointerId)
    updatePending({
      start: resolved.point,
      current: resolved.point,
      startX: resolved.x,
      startY: resolved.y,
      currentX: resolved.x,
      currentY: resolved.y,
      moved: false,
      armed: false,
      path: isPathTool(tool) ? [resolved.point] : [],
      pathX: resolved.x,
      pathY: resolved.y,
    })
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const pan = panRef.current
    if (pan && pan.pointerId === event.pointerId) {
      handle.panBy?.(event.clientX - pan.lastX)
      pan.lastX = event.clientX
      return
    }
    const gesture = pendingRef.current
    if (!gesture) return
    const resolved = pointAt(event.clientX, event.clientY, !isRangeTool(tool) && snapToSwings)
    if (!resolved) return

    // The brush records where the pointer has been, not where it started.
    // Points closer together than a few pixels add nothing a reader can see
    // and cost storage on every one of them.
    const stepped =
      isPathTool(tool) &&
      Math.hypot(resolved.x - gesture.pathX, resolved.y - gesture.pathY) >=
        BRUSH_MIN_STEP_PX

    updatePending({
      ...gesture,
      current: resolved.point,
      currentX: resolved.x,
      currentY: resolved.y,
      moved:
        gesture.moved ||
        Math.abs(resolved.x - gesture.startX) > MIN_DRAG_PX ||
        Math.abs(resolved.y - gesture.startY) > MIN_DRAG_PX,
      path: stepped ? [...gesture.path, resolved.point] : gesture.path,
      pathX: stepped ? resolved.x : gesture.pathX,
      pathY: stepped ? resolved.y : gesture.pathY,
    })
  }

  const handlePointerCancel = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    if (panRef.current && panRef.current.pointerId === event.pointerId) {
      panRef.current = null
      event.currentTarget.style.cursor = spaceHeldRef.current ? 'grab' : 'crosshair'
      return
    }
    if (!pendingRef.current) return
    updatePending(null)
    onGestureComplete(false)
  }

  const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    if (panRef.current && panRef.current.pointerId === event.pointerId) {
      panRef.current = null
      event.currentTarget.style.cursor = spaceHeldRef.current ? 'grab' : 'crosshair'
      return
    }
    // Only the button that places points can finish a shape. A right-click
    // while one is armed is for the menu, and it used to drop the second
    // point wherever the menu was opened.
    if (event.button !== 0) return

    const gesture = pendingRef.current
    if (!gesture) return
    // An armed shape is finished by a click on the candles, not by any
    // release: one that follows a press refused over an axis stays armed.
    if (gesture.armed && !gesture.confirmed) return

    // A click without a drag on a two-point shape arms it rather than
    // discarding it: the first point is placed and the next click finishes
    // the shape. A point tool is exempt -- it has one coordinate, so pressing
    // and releasing in place *is* the whole gesture -- and so are the range
    // tools, which name a span of bars and are only ever swept.
    if (
      !gesture.moved &&
      !gesture.armed &&
      !isPointTool(tool) &&
      !isRangeTool(tool) &&
      !isPathTool(tool)
    ) {
      updatePending({ ...gesture, armed: true })
      return
    }

    updatePending(null)

    if (tool === 'horizontal') {
      onCreateDrawing({
        kind: 'horizontal',
        symbol,
        color: drawingColor,
        width: drawingWidth,
        price: gesture.current.price,
      })
    } else if (tool === 'vertical') {
      onCreateDrawing({
        kind: 'vertical',
        symbol,
        color: drawingColor,
        width: drawingWidth,
        time: gesture.current.time,
      })
    } else if (tool === 'horizontal_ray') {
      onCreateDrawing({
        kind: 'horizontal_ray',
        symbol,
        color: drawingColor,
        width: drawingWidth,
        from: gesture.current,
      })
    } else if (tool === 'text') {
      onCreateDrawing({
        kind: 'text',
        symbol,
        color: drawingColor,
        width: drawingWidth,
        at: fitNote(gesture.current, DEFAULT_NOTE),
        text: DEFAULT_NOTE,
      })
    } else if (isRangeTool(tool)) {
      // A range has to be made of real bars, so a drag that runs off the end
      // of the data is pulled back to the edge candle rather than covering
      // empty space. Drawings keep their free coordinates; these do not.
      const start = nearestBarTime(
        candles,
        Math.min(gesture.start.time, gesture.current.time),
      )
      const end = nearestBarTime(
        candles,
        Math.max(gesture.start.time, gesture.current.time),
      )
      // A range narrower than one bar names nothing, so it is dropped -- and
      // the tool stays held, because the user was mid-gesture rather than
      // finished.
      if (start == null || end == null || start === end) {
        onGestureComplete(false)
        return
      }
      if (tool === 'select') {
        onSelectionChange({
          symbol,
          start_time: start,
          end_time: end,
          source_interval: interval,
        })
      } else {
        onTestWindowChange({ start_time: start, end_time: end })
      }
    } else if (tool === 'brush') {
      // Two points is the least that can be a line. One is a press that never
      // moved, which is a mis-click rather than a stroke -- and the tool stays
      // held, so trying again costs nothing.
      if (gesture.path.length < 2) {
        onGestureComplete(false)
        return
      }
      onCreateDrawing({
        kind: 'brush',
        symbol,
        color: drawingColor,
        width: drawingWidth,
        points: gesture.path,
      })
      onGestureComplete(true)
      return
    } else if (tool === 'long' || tool === 'short') {
      // The drag is entry to stop, because risk is the number a trader
      // decides; the target follows from it as a multiple. A drag with no
      // height sets no risk, which would make the reward-to-risk undefined.
      // Worked out by the same function the preview was painted from, so
      // what is placed is what was shown.
      const draft = positionDraft(
        tool,
        gesture.start,
        gesture.current,
        barSpacing(candles, interval),
      )
      if (!draft) {
        onGestureComplete(false)
        return
      }
      onCreateDrawing({
        kind: tool,
        symbol,
        color: drawingColor,
        width: drawingWidth,
        ...draft,
      })
      onGestureComplete(true)
      return
    } else if (
      tool === 'trendline' ||
      tool === 'rectangle' ||
      tool === 'ray' ||
      tool === 'arrow' ||
      tool === 'fib'
    ) {
      // Measured on the *snapped* endpoints, not on the raw pointer path.
      // `moved` above is a pixel test taken before snapping, and snapping can
      // pull two distinct positions onto one market point -- the bar snap
      // always, the swing snap within 14px, which is more than three times
      // the drag threshold. The shape was then stored with `from === to`: it
      // painted nothing, yet stayed selected, clickable and listed, which is
      // exactly "the zone is not showing, but I can delete it".
      if (!isVisiblySized(tool, gesture.start, gesture.current)) {
        onGestureComplete(false)
        return
      }
      onCreateDrawing({
        kind: tool,
        symbol,
        color: drawingColor,
        width: drawingWidth,
        from: gesture.start,
        to: gesture.current,
      })
      onGestureComplete(true)
      return
    }

    onGestureComplete(true)
  }

  // ---- escape ----------------------------------------------------------
  // Abandoning a gesture has to work while the button is still down, which is
  // the whole reason a mis-click is now recoverable. Listening in the capture
  // phase and stopping the event keeps the window-level shortcuts from also
  // reacting to the same keystroke.
  useEffect(() => {
    if (!pending && !drag) return

    const cancel = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      updatePending(null)
      updateDrag(null)
      onGestureComplete(false)
    }

    window.addEventListener('keydown', cancel, { capture: true })
    return () => window.removeEventListener('keydown', cancel, { capture: true })
  }, [drag, onGestureComplete, pending, updateDrag, updatePending])

  return (
    <canvas
      ref={canvasRef}
      // A drawing layer, with nothing a screen reader could read off it: the
      // pane around it carries the text (what is charted, the last price, where
      // the trades are listed), and the shapes are the user's own marks.
      aria-hidden="true"
      // `h-full w-full` rather than `inset-0` alone. A canvas is a *replaced*
      // element, so with `width: auto` it keeps its intrinsic 300x150 and the
      // `right`/`bottom` offsets are dropped instead of stretching it (CSS 2.1
      // 10.3.8) -- the rule that makes `inset-0` work for a div does not apply
      // here. The box only ever reached pane size as a side effect of `draw`
      // assigning `style.width`, and `draw` runs from a `requestAnimationFrame`
      // callback, which a tab the compositor is not drawing never runs. Load
      // the app in a background tab and the overlay stayed 300x150 in the
      // top-left corner: the tools answered the pointer inside that square and
      // nowhere else, so a drag anywhere over the candles panned the chart
      // instead of drawing a line, an arrow or a zone. How big the element is
      // is CSS's business, so it is stated in CSS and no longer depends on a
      // frame ever being painted.
      className="absolute inset-0 z-10 h-full w-full"
      style={{
        // Only a held tool takes the pointer. Everything else -- selecting,
        // moving and reshaping -- is intercepted on the parent, which leaves
        // the chart's pan, zoom and wheel untouched even over a drawing.
        pointerEvents: drawingActive ? 'auto' : 'none',
        cursor: drawingActive ? 'crosshair' : 'default',
        // A held tool keeps the touch: otherwise the browser takes a finger
        // drag over as a scroll, cancels the pointer, and the shape is lost.
        touchAction: drawingActive ? 'none' : undefined,
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      // A cancelled pointer -- the browser taking over for a scroll or a
      // system gesture -- is an interruption, not a release. Running the
      // commit path on it placed a shape the user never finished drawing.
      onPointerCancel={handlePointerCancel}
    />
  )
}

/**
 * What the pointer looks like tells you what the next press will do: a corner
 * can be grabbed, a body can be moved, and anywhere else the chart pans.
 * Empty string rather than `default`, so the chart keeps its own cursor.
 */
function cursorFor(drag: ActiveDrag | null, hover: DrawingHit | null): string {
  if (drag) return drag.hit.part === 'point' ? 'grabbing' : 'move'
  if (hover) return hover.part === 'point' ? 'grab' : 'move'
  return ''
}

// --------------------------------------------------------------------------
// Painters
// --------------------------------------------------------------------------
type XConverter = (ms: number) => number | null
type YConverter = (price: number) => number | null

function paintGap(
  ctx: CanvasRenderingContext2D,
  gap: FairValueGap,
  xOf: XConverter,
  yOf: YConverter,
  width: number,
  bull: string,
  bear: string,
) {
  const top = yOf(gap.top)
  const bottom = yOf(gap.bottom)
  if (top == null || bottom == null) return

  const left = xOf(gap.start_time)
  if (left == null) return
  // An unfilled gap is still live, so its zone runs to the right edge.
  const right = gap.filled ? (xOf(gap.end_time) ?? width) : width

  const colour = gap.direction === 'bullish' ? bull : bear
  const height = Math.max(1, bottom - top)

  ctx.save()
  // Mitigated gaps fade: they have already done their job.
  ctx.globalAlpha = gap.filled ? 0.07 : gap.mitigated ? 0.12 : 0.2
  ctx.fillStyle = colour
  ctx.fillRect(left, top, Math.max(1, right - left), height)

  ctx.globalAlpha = gap.filled ? 0.2 : 0.5
  ctx.strokeStyle = colour
  ctx.lineWidth = 1
  ctx.setLineDash(gap.filled ? [3, 3] : [])
  ctx.strokeRect(left + 0.5, top + 0.5, Math.max(1, right - left) - 1, height - 1)
  ctx.restore()
}

/**
 * A range's tab: what it is, and a cross that removes it.
 *
 * Drawn on the canvas rather than as a DOM button because it has to sit in
 * the chart's own coordinate space over the candles, and because everything
 * else on this surface is already painted here -- a floating element would be
 * a second layer to keep in step with the first.
 */
function paintRangeChip(
  ctx: CanvasRenderingContext2D,
  chip: RangeChip,
  palette: ChartPalette,
  accent: string,
) {
  ctx.save()

  ctx.globalAlpha = 0.88
  ctx.fillStyle = palette.background
  ctx.fillRect(chip.x, chip.y, chip.width, chip.height)

  ctx.globalAlpha = 0.75
  ctx.strokeStyle = accent
  ctx.lineWidth = 1
  ctx.strokeRect(chip.x + 0.5, chip.y + 0.5, chip.width - 1, chip.height - 1)

  ctx.globalAlpha = 0.95
  ctx.fillStyle = palette.text
  ctx.font = '9px ui-monospace, monospace'
  ctx.textBaseline = 'middle'
  ctx.fillText(chip.label, chip.x + 5, chip.y + chip.height / 2)

  // The cross, drawn as two strokes rather than as a glyph so it lands on
  // exact pixels at any device ratio.
  const crossX = chip.x + chip.width - 9
  const middle = chip.y + chip.height / 2
  ctx.strokeStyle = palette.text
  ctx.lineWidth = 1.2
  ctx.beginPath()
  ctx.moveTo(crossX - 3, middle - 3)
  ctx.lineTo(crossX + 3, middle + 3)
  ctx.moveTo(crossX + 3, middle - 3)
  ctx.lineTo(crossX - 3, middle + 3)
  ctx.stroke()

  ctx.restore()
}

function paintSelection(
  ctx: CanvasRenderingContext2D,
  selection: SelectionRange,
  xOf: XConverter,
  height: number,
  accent: string,
) {
  const left = xOf(selection.start_time)
  const right = xOf(selection.end_time)
  if (left == null || right == null) return

  const x = Math.min(left, right)
  const span = Math.max(2, Math.abs(right - left))

  ctx.save()
  ctx.globalAlpha = 0.14
  ctx.fillStyle = accent
  ctx.fillRect(x, 0, span, height)

  ctx.globalAlpha = 0.9
  ctx.strokeStyle = accent
  ctx.lineWidth = 1.5
  ctx.beginPath()
  ctx.moveTo(x + 0.5, 0)
  ctx.lineTo(x + 0.5, height)
  ctx.moveTo(x + span - 0.5, 0)
  ctx.lineTo(x + span - 0.5, height)
  ctx.stroke()
  ctx.restore()
}

/**
 * The stretch of history the backtest is not allowed to search.
 *
 * Drawn as a veil over everything outside the window rather than by hiding
 * the bars: Miles was explicit that narrowing the test must not take candles
 * off the chart -- the context either side of a run is how you tell whether
 * the run was asking a sensible question. Veiled, those bars are still there
 * to read, and visibly out of scope.
 */
function paintTestWindow(
  ctx: CanvasRenderingContext2D,
  window: TimeWindow,
  xOf: XConverter,
  width: number,
  height: number,
  labelTop: number,
  palette: ChartPalette,
) {
  const left = xOf(window.start_time)
  const right = xOf(window.end_time)
  if (left == null || right == null) return

  const start = Math.min(left, right)
  const end = Math.max(left, right)

  ctx.save()
  ctx.fillStyle = palette.background
  ctx.globalAlpha = 0.62
  if (start > 0) ctx.fillRect(0, 0, start, height)
  if (end < width) ctx.fillRect(end, 0, width - end, height)

  ctx.globalAlpha = 0.9
  ctx.strokeStyle = palette.muted
  ctx.lineWidth = 1
  ctx.setLineDash([4, 3])
  ctx.beginPath()
  ctx.moveTo(start + 0.5, 0)
  ctx.lineTo(start + 0.5, height)
  ctx.moveTo(end - 0.5, 0)
  ctx.lineTo(end - 0.5, height)
  ctx.stroke()

  ctx.setLineDash([])
  ctx.globalAlpha = 0.75
  ctx.fillStyle = palette.text
  ctx.font = '9px ui-monospace, monospace'
  ctx.textBaseline = 'top'
  ctx.fillText('test window', start + 4, labelTop + 4)
  ctx.restore()
}

/** A faint bracket over the bars a selected trade is being explained from. */
function paintEvidenceWindow(
  ctx: CanvasRenderingContext2D,
  window: TimeWindow,
  xOf: XConverter,
  height: number,
  palette: ChartPalette,
) {
  const left = xOf(window.start_time)
  const right = xOf(window.end_time)
  if (left == null || right == null) return

  const start = Math.min(left, right)
  const span = Math.max(2, Math.abs(right - left))

  ctx.save()
  ctx.globalAlpha = 0.08
  ctx.fillStyle = palette.accent
  ctx.fillRect(start, 0, span, height)
  ctx.restore()
}

interface PositionStyle {
  label?: string
  selected: boolean
  dimmed: boolean
  /**
   * The rectangles of the labels painted so far in this frame. A label that
   * would land on one of them is left out; the selected trade's never is.
   */
  labels?: LabelRect[]
}

interface LabelRect {
  left: number
  right: number
  top: number
  bottom: number
}

/**
 * One trade, as the position tool it would have been drawn with by hand.
 *
 * Reward above the entry and risk below it (mirrored for a short), the box
 * running from entry to exit so its width *is* the holding period. The
 * outcome is written on it rather than left to colour alone, because green
 * and red are the two colours a candle chart has already spent.
 */
function paintPosition(
  ctx: CanvasRenderingContext2D,
  box: PositionBox,
  xOf: XConverter,
  yOf: YConverter,
  palette: ChartPalette,
  { selected, dimmed, label: strategyLabel, labels }: PositionStyle,
): ProjectedPosition | null {
  const x1 = xOf(box.from)
  const x2 = xOf(box.to)
  const entryY = yOf(box.entry)
  const stopY = yOf(box.stop)
  const targetY = yOf(box.target)
  if (x1 == null || x2 == null || entryY == null || stopY == null || targetY == null) {
    return null
  }

  const left = Math.min(x1, x2)
  const span = Math.max(MIN_POSITION_WIDTH_PX, Math.abs(x2 - x1))
  const right = left + span

  const rewardTop = Math.min(entryY, targetY)
  const rewardHeight = Math.max(1, Math.abs(targetY - entryY))
  const riskTop = Math.min(entryY, stopY)
  const riskHeight = Math.max(1, Math.abs(stopY - entryY))

  ctx.save()

  const base = selected ? 0.26 : dimmed ? 0.07 : 0.16
  ctx.globalAlpha = base
  ctx.fillStyle = palette.bull
  ctx.fillRect(left, rewardTop, span, rewardHeight)
  ctx.fillStyle = palette.bear
  ctx.fillRect(left, riskTop, span, riskHeight)

  ctx.globalAlpha = dimmed ? 0.35 : 0.85
  ctx.lineWidth = selected ? 1.6 : 1
  ctx.strokeStyle = palette.bull
  ctx.strokeRect(left + 0.5, rewardTop + 0.5, span - 1, rewardHeight - 1)
  ctx.strokeStyle = palette.bear
  ctx.strokeRect(left + 0.5, riskTop + 0.5, span - 1, riskHeight - 1)

  // The entry runs the full width of the box: it is the one price the trade
  // was actually opened at, and every other line is measured from it.
  ctx.globalAlpha = dimmed ? 0.5 : 1
  ctx.strokeStyle = palette.text
  ctx.lineWidth = selected ? 2 : 1.2
  ctx.beginPath()
  ctx.moveTo(left, entryY + 0.5)
  ctx.lineTo(right, entryY + 0.5)
  ctx.stroke()

  // Where it actually closed, which is only the stop or the target when the
  // trade ran to one of them.
  const exitY = yOf(box.exit)
  if (exitY != null) {
    ctx.fillStyle = box.won ? palette.bull : palette.bear
    ctx.beginPath()
    ctx.arc(right, exitY, selected ? 3.5 : 2.5, 0, Math.PI * 2)
    ctx.fill()
  }

  if (!dimmed) {
    const sign = box.netReturn >= 0 ? '+' : ''
    const label = `${strategyLabel ? strategyLabel + ' ' : ''}#${box.tradeNumber} ${box.isLong ? 'Long' : 'Short'} ${sign}${box.netReturn.toFixed(2)}%`
    ctx.globalAlpha = 0.95
    ctx.font = selected
      ? '600 10px ui-monospace, monospace'
      : '9px ui-monospace, monospace'
    ctx.textBaseline = 'bottom'
    ctx.fillStyle = palette.text
    // Each label is painted at its own box's corner, and on a chart with many
    // trades neighbours print over each other ("#21 Long +0.49%" over "#23
    // Long +0.52%") until neither can be read (BUG-015, 26 Nov bug hunt). One
    // that would land on a label already painted is left out -- picking its
    // trade puts the whole text back, since the selected one is never skipped.
    const baseline = Math.min(rewardTop, riskTop) - 3
    const rect: LabelRect = {
      left,
      right: left + ctx.measureText(label).width,
      top: baseline - (selected ? 10 : 9),
      bottom: baseline,
    }
    const collides = labels?.some(
      (other) =>
        rect.left < other.right &&
        rect.right > other.left &&
        rect.top < other.bottom &&
        rect.bottom > other.top,
    )
    if (selected || !collides) {
      ctx.fillText(label, left, baseline)
      labels?.push(rect)
    }
  }

  ctx.restore()

  return {
    id: box.id,
    left,
    right,
    top: Math.min(rewardTop, riskTop),
    bottom: Math.max(rewardTop + rewardHeight, riskTop + riskHeight),
  }
}

function paintSmt(
  ctx: CanvasRenderingContext2D,
  divergence: IctAnalysis['smt_divergences'][number],
  xOf: XConverter,
  yOf: YConverter,
  bull: string,
  bear: string,
) {
  const x1 = xOf(divergence.start_time)
  const x2 = xOf(divergence.end_time)
  const y1 = yOf(divergence.primary_start_price)
  const y2 = yOf(divergence.primary_end_price)
  if (x1 == null || x2 == null || y1 == null || y2 == null) return

  const colour = divergence.bias === 'bullish' ? bull : bear

  ctx.save()
  ctx.strokeStyle = colour
  ctx.lineWidth = divergence.validity === 'swing_pair' ? 1.8 : 1.2
  ctx.setLineDash(divergence.validity === 'swing_pair' ? [] : [5, 3])
  ctx.globalAlpha = divergence.valid ? 0.95 : 0.45
  ctx.beginPath()
  ctx.moveTo(x1, y1)
  ctx.lineTo(x2, y2)
  ctx.stroke()

  // Endpoint dots make it obvious which two candles are being compared.
  ctx.setLineDash([])
  ctx.fillStyle = colour
  for (const [x, y] of [
    [x1, y1],
    [x2, y2],
  ]) {
    ctx.beginPath()
    ctx.arc(x, y, 2.5, 0, Math.PI * 2)
    ctx.fill()
  }

  const label = divergence.inside_fair_value_gap ? 'SMT+FVG' : 'SMT'
  ctx.font = '9px ui-monospace, monospace'
  ctx.textBaseline = 'middle'
  const offset = divergence.kind === 'high' ? -9 : 11
  ctx.fillText(label, x2 + 5, y2 + offset)
  ctx.restore()
}

/**
 * A shelf of equal highs or lows -- the level, and how many times it held.
 *
 * Drawn as a line rather than a zone even though a pool has a spread. The
 * spread is how *tight* the shelf is, which is a property of the level worth
 * knowing but not worth two pixels of chart: what a trader acts on is the one
 * price that clears it, and a band invites the eye to read the near edge as
 * the level when the far edge is the one that matters.
 *
 * A standing shelf runs to the right edge, because it is still there. A swept
 * one stops where it was taken and fades -- the orders are gone, and the only
 * reason to keep it on the chart is to see where price has already been.
 */
function paintLiquidityPool(
  ctx: CanvasRenderingContext2D,
  pool: LiquidityPool,
  xOf: XConverter,
  yOf: YConverter,
  width: number,
  palette: ChartPalette,
) {
  const y = yOf(pool.price)
  if (y == null) return

  const left = xOf(pool.start_time)
  if (left == null) return
  const right = pool.swept ? (xOf(pool.swept_time ?? pool.end_time) ?? width) : width
  if (right <= left) return

  // Highs are where a long is going and where a short is defended, so they
  // take the bearish colour and lows the bullish one -- the same convention
  // the gaps use, read from which side of price the level sits on.
  const colour = pool.kind === 'high' ? palette.bear : palette.bull

  ctx.save()
  ctx.globalAlpha = pool.swept ? 0.28 : 0.7
  ctx.strokeStyle = colour
  ctx.lineWidth = 1
  // Dashed while it stands, because it is a level price has not reached yet;
  // solid once taken, because that part is history and did happen.
  ctx.setLineDash(pool.swept ? [] : [5, 4])
  ctx.beginPath()
  ctx.moveTo(left, y + 0.5)
  ctx.lineTo(right, y + 0.5)
  ctx.stroke()
  ctx.setLineDash([])

  // A tick per pivot at the left end: how many times the level held is the
  // difference between a shelf worth targeting and a coincidence.
  ctx.globalAlpha = pool.swept ? 0.35 : 0.85
  ctx.fillStyle = colour
  for (let index = 0; index < Math.min(pool.touch_count, 5); index += 1) {
    ctx.fillRect(left + index * 4, y - 2.5, 2, 5)
  }
  ctx.restore()
}

function paintSwing(
  ctx: CanvasRenderingContext2D,
  point: SwingPoint,
  xOf: XConverter,
  yOf: YConverter,
  colour: string,
) {
  const x = xOf(point.time)
  const y = yOf(point.price)
  if (x == null || y == null) return

  const up = point.kind === 'high'
  const tip = up ? y - 6 : y + 6

  ctx.save()
  ctx.globalAlpha = 0.75
  ctx.fillStyle = colour
  ctx.beginPath()
  ctx.moveTo(x, tip)
  ctx.lineTo(x - 3.5, up ? tip - 5 : tip + 5)
  ctx.lineTo(x + 3.5, up ? tip - 5 : tip + 5)
  ctx.closePath()
  ctx.fill()
  ctx.restore()
}

/**
 * A retracement: the two swings, and the levels between them.
 *
 * The levels run to the right edge rather than stopping at the second swing,
 * because what the tool is *for* is watching price come back to one of them
 * later -- a retracement that stops where the move stopped can only describe
 * the past. The hit test extends the same way, so a level is grabbable
 * wherever it is drawn.
 */
function paintFib(
  ctx: CanvasRenderingContext2D,
  projected: ProjectedSegment,
  drawing: FibDrawing,
  width: number,
  precision: number,
) {
  const left = Math.min(projected.x1, projected.x2)
  const levels = fibLevels(drawing.from, drawing.to)

  // The move itself, faint: it is context for the levels rather than a level.
  ctx.save()
  ctx.globalAlpha = 0.35
  ctx.setLineDash([3, 3])
  ctx.beginPath()
  ctx.moveTo(projected.x1, projected.y1)
  ctx.lineTo(projected.x2, projected.y2)
  ctx.stroke()
  ctx.restore()

  ctx.save()
  ctx.font = '9px ui-monospace, monospace'
  ctx.textBaseline = 'bottom'
  for (let index = 0; index < levels.length; index += 1) {
    const { ratio } = levels[index]
    const y = projected.y2 + (projected.y1 - projected.y2) * ratio

    // The extremes are the swings themselves and are drawn solid; the
    // retracements between them are dashed, so the two read as what they are.
    ctx.globalAlpha = ratio === 0 || ratio === 1 ? 0.9 : 0.55
    ctx.setLineDash(ratio === 0 || ratio === 1 ? [] : [5, 4])
    ctx.beginPath()
    ctx.moveTo(left, y + 0.5)
    ctx.lineTo(width, y + 0.5)
    ctx.stroke()

    ctx.globalAlpha = 0.85
    ctx.fillText(
      `${ratio.toFixed(3)}  ${levels[index].price.toFixed(precision)}`,
      left + 4,
      y - 2,
    )
  }
  ctx.restore()
}

/**
 * A planned trade: reward above the entry, risk below it, or the other way up.
 *
 * Filled in two colours because the question the box answers is "how much am
 * I risking against how much am I making", and that is read from the relative
 * size of the two blocks long before any number on it is.
 */
function paintPlannedTrade(
  ctx: CanvasRenderingContext2D,
  projected: ProjectedPlannedTrade,
  drawing: PositionDrawing,
  palette: ChartPalette,
) {
  const left = Math.min(projected.x1, projected.x2)
  const right = Math.max(projected.x1, projected.x2)
  const boxWidth = Math.max(MIN_POSITION_WIDTH_PX, right - left)
  const { yEntry, yStop, yTarget } = projected

  ctx.save()

  ctx.globalAlpha = 0.16
  ctx.fillStyle = palette.bull
  ctx.fillRect(left, Math.min(yEntry, yTarget), boxWidth, Math.abs(yTarget - yEntry))
  ctx.fillStyle = palette.bear
  ctx.fillRect(left, Math.min(yEntry, yStop), boxWidth, Math.abs(yStop - yEntry))

  ctx.globalAlpha = 0.95
  ctx.lineWidth = drawing.width
  for (const [y, colour] of [
    [yEntry, drawing.color],
    [yTarget, palette.bull],
    [yStop, palette.bear],
  ] as const) {
    ctx.strokeStyle = colour
    ctx.beginPath()
    ctx.moveTo(left, y + 0.5)
    ctx.lineTo(left + boxWidth, y + 0.5)
    ctx.stroke()
  }

  /*
   * Risk, reward and the ratio between them.
   *
   * The ratio is the number that decides whether a trade is worth taking, and
   * it is the one a hand-drawn box exists to work out -- so it is printed
   * rather than left to be measured off the axis. Guarded, because a stop
   * dragged onto the entry makes the risk zero and the ratio meaningless; the
   * honest answer there is to say nothing rather than to print a division.
   *
   * Signed in the trade's direction. Taken as distances, a long whose target
   * had been pulled below its entry still read as a positive multiple. The
   * handles no longer allow that, but a box saved before they stopped it
   * says what it is.
   */
  const long = drawing.kind === 'long'
  const risk = long ? drawing.entry.price - drawing.stop : drawing.stop - drawing.entry.price
  const reward = long
    ? drawing.target - drawing.entry.price
    : drawing.entry.price - drawing.target
  const label =
    risk > 0
      ? `${long ? 'Long' : 'Short'}  ${(reward / risk).toFixed(2)}R`
      : `${long ? 'Long' : 'Short'}  no risk set`

  ctx.globalAlpha = 0.9
  ctx.fillStyle = palette.text
  ctx.font = '9px ui-monospace, monospace'
  ctx.textBaseline = 'bottom'
  ctx.fillText(label, left + 4, Math.min(yTarget, yStop) - 3)

  ctx.restore()
}

interface DrawingStyle {
  selected: boolean
  hovered: boolean
  /** Pane colour, used to punch out the middle of a grab handle. */
  background: string
  /** The pane's own palette, for shapes that mean up and down. */
  palette: ChartPalette
  /** Decimals for the prices printed on the shape: YM is quoted in points. */
  precision: number
}

function paintDrawing(
  ctx: CanvasRenderingContext2D,
  drawing: Drawing,
  xOf: XConverter,
  yOf: YConverter,
  extent: PaneExtent,
  { selected, hovered, background, palette, precision }: DrawingStyle,
): boolean {
  const { width, height } = extent
  // Painted from the same projection the pointer is tested against, so a grip
  // is never drawn somewhere it cannot actually be grabbed.
  const projected = projectDrawing(drawing, xOf, yOf, extent)
  if (!projected) return false

  const priceLabel = drawing.kind === 'horizontal' ? drawing.price.toFixed(precision) : null

  ctx.save()
  ctx.strokeStyle = drawing.color
  ctx.fillStyle = drawing.color
  // Selection and hover *add* to the chosen width rather than replacing it,
  // so a deliberately hairline level stays hairline when you pick it up.
  ctx.lineWidth = drawing.width + (selected ? 0.9 : hovered ? 0.5 : 0)
  ctx.setLineDash([])

  if (projected.kind === 'horizontal') {
    const y = projected.y
    ctx.beginPath()
    ctx.moveTo(0, y + 0.5)
    ctx.lineTo(width, y + 0.5)
    ctx.stroke()

    if (priceLabel) {
      ctx.globalAlpha = 0.85
      ctx.font = '9px ui-monospace, monospace'
      ctx.textBaseline = 'bottom'
      ctx.fillText(priceLabel, 4, y - 2)
    }
  } else if (projected.kind === 'text') {
    const label = drawing.kind === 'text' ? drawing.text : ''
    const boxWidth = projected.chars * TEXT_CHAR_PX + 8
    // A quiet plate behind the words: a note over candles is unreadable
    // without one, and an opaque block would hide the bars it annotates.
    ctx.globalAlpha = 0.72
    ctx.fillStyle = background
    ctx.fillRect(projected.x - 4, projected.y - TEXT_LINE_PX, boxWidth, TEXT_LINE_PX + 4)
    ctx.globalAlpha = 1
    ctx.strokeStyle = drawing.color
    ctx.strokeRect(
      projected.x - 3.5,
      projected.y - TEXT_LINE_PX + 0.5,
      boxWidth - 1,
      TEXT_LINE_PX + 3,
    )
    ctx.fillStyle = drawing.color
    ctx.font = '11px ui-monospace, monospace'
    ctx.textBaseline = 'alphabetic'
    ctx.fillText(label, projected.x, projected.y - 3)
  } else if (projected.kind === 'horizontal_ray') {
    // Forward only: the level did not exist before the bar that made it.
    ctx.beginPath()
    ctx.moveTo(projected.x, projected.y + 0.5)
    ctx.lineTo(width, projected.y + 0.5)
    ctx.stroke()

    ctx.globalAlpha = 0.85
    ctx.font = '9px ui-monospace, monospace'
    ctx.textBaseline = 'bottom'
    ctx.fillText(
      drawing.kind === 'horizontal_ray' ? drawing.from.price.toFixed(precision) : '',
      projected.x + 4,
      projected.y - 2,
    )
  } else if (projected.kind === 'vertical') {
    const x = projected.x
    ctx.beginPath()
    ctx.moveTo(x + 0.5, 0)
    ctx.lineTo(x + 0.5, height)
    ctx.stroke()
  } else if (projected.kind === 'brush') {
    // One path through every point. Round joins and caps because a freehand
    // line drawn with mitred corners looks like a polygon, which is exactly
    // what it is and exactly what it should not look like.
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(projected.points[0].x, projected.points[0].y)
    for (const point of projected.points.slice(1)) ctx.lineTo(point.x, point.y)
    // A stroke of one point would paint nothing, so it is given a dot.
    if (projected.points.length === 1) {
      ctx.lineTo(projected.points[0].x + 0.1, projected.points[0].y)
    }
    ctx.stroke()
  } else if (isProjectedPosition(projected)) {
    paintPlannedTrade(ctx, projected, drawing as PositionDrawing, palette)
  } else if (projected.kind === 'fib') {
    paintFib(ctx, projected, drawing as FibDrawing, width, precision)
  } else if (projected.kind === 'rectangle') {
    const left = Math.min(projected.x1, projected.x2)
    const top = Math.min(projected.y1, projected.y2)
    // A floor, as every other rectangle painter in this file has: a zone that
    // rounds to zero on one side would otherwise be stored, selectable and
    // completely invisible.
    const boxWidth = Math.max(MIN_SHAPE_PX, Math.abs(projected.x2 - projected.x1))
    const boxHeight = Math.max(MIN_SHAPE_PX, Math.abs(projected.y2 - projected.y1))
    ctx.globalAlpha = hovered || selected ? 0.2 : 0.14
    ctx.fillRect(left, top, boxWidth, boxHeight)
    ctx.globalAlpha = 1
    ctx.strokeRect(left + 0.5, top + 0.5, boxWidth, boxHeight)

    if (drawing.kind === 'rectangle' && drawing.midline) {
      // Dashed, because it is a level *implied* by the zone rather than an
      // edge of it, and the two should not read as the same kind of line.
      const middle = top + boxHeight / 2
      ctx.save()
      ctx.setLineDash([4, 3])
      ctx.globalAlpha = 0.9
      ctx.beginPath()
      ctx.moveTo(left, middle + 0.5)
      ctx.lineTo(left + boxWidth, middle + 0.5)
      ctx.stroke()
      ctx.restore()
    }
  } else {
    // Trend line, ray and arrow: one segment, differing only in what happens
    // at the ends.
    const { x1, y1, x2, y2 } = projected
    // A ray carries on past its second point, in the direction it was
    // drawn, to the far point the projection worked out for this pane.
    const endX = projected.kind === 'ray' ? (projected.farX ?? x2) : x2
    const endY = projected.kind === 'ray' ? (projected.farY ?? y2) : y2

    ctx.beginPath()
    ctx.moveTo(x1, y1)
    ctx.lineTo(endX, endY)
    ctx.stroke()

    if (projected.kind === 'arrow') {
      paintArrowhead(ctx, x1, y1, x2, y2, drawing.width)
    }
  }

  // Grips appear on selection rather than on hover, so that the shape you
  // picked is the one advertising what can be dragged.
  if (selected) {
    ctx.globalAlpha = 1
    for (const { x, y } of handlePositions(projected)) {
      ctx.beginPath()
      ctx.arc(x, y, GRIP_RADIUS_PX, 0, Math.PI * 2)
      ctx.fillStyle = background
      ctx.fill()
      ctx.lineWidth = 2
      ctx.strokeStyle = drawing.color
      ctx.stroke()
    }
  }

  ctx.restore()
  return true
}

function paintPending(
  ctx: CanvasRenderingContext2D,
  gesture: PendingGesture,
  /** The brush stroke's recorded points, already placed on screen. */
  path: Array<{ x: number; y: number }>,
  tool: ToolMode,
  width: number,
  height: number,
  colour: string,
  accent: string,
  precision: number,
) {
  ctx.save()
  ctx.setLineDash([4, 3])
  ctx.lineWidth = 1.5

  if (tool === 'select' || tool === 'window') {
    const left = Math.min(gesture.startX, gesture.currentX)
    const span = Math.abs(gesture.currentX - gesture.startX)
    // The window previews as an outline only: it is about to *exclude* what
    // lies outside it, so filling the inside would say the opposite.
    if (tool === 'select') {
      ctx.fillStyle = accent
      ctx.globalAlpha = 0.16
      ctx.fillRect(left, 0, span, height)
    }
    ctx.globalAlpha = 1
    ctx.strokeStyle = accent
    ctx.strokeRect(left + 0.5, 0.5, span, height - 1)
  } else if (tool === 'trendline' || tool === 'ray' || tool === 'arrow') {
    // The three segment tools preview the same way. The ray's extension is
    // left out on purpose: while the gesture is running the second point is
    // still moving, so an extension would swing across the pane on every
    // pixel and say nothing about where the line will end up.
    ctx.strokeStyle = colour
    ctx.beginPath()
    ctx.moveTo(gesture.startX, gesture.startY)
    ctx.lineTo(gesture.currentX, gesture.currentY)
    ctx.stroke()
  } else if (tool === 'brush') {
    // The stroke as recorded so far, which is also exactly what will be
    // stored -- the preview is the drawing, a step early.
    ctx.strokeStyle = colour
    ctx.setLineDash([])
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(gesture.startX, gesture.startY)
    for (const point of path) ctx.lineTo(point.x, point.y)
    ctx.lineTo(gesture.currentX, gesture.currentY)
    ctx.stroke()
  } else if (tool === 'vertical') {
    ctx.strokeStyle = colour
    ctx.beginPath()
    ctx.moveTo(gesture.currentX + 0.5, 0)
    ctx.lineTo(gesture.currentX + 0.5, height)
    ctx.stroke()
  } else if (tool === 'horizontal_ray') {
    // Forward only, which is the whole claim the tool makes.
    ctx.strokeStyle = colour
    ctx.beginPath()
    ctx.moveTo(gesture.currentX, gesture.currentY + 0.5)
    ctx.lineTo(width, gesture.currentY + 0.5)
    ctx.stroke()
  } else if (tool === 'text') {
    // The plate the note will sit on, so its size is not a surprise.
    ctx.strokeStyle = colour
    ctx.strokeRect(
      gesture.currentX - 3.5,
      gesture.currentY - TEXT_LINE_PX + 0.5,
      DEFAULT_NOTE.length * TEXT_CHAR_PX + 8,
      TEXT_LINE_PX,
    )
  } else if (tool === 'fib') {
    // Every level, live: where the retracements land is the only reason to
    // pick one pair of swings over another, so it has to be visible before
    // the gesture is committed rather than after.
    ctx.strokeStyle = colour
    for (const { ratio } of fibLevels({ time: 0, price: 1 }, { time: 0, price: 0 })) {
      const y = gesture.currentY + (gesture.startY - gesture.currentY) * ratio
      ctx.globalAlpha = ratio === 0 || ratio === 1 ? 0.9 : 0.5
      ctx.beginPath()
      ctx.moveTo(Math.min(gesture.startX, gesture.currentX), y + 0.5)
      ctx.lineTo(width, y + 0.5)
      ctx.stroke()
    }
  } else if (tool === 'long' || tool === 'short') {
    // Only reached before the drag has set any risk: once it has, the trade
    // itself is previewed, by the painter that will paint it once placed.
    // Until then there is an entry and nothing else.
    ctx.strokeStyle = colour
    ctx.beginPath()
    ctx.moveTo(gesture.startX, gesture.startY + 0.5)
    ctx.lineTo(gesture.startX + MIN_POSITION_WIDTH_PX * 4, gesture.startY + 0.5)
    ctx.stroke()
  } else if (tool === 'horizontal') {
    // Previewed under the cursor before it exists: a level is committed on
    // release, so this is the last look at it before it is real.
    ctx.strokeStyle = colour
    ctx.fillStyle = colour
    ctx.beginPath()
    ctx.moveTo(0, gesture.currentY + 0.5)
    ctx.lineTo(width, gesture.currentY + 0.5)
    ctx.stroke()

    ctx.setLineDash([])
    ctx.globalAlpha = 0.85
    ctx.font = '9px ui-monospace, monospace'
    ctx.textBaseline = 'bottom'
    ctx.fillText(gesture.current.price.toFixed(precision), 4, gesture.currentY - 2)
  } else if (tool === 'rectangle') {
    const left = Math.min(gesture.startX, gesture.currentX)
    const top = Math.min(gesture.startY, gesture.currentY)
    ctx.strokeStyle = colour
    ctx.fillStyle = colour
    ctx.globalAlpha = 0.12
    ctx.fillRect(left, top, Math.abs(gesture.currentX - gesture.startX), Math.abs(gesture.currentY - gesture.startY))
    ctx.globalAlpha = 1
    ctx.strokeRect(
      left + 0.5,
      top + 0.5,
      Math.abs(gesture.currentX - gesture.startX),
      Math.abs(gesture.currentY - gesture.startY),
    )
  }

  ctx.restore()
}

// --------------------------------------------------------------------------
function findSnapTarget(
  points: SwingPoint[],
  x: number,
  y: number,
  xOf: XConverter,
  yOf: YConverter,
): SwingPoint | null {
  let best: SwingPoint | null = null
  let bestDistance = SNAP_RADIUS

  for (const point of points) {
    const px = xOf(point.time)
    const py = yOf(point.price)
    if (px == null || py == null) continue
    const distance = Math.hypot(px - x, py - y)
    if (distance < bestDistance) {
      bestDistance = distance
      best = point
    }
  }

  return best
}

/** The head of an arrow, sized from the line it terminates. */
function paintArrowhead(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  lineWidth: number,
) {
  const angle = Math.atan2(y2 - y1, x2 - x1)
  // Scaled to the stroke so a heavy line does not end in a pinhead.
  const size = 6 + lineWidth * 2
  const spread = Math.PI / 7

  ctx.beginPath()
  ctx.moveTo(x2, y2)
  ctx.lineTo(x2 - size * Math.cos(angle - spread), y2 - size * Math.sin(angle - spread))
  ctx.lineTo(x2 - size * Math.cos(angle + spread), y2 - size * Math.sin(angle + spread))
  ctx.closePath()
  ctx.fill()
}

/**
 * A note that some drawings exist but have nowhere to go on this chart.
 *
 * Bottom-right, quiet, and counted rather than named: the point is to replace
 * silence with a fact, not to put a list on the chart.
 */
function paintOffDataNote(
  ctx: CanvasRenderingContext2D,
  count: number,
  width: number,
  height: number,
  palette: ChartPalette,
) {
  const label =
    count === 1
      ? '1 drawing outside the loaded candles'
      : `${count} drawings outside the loaded candles`

  ctx.save()
  ctx.font = '10px ui-monospace, monospace'
  ctx.textBaseline = 'bottom'
  const textWidth = ctx.measureText(label).width

  // Bottom right: the chart library's logo holds the bottom-left corner.
  const left = Math.max(6, width - textWidth - 18)
  ctx.globalAlpha = 0.9
  ctx.fillStyle = palette.background
  ctx.fillRect(left, height - 22, textWidth + 12, 16)
  ctx.globalAlpha = 1
  ctx.strokeStyle = palette.muted
  ctx.lineWidth = 1
  ctx.strokeRect(left + 0.5, height - 21.5, textWidth + 11, 15)
  ctx.fillStyle = palette.muted
  ctx.fillText(label, left + 6, height - 9)
  ctx.restore()
}
