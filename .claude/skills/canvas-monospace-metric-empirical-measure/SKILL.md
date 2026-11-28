---
name: canvas-monospace-metric-empirical-measure
description: Use when drawing constants size painter and hit-tester.
category: drawings
---

When the painter and hit-tester share a font-metric constant (e.g., `TEXT_CHAR_PX` for monospace), size it for the **widest platform variant**, not your development platform.

**The problem:** Monospace font families resolve differently—Consolas on Windows (~6.05 px/char @ 11 px), SF Mono or Menlo on macOS (~6.6 px/char), DejaVu Sans Mono on Linux (~6.6 px/char). Sized for the narrowest (Windows), text overflows the plate on other systems. The overhang falls outside the hit box, so it is unclickable.

**Measure empirically in a browser:**
```js
const c = document.createElement('canvas').getContext('2d')
c.font = '11px ui-monospace, monospace'
const perChar = c.measureText('Bias: fresh short').width / 17  // 17-char sample
```

**Size the constant for the maximum** (e.g., 6.75 px when measured range is 6.05–6.6 px). Both painter and hit-tester then have headroom across Windows, macOS, and Linux.