/**
 * The colour tokens, held to the contrast the text drawn in them needs.
 *
 * jsdom paints nothing, so no other test can ask whether a piece of 11px text
 * can be read. These read the tokens out of `index.css` -- the same file the
 * browser reads -- and compute the WCAG ratio the browser would draw.
 *
 * What the 26 Nov bug hunt measured at 1280px (V4-08), now written down:
 *
 * - the red used for a falling price, as text on the panel: 4.31:1;
 * - the blue "Primary" badge text on its own 15% tint: 3.5:1;
 * - white on the blue of the "Select on the NQ chart" button: 4.48:1.
 *
 * All three are 11px, where 4.5:1 is the floor. The red of the candles is a
 * different question from the red of a number, so the text gets its own token
 * rather than the candles being repainted.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

/** Both files, with any Windows line ending taken out so the patterns can name a plain newline. */
const read = (file: string) =>
  readFileSync(resolve(__dirname, file), 'utf8').replaceAll(String.fromCharCode(13), '')
const css = read('index.css')
const tailwind = read('../tailwind.config.js')

type HSL = [number, number, number]
type RGB = [number, number, number]

/** The declarations of the first rule that opens with `selector`. */
function tokens(selector: string): Record<string, HSL> {
  const start = css.indexOf(`${selector} {`)
  if (start < 0) throw new Error(`no ${selector} rule in index.css`)
  const body = css.slice(start, css.indexOf('}', start))
  const found: Record<string, HSL> = {}
  for (const match of body.matchAll(/--([a-z-]+):\s*(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%;/g)) {
    found[match[1]] = [Number(match[2]), Number(match[3]), Number(match[4])]
  }
  return found
}

function rgb([h, s, l]: HSL): RGB {
  const sat = s / 100
  const light = l / 100
  const k = (n: number) => (n + h / 30) % 12
  const a = sat * Math.min(light, 1 - light)
  const f = (n: number) =>
    light - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  return [f(0) * 255, f(8) * 255, f(4) * 255]
}

const over = (top: RGB, alpha: number, bottom: RGB): RGB =>
  top.map((value, index) => value * alpha + bottom[index] * (1 - alpha)) as RGB

function luminance([r, g, b]: RGB): number {
  const channel = (value: number) => {
    const unit = value / 255
    return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

function contrast(a: RGB, b: RGB): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (light + 0.05) / (dark + 0.05)
}

const dark = tokens(':root,\n  .dark')
const light = tokens('.light')

describe.each([
  ['dark', dark],
  ['light', light],
] as const)('the %s theme', (_name, theme) => {
  const panel = rgb(theme.panel)

  it('defines the two text tokens', () => {
    expect(theme['bear-text'], '--bear-text').toBeDefined()
    expect(theme['primary-text'], '--primary-text').toBeDefined()
  })

  it('draws a falling price in a red that reads on the panel (11px, 4.5:1)', () => {
    expect(contrast(rgb(theme['bear-text']), panel)).toBeGreaterThanOrEqual(4.5)
  })

  it('draws red text on the tint of its own badge (bear/15 over the panel)', () => {
    const badge = over(rgb(theme.bear), 0.15, panel)
    expect(contrast(rgb(theme['bear-text']), badge)).toBeGreaterThanOrEqual(4.5)
  })

  it('draws the Primary badge in a blue that reads on its own tint (primary/15)', () => {
    const badge = over(rgb(theme.primary), 0.15, panel)
    expect(contrast(rgb(theme['primary-text']), badge)).toBeGreaterThanOrEqual(4.5)
  })

  it('draws white text on the primary button (4.5:1)', () => {
    expect(contrast(rgb(theme['primary-foreground']), rgb(theme.primary))).toBeGreaterThanOrEqual(
      4.5,
    )
  })
})

describe('what the text classes resolve to', () => {
  it('draws text-bear in the text red and leaves bg-bear and the candles on --bear', () => {
    // `textColor` only: `bg-bear/15`, `border-bear/30` and the chart's own
    // read of `--bear` are untouched.
    expect(tailwind).toMatch(/textColor:\s*\{[^}]*bear:\s*'hsl\(var\(--bear-text\)\)'/)
    expect(tailwind).toMatch(/bear:\s*'hsl\(var\(--bear\)\)'/)
  })

  it('draws text-primary in the text blue and keeps text-primary-foreground', () => {
    expect(tailwind).toMatch(/textColor:\s*\{[\s\S]*primary:\s*\{[\s\S]*--primary-text/)
    expect(tailwind).toMatch(/textColor:[\s\S]*foreground:\s*'hsl\(var\(--primary-foreground\)\)'/)
  })

  it('keeps the bull green readable on the dark panel, as it was', () => {
    expect(contrast(rgb(dark.bull), rgb(dark.panel))).toBeGreaterThanOrEqual(4.5)
  })
})
