/**
 * The screens this app is read on that are not a 1440px monitor.
 *
 * The 26 Nov bug hunt opened the app at twelve sizes, with a mouse and with
 * a finger, and every layout bug it found was a question of size and position
 * that jsdom cannot ask: a tab that sits 240px below the screen, a sentence cut
 * off mid-word, a button squeezed to 19px, a control at x=516 in a 390px
 * window. The unit suite has no layout, so these are the check, written down.
 *
 * Phones are emulated with touch *and* `isMobile`, because the app's own CSS
 * answers to `pointer: coarse` -- a narrow window with a mouse is a different
 * screen from a narrow phone (the 34px touch minimum is what pushed the
 * Strategy tab off the rail), and the rows below name which one they mean.
 */

import { expect, test, type Locator, type Page } from '@playwright/test'

import { PANE, openWorkspace, stubApi } from './fixtures'

interface Screen {
  name: string
  width: number
  height: number
  touch: boolean
}

const PHONES: Screen[] = [
  { name: '320x640 phone', width: 320, height: 640, touch: true },
  { name: '360x800 phone', width: 360, height: 800, touch: true },
  { name: '390x844 phone', width: 390, height: 844, touch: true },
  { name: '430x932 phone', width: 430, height: 932, touch: true },
  { name: '844x390 phone, landscape', width: 844, height: 390, touch: true },
]

const ALL: Screen[] = [
  ...PHONES,
  { name: '768x1024 tablet', width: 768, height: 1024, touch: false },
  { name: '1024x768 laptop', width: 1024, height: 768, touch: false },
  { name: '1280x800 laptop', width: 1280, height: 800, touch: false },
  { name: '1440x900 desktop', width: 1440, height: 900, touch: false },
]

const rail = 'nav[aria-label="Drawing tools"]'

/** Every `Screen` gets its own describe, because viewport and touch are fixtures. */
function onEach(screens: Screen[], body: (screen: Screen) => void) {
  for (const screen of screens) {
    test.describe(screen.name, () => {
      test.use({
        viewport: { width: screen.width, height: screen.height },
        hasTouch: screen.touch,
        isMobile: screen.touch,
      })
      body(screen)
    })
  }
}

/** A box on screen: all four sides inside the window. */
async function expectOnScreen(page: Page, selector: string, what: string) {
  await expectLocatorOnScreen(page, page.locator(selector).first(), what)
}

async function expectLocatorOnScreen(page: Page, locator: Locator, what: string) {
  const box = await locator.boundingBox()
  const viewport = page.viewportSize()!
  expect(box, `${what} has a box`).not.toBeNull()
  expect(box!.x, `${what}: not off the left`).toBeGreaterThanOrEqual(-1)
  expect(box!.y, `${what}: not off the top`).toBeGreaterThanOrEqual(-1)
  expect(box!.x + box!.width, `${what}: not past the right edge`).toBeLessThanOrEqual(
    viewport.width + 1,
  )
  expect(box!.y + box!.height, `${what}: not below the fold`).toBeLessThanOrEqual(
    viewport.height + 1,
  )
}

// ---------------------------------------------------------------------------
// BUG-012: the way into the Strategy panel, on a phone
// ---------------------------------------------------------------------------
onEach(PHONES, () => {
  test('the Strategy and Analysis tabs are on screen, above the status bar (BUG-012)', async ({
    page,
  }) => {
    // The touch minimum of 34px per rail button made the rail 1,019px tall, so
    // the two tabs sat at y 923-1,082 on an 844px screen, at the end of a rail
    // that shows no sign it scrolls -- and "Strategy" holds the run button.
    await openWorkspace(page)
    const footer = await page.locator('footer').boundingBox()
    expect(footer).not.toBeNull()

    for (const name of ['Strategy', 'Analysis']) {
      const tab = page.getByRole('button', { name, exact: true })
      const box = await tab.boundingBox()
      expect(box, `${name} tab has a box`).not.toBeNull()
      expect(box!.y, `${name} tab: not off the top`).toBeGreaterThanOrEqual(0)
      expect(box!.y + box!.height, `${name} tab: above the status bar`).toBeLessThanOrEqual(
        footer!.y + 1,
      )
    }
  })

  test('the drawing tools are still reachable by scrolling the rail (BUG-012)', async ({
    page,
  }) => {
    // The cost of pinning the tabs is a shorter scrolling list; it has to
    // stay a list that scrolls, down to the last tool.
    await openWorkspace(page)
    const last = page.getByRole('button', { name: 'Redo', exact: true })
    await last.scrollIntoViewIfNeeded()
    await expect(last).toBeInViewport()
  })

  test('opening the Strategy tab shows the panel and its run button', async ({ page }) => {
    await openWorkspace(page)
    await page.getByRole('button', { name: 'Strategy', exact: true }).click()

    await expect(page.getByRole('button', { name: 'Test strategy' })).toBeVisible()
  })
})

// ---------------------------------------------------------------------------
// V4-01: the disclaimer, whole, at every size
// ---------------------------------------------------------------------------
onEach(ALL, () => {
  test('the disclaimer is shown whole, not hidden and not cut short (V4-01)', async ({ page }) => {
    // Hidden below 640px, with a win rate on screen and no caveat anywhere;
    // cut at "...past r..." at 768, "...are not f..." at 844x390 and
    // "...the market you will ac..." at 1280 and 1440.
    await openWorkspace(page)

    const facts = await page.evaluate(() => {
      const p = [...document.querySelectorAll('footer p')].find((el) =>
        /Educational/.test(el.textContent ?? ''),
      )
      if (!p) return null
      const shown = (el: Element) => {
        const r = el.getBoundingClientRect()
        return getComputedStyle(el).display !== 'none' && r.width > 0 && r.height > 0
      }
      const spans = [...p.querySelectorAll('span')].filter(shown)
      const text = spans.length ? spans.map((span) => span.textContent).join('') : shown(p) ? p.textContent : ''
      const r = p.getBoundingClientRect()
      return {
        shown: shown(p),
        text: (text ?? '').trim(),
        clippedAcross: p.scrollWidth > p.clientWidth + 1,
        clippedDown: p.scrollHeight > p.clientHeight + 1,
        left: r.left,
        right: r.right,
        bottom: r.bottom,
        width: innerWidth,
        height: innerHeight,
      }
    })

    expect(facts, 'the disclaimer is in the status bar').not.toBeNull()
    expect(facts!.shown, 'it is displayed').toBe(true)
    // Whole: ends where either of its two lengths ends.
    expect(facts!.text).toMatch(/(not future performance|not the market you will actually trade)\.$/)
    expect(facts!.clippedAcross, 'not cut off across').toBe(false)
    expect(facts!.clippedDown, 'not cut off down').toBe(false)
    expect(facts!.left, 'not off the left').toBeGreaterThanOrEqual(-1)
    expect(facts!.right, 'not past the right edge').toBeLessThanOrEqual(facts!.width + 1)
    expect(facts!.bottom, 'not below the fold').toBeLessThanOrEqual(facts!.height + 1)
  })
})

// ---------------------------------------------------------------------------
// V4-04 + BUG-014: the status bar and the chart legend, on screen
// ---------------------------------------------------------------------------
onEach(ALL, () => {
  test('every status-bar control is on screen and the bar does not scroll sideways (V4-04)', async ({
    page,
  }) => {
    // The bar was 524px wide in a 390px window: the clock and the time zone
    // picker sat at x 438-516, focusable and off screen, with no cue that the
    // bar scrolled.
    await openWorkspace(page)

    await expectOnScreen(page, 'footer', 'the status bar')
    await expectOnScreen(page, 'footer button:text-is("7d")', 'the 7d preset')
    await expectOnScreen(page, 'footer button:text-is("2y")', 'the 2y preset')
    await expectLocatorOnScreen(
      page,
      page.locator('footer').getByRole('button', { name: /^Error log/ }),
      'the Error log button',
    )
    await expectOnScreen(page, 'footer select[aria-label="Time zone"]', 'the time zone picker')

    const overflow = await page.evaluate(() => ({
      bar: document.querySelector('footer')!.scrollWidth - document.querySelector('footer')!.clientWidth,
      page: document.documentElement.scrollWidth - innerWidth,
    }))
    expect(overflow.bar, 'the status bar has nothing to scroll to').toBeLessThanOrEqual(1)
    expect(overflow.page, 'the page has no sideways scroll').toBeLessThanOrEqual(1)
  })

  test('the Error log label is one line, not wrapped and clipped (BUG-014)', async ({ page }) => {
    // "Error log" / "(0)" at 1440 with the second line cut, and
    // "Error" / "log" / "(0)" at 768 and 390 with the first and last cut.
    await openWorkspace(page)

    const label = await page.evaluate(() => {
      const button = [...document.querySelectorAll('footer button')].find((b) =>
        /^Error log/.test(b.getAttribute('aria-label') ?? ''),
      )!
      // The lines the visible text is set on: one rectangle per line of each
      // text node that is displayed (a hidden span has none).
      const tops = new Set<number>()
      const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const range = document.createRange()
        range.selectNodeContents(node)
        for (const rect of range.getClientRects()) if (rect.width > 0) tops.add(Math.round(rect.top))
      }
      return {
        lines: tops.size,
        clipped: button.scrollHeight > button.clientHeight + 1 || button.scrollWidth > button.clientWidth + 1,
      }
    })
    expect(label.lines).toBe(1)
    expect(label.clipped).toBe(false)
  })

  test('the chart legend stays clear of the price scale (V4-04)', async ({ page }) => {
    // At 320px the legend ran to 370px under the price scale: "Reset the NQ
    // chart" at 333-365 and "Demo mode" clipped.
    await openWorkspace(page)

    const panes = await page.evaluate(() =>
      [...document.querySelectorAll('div.panel')]
        .filter((pane) => pane.querySelector('.chart-legend'))
        .map((pane) => {
          const box = pane.getBoundingClientRect()
          const legend = pane.querySelector('.chart-legend')!.getBoundingClientRect()
          return { paneRight: box.right, legendRight: legend.right }
        }),
    )
    expect(panes.length).toBeGreaterThan(0)
    for (const { paneRight, legendRight } of panes) {
      // The price scale is 60-70px wide at its widest.
      expect(legendRight).toBeLessThanOrEqual(paneRight - 56)
    }
  })
})

onEach(PHONES.filter((phone) => phone.width > phone.height), () => {
  test('the TradingView logo does not sit on the legend of a short pane (V4-04)', async ({
    page,
  }) => {
    // At 844x390 the second pane is about 80px tall, so the logo that the
    // chart pins to its bottom-left corner met the OHLC line under the symbol.
    await openWorkspace(page)

    const overlaps = await page.evaluate(() => {
      const hits: string[] = []
      for (const pane of document.querySelectorAll('div.panel')) {
        const legend = pane.querySelector('.chart-legend')
        const logo = pane.querySelector('#tv-attr-logo')
        if (!legend || !logo) continue
        const l = logo.getBoundingClientRect()
        for (const part of legend.querySelectorAll('span')) {
          if (!part.textContent?.trim() || part.children.length > 0) continue
          const r = part.getBoundingClientRect()
          if (r.width === 0 || r.height === 0) continue
          const touching = r.left < l.right && r.right > l.left && r.top < l.bottom && r.bottom > l.top
          if (touching) hits.push(part.textContent.trim())
        }
      }
      return hits
    })
    expect(overlaps, 'legend text under the logo').toEqual([])
  })
})

// ---------------------------------------------------------------------------
// V4-05: the rail, with a mouse, in a narrow window
// ---------------------------------------------------------------------------
test.describe('390x844 with a mouse', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test('rail buttons keep a target of at least 24px instead of being squeezed (V4-05)', async ({
    page,
  }) => {
    // Sixteen of them were 32x19 on a ~21px pitch: the rail holds more than
    // fits, and flex shrank the buttons instead of letting it scroll.
    await openWorkspace(page)

    const sizes = await page.evaluate((selector) => {
      return [...document.querySelectorAll(`${selector} button`)].map((button) => {
        const r = button.getBoundingClientRect()
        return { name: button.getAttribute('aria-label') ?? button.textContent, w: r.width, h: r.height }
      })
    }, rail)
    expect(sizes.length).toBeGreaterThan(15)
    const small = sizes.filter((size) => size.w < 24 || size.h < 24)
    expect(small, 'rail buttons under 24px').toEqual([])
  })
})

// ---------------------------------------------------------------------------
// V4-10: the page has a heading structure
// ---------------------------------------------------------------------------
test.describe('headings at 1440x900', () => {
  test('one h1 for the app and an h2 for each panel (V4-10)', async ({ page }) => {
    // Zero headings at every width: a screen-reader user could not jump to the
    // Strategy panel or to the results.
    await openWorkspace(page)

    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Market Replay Lab')
    await expect(page.getByRole('heading', { level: 2, name: 'Strategy' })).toHaveCount(1)
    await expect(page.getByRole('heading', { level: 2, name: 'Results' })).toHaveCount(1)
  })

  test('the Analysis panel is an h2 once it is open (V4-10)', async ({ page }) => {
    await openWorkspace(page)
    await page.getByRole('button', { name: 'Analysis', exact: true }).click()

    await expect(page.getByRole('heading', { level: 2, name: 'Analysis' })).toHaveCount(1)
  })
})

// ---------------------------------------------------------------------------
// V4-03: a setup and a test window without a mouse; a text for each chart
// ---------------------------------------------------------------------------
test.describe('keyboard and screen reader at 1440x900', () => {
  test('a setup can be set with the keyboard alone, and then run (V4-03)', async ({ page }) => {
    // Only a drag on the canvas set a setup, so a keyboard user stayed at
    // "Select a setup to enable the run."
    await openWorkspace(page)
    await expect(page.getByRole('button', { name: 'Test strategy' })).toBeDisabled()

    const toggle = page.getByRole('button', { name: /Setup by number/ })
    await toggle.focus()
    await page.keyboard.press('Enter')
    await page.getByLabel('Candles', { exact: true }).focus()
    await page.keyboard.press('Control+A')
    await page.keyboard.type('12')
    const use = page.getByRole('button', { name: 'Use these candles' })
    await use.focus()
    await page.keyboard.press('Enter')

    await expect(page.getByRole('button', { name: 'Test strategy' })).toBeEnabled()
    await expect(page.getByText('12 candles')).toBeVisible()
  })

  test('a test window can be set with the keyboard alone (V4-03)', async ({ page }) => {
    await openWorkspace(page)

    await page.getByRole('button', { name: /Window by number/ }).press('Enter')
    await page.getByLabel('Days', { exact: true }).focus()
    await page.keyboard.press('Control+A')
    await page.keyboard.type('5')
    await page.getByRole('button', { name: 'Use this window' }).press('Enter')

    await expect(page.getByLabel('Clear the test window')).toBeVisible()
  })

  test('each chart has a text alternative naming it, its candles and its last price (V4-03)', async ({
    page,
  }) => {
    // No role, no label and no text on either canvas: nothing for a screen
    // reader to say where the main thing on the screen is.
    await openWorkspace(page)

    const panes = page.locator(PANE)
    expect(await panes.count()).toBeGreaterThan(0)
    const labels = await panes.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label')))
    for (const label of labels) {
      expect(label, 'the chart pane is labelled').toMatch(/^(NQ|ES|YM) \S+ chart\. \d[\d,]* candles? from /)
      expect(label).toMatch(/Last price [\d,]+\.\d+/)
    }
    expect(await page.getByRole('group', { name: /^NQ .* chart\./ }).count()).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// BUG-013: a saved run can be opened below 1024px, and survives a reload
// ---------------------------------------------------------------------------
const SUMMARY = {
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
  median_return: 0,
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
  baseline: null,
  baseline_p_value: null,
  learned_weights: null,
  configurations_tried: 1,
  family_wise_p_value: null,
  condition_filtered_matches: 0,
  conditions_applied: [],
  sample_size_warning: null,
  same_bar_ambiguity_count: 0,
  equity_curve: [],
  assumptions: [],
  data_quality: [],
}

const SAVED = ['run-aaa', 'run-bbb'].map((id, index) => ({
  id,
  created_at: 1_789_000_000_000 + index * 600_000,
  primary_symbol: 'NQ',
  interval: '1h',
  status: 'complete',
  selection_start: 1_788_000_000_000,
  selection_end: 1_788_010_000_000,
  label: 'default rules',
  trades_executed: 13,
  win_rate: 46.15,
  net_return: 0.68,
}))

const RESULTS = Object.fromEntries(
  SAVED.map((run) => [
    run.id,
    {
      id: run.id,
      created_at: run.created_at,
      status: 'complete',
      primary_symbol: 'NQ',
      symbols: ['NQ'],
      interval: '1h',
      selection: { start_time: 1_788_000_000_000, end_time: 1_788_010_000_000 },
      provider: 'demo',
      error_message: null,
      configuration: {},
      summary: SUMMARY,
      matches: [],
      trades: [],
    },
  ]),
)

onEach(
  [
    { name: '768x1024 tablet', width: 768, height: 1024, touch: false },
    { name: '390x844 phone', width: 390, height: 844, touch: true },
    { name: '844x390 phone, landscape', width: 844, height: 390, touch: true },
  ],
  () => {
    test('a saved run can be reopened, and is still open after a reload (BUG-013)', async ({
      page,
    }) => {
      // Four runs saved on the server and "No results yet" on screen: the run
      // picker is hidden below 1024px and nothing else offered the list.
      await stubApi(page, { runs: SAVED, results: RESULTS })
      // Cleared once, not on every load: this test is about what a reload keeps.
      await page.addInitScript(() => {
        if (!sessionStorage.getItem('e2e-cleared')) {
          localStorage.removeItem('mrl.workspace')
          sessionStorage.setItem('e2e-cleared', '1')
        }
      })
      await page.goto('/')
      await page.locator('.chart-legend').first().waitFor({ state: 'visible' })

      await expect(page.getByText('No results yet')).toBeVisible()
      const picker = page.getByRole('combobox', { name: 'Run' })
      await expect(picker).toBeVisible()
      await expectLocatorOnScreen(page, picker, 'the run picker')

      await picker.selectOption('run-bbb')
      await expect(page.getByText('46.2%').first()).toBeVisible()

      await page.reload()
      await page.locator('.chart-legend').first().waitFor({ state: 'visible' })
      await expect(page.getByText('No results yet')).toHaveCount(0)
      await expect(page.getByText('46.2%').first()).toBeVisible()
      await expect(page.getByRole('combobox', { name: 'Run' })).toHaveValue('run-bbb')
    })
  },
)

test.describe('a run that is gone from the server, 390x844', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test('is let go on load, not left as an error panel (BUG-013)', async ({ page }) => {
    await stubApi(page, { runs: SAVED, results: RESULTS })
    await page.addInitScript(() => {
      localStorage.setItem(
        'mrl.workspace',
        JSON.stringify({ state: { activeBacktestId: 'deleted-run' }, version: 5 }),
      )
    })
    await page.goto('/')
    await page.locator('.chart-legend').first().waitFor({ state: 'visible' })

    await expect(page.getByText('No results yet')).toBeVisible()
    await expect(page.getByRole('combobox', { name: 'Run' })).toHaveValue('')
  })
})

// ---------------------------------------------------------------------------
// V4-07: a run that took no trades, with the results folded away
// ---------------------------------------------------------------------------
test.describe('the collapsed results strip, 1440x900', () => {
  test('shows a dash for the return of a run with no trades, not 0.00% (V4-07)', async ({
    page,
  }) => {
    // The strip is what is left of the results panel when it is shut, and it
    // printed a net return of "0.00%" for a run that never traded.
    const empty = {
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
    }
    const results = { 'run-empty': { ...RESULTS['run-aaa'], id: 'run-empty', summary: empty } }
    await stubApi(page, {
      runs: [{ ...SAVED[0], id: 'run-empty', trades_executed: 0, win_rate: 0, net_return: 0 }],
      results,
    })
    await page.addInitScript(() => {
      localStorage.setItem(
        'mrl.workspace',
        JSON.stringify({
          state: { activeBacktestId: 'run-empty', resultsOpen: false },
          version: 5,
        }),
      )
    })
    await page.goto('/')
    await page.locator('.chart-legend').first().waitFor({ state: 'visible' })

    const strip = page.getByRole('button', { name: /^Results/ })
    await expect(strip).toContainText('0 trades')
    await expect(strip).toContainText('--')
    await expect(strip).not.toContainText('0.00%')
  })
})
