/**
 * Which saved run is on screen, and the way to put another one back.
 *
 * It lives in two places, because one was not enough: the top bar has room for
 * it from 1024px, and below that the bar is the symbols, the intervals and the
 * provider badge and nothing more. Hidden there with nowhere else to open them
 * from, four saved runs were unreachable on a tablet or a phone (BUG-013, 26
 * Nov bug hunt). The results panel carries the second copy, for exactly the
 * widths the first is hidden at -- same list, same labels, one component.
 *
 * Renders nothing until there is something saved to choose from.
 */

import { useBacktestHistory } from '@/hooks/useBacktest'
import { useWorkspace } from '@/store/workspace'
import type { BacktestListItem } from '@/types/backtest'
import { cn } from '@/utils/cn'
import { formatClock, formatDate, formatDateTime, formatNumber } from '@/utils/format'

export function RunPicker({ className }: { className?: string }) {
  const historyQuery = useBacktestHistory()
  const activeId = useWorkspace((state) => state.activeBacktestId)
  const setActiveBacktestId = useWorkspace((state) => state.setActiveBacktestId)

  if (!historyQuery.data || historyQuery.data.length === 0) return null

  return (
    <label className={cn('items-center gap-1.5', className)}>
      <span className="label-caps">Run</span>
      <select
        className="h-8 max-w-[10rem] rounded border border-input bg-[hsl(var(--panel-raised))] px-1.5 text-base md:h-6 md:text-2xs outline-none focus:border-primary/60 xl:max-w-[18rem]"
        value={activeId ?? ''}
        onChange={(event) => setActiveBacktestId(event.target.value || null)}
      >
        <option value="">Latest / none</option>
        {groupBySetup(historyQuery.data).map((group) => (
          <optgroup key={group.key} label={group.title}>
            {runLabels(group.runs).map((text, index) => (
              <option key={group.runs[index].id} value={group.runs[index].id}>
                {text}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </label>
  )
}

/**
 * Runs gathered under the setup they were testing.
 *
 * A flat list of every run is unreadable once you have tried a few things:
 * forty rows of "ES 1h - 28% win" differ only in a timestamp, and the one
 * question worth asking of the list -- what did I already try against *this*
 * window, and what did it give me -- cannot be answered from it at all.
 *
 * Grouping by the selection answers it directly, and it is the same unit the
 * backend counts configurations against, so the list and the family-wise
 * p-value are talking about the same thing.
 *
 * Groups keep the order their newest run appeared in, so the most recent work
 * stays at the top rather than being reordered by setup date.
 */
function groupBySetup(items: BacktestListItem[]) {
  const groups = new Map<string, { key: string; title: string; runs: BacktestListItem[] }>()

  for (const item of items) {
    const key = `${item.primary_symbol}|${item.interval}|${item.selection_start}|${item.selection_end}`
    const existing = groups.get(key)
    if (existing) {
      existing.runs.push(item)
      continue
    }
    groups.set(key, {
      key,
      title: item.selection_start
        ? `${item.primary_symbol} ${item.interval} · setup ${formatDateTime(item.selection_start)}`
        : `${item.primary_symbol} ${item.interval}`,
      runs: [item],
    })
  }

  return [...groups.values()]
}

/**
 * What each saved run is called in the picker.
 *
 * Its win rate, its rules and when it ran -- to the minute, which two runs of
 * the same rules a few seconds apart share, so the picker offered two
 * identical rows and no way to tell which was which. Where that happens the
 * seconds are added, to those rows only.
 *
 * A run that took no trades has no win rate, only the 0 the backend stores for
 * it, and "0%" reads as a run that lost every trade (V4-07). It says what it
 * is instead.
 */
export function runLabels(runs: BacktestListItem[]): string[] {
  const lead = (item: BacktestListItem) =>
    item.trades_executed === 0
      ? 'no trades'
      : item.win_rate != null
        ? `${formatNumber(item.win_rate, 0)}%`
        : item.status
  const head = (item: BacktestListItem) => `${lead(item)} · ${item.label || 'default rules'}`
  const texts = runs.map((item) => `${head(item)} · ${formatDateTime(item.created_at)}`)
  return runs.map((item, index) =>
    texts.indexOf(texts[index]) === texts.lastIndexOf(texts[index])
      ? texts[index]
      : `${head(item)} · ${formatDate(item.created_at)}, ${formatClock(item.created_at)}`,
  )
}
