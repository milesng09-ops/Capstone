import type { GxtEvidence, Trade } from '@/types/backtest'
import { useTimeZone } from '@/store/workspace'
import { formatR, rMultiple } from '@/lib/trades'
import { formatDateTime, formatPercent, formatPrice } from '@/utils/format'

export function GxtTradeEvidence({ trade, evidence, heldThroughBreak = false }: {
  trade: Trade; evidence?: GxtEvidence; heldThroughBreak?: boolean
}) {
  useTimeZone()
  const continuation = evidence?.sequence_model === 'c2_continuation'
  const side = trade.direction === 'long' ? 'low' : 'high'
  const targetSide = trade.direction === 'long' ? 'high' : 'low'
  return (
    <div className="space-y-2 rounded border border-primary/30 bg-primary/5 p-2 text-2xs">
      <p className="font-semibold">GXT research · #{trade.trade_number} {trade.direction} {trade.symbol}</p>
      {evidence ? <>
        <p>4H profile closed {formatDateTime(evidence.context_end)}.
          {' '}Entry confirmed {formatDateTime(evidence.confirmed_at)}.</p>
        <p><strong>Key levels</strong> · {continuation ? '1H' : '4H'} C1 {side} swept at price {formatPrice(evidence.swept_level)}
          {evidence.swept_candle_time != null && <> (C1 opened {formatDateTime(evidence.swept_candle_time)})</>}.
          {' '}Stop beyond C2 {side} at {formatPrice(evidence.stop_price)}.
          {' '}Target {formatPrice(evidence.target_price)} at the {evidence.target_source === 'previous_day'
            ? "previous day's" : continuation ? 'prior 4H' : '4H C1'} {targetSide}.
          {evidence.key_level != null && <> C2 reached the previous day's {side} at {formatPrice(evidence.key_level)}.</>}</p>
        <p><strong>Entry trigger</strong> · {evidence.cisd_level != null
          ? <>CISD at {formatPrice(evidence.cisd_level)}{evidence.cisd_candle_time != null && <> from the candle opening {formatDateTime(evidence.cisd_candle_time)}</>}.
            {' '}Confirmed {formatDateTime(evidence.confirmed_at)}{evidence.cisd_close_price != null && <> at a close of {formatPrice(evidence.cisd_close_price)}</>}.</>
          : evidence.gap_bottom != null && evidence.gap_top != null
            ? <>Displacement gap {formatPrice(evidence.gap_bottom)}–{formatPrice(evidence.gap_top)} confirmed {formatDateTime(evidence.confirmed_at)}.</>
            : continuation ? 'New 4H open.' : 'Trigger detail unavailable in this saved run.'}</p>
        {evidence.smt_witnesses != null ? <>
          <p className="font-semibold">SMT used for entry</p>
          {evidence.smt_witnesses.length === 0 && <p>No SMT filter was used for this entry.</p>}
          <ul className="list-disc space-y-1 pl-4">
            {evidence.smt_witnesses.map(w => <li key={w.stage + w.reference_symbol}>
              {w.stage === 'profile' ? 'Profile sweep' : 'Entry swing'} · {w.interval} {side}s · {formatDateTime(w.start_time)} → {formatDateTime(w.end_time)}.
              {' '}{trade.symbol} {formatPrice(w.primary_start_price)} → {formatPrice(w.primary_end_price)}.
              {' '}{w.reference_symbol} {formatPrice(w.reference_start_price)} → {formatPrice(w.reference_end_price)}.
            </li>)}
          </ul>
        </> : <p>Saved sweep comparisons: {evidence.reference_symbols.join(', ') || 'none'}.
          {!!evidence.entry_smt_symbols?.length && <> Entry SMT: {evidence.entry_smt_symbols.join(', ')}
            {evidence.entry_smt_start_time != null && evidence.entry_smt_end_time != null && <> ({formatDateTime(evidence.entry_smt_start_time)} → {formatDateTime(evidence.entry_smt_end_time)})</>}.</>}
          {' '}This older run has no per-market SMT prices.</p>}
        <ol className="list-decimal space-y-1 pl-4 text-muted-foreground">
          {evidence.steps.map((step) => <li key={step}>{step}</li>)}
        </ol>
        {evidence.source_links?.map(link => <a key={link} href={link} target="_blank" rel="noreferrer"
          className="block text-primary underline">Garrett lesson at the rule timestamp</a>)}
        <p>Entry {formatPrice(trade.entry_price)} · Stop {formatPrice(trade.stop_price)} · Target {formatPrice(trade.target_price)}</p>
        <p className="font-semibold">Result {formatR(rMultiple(trade))} ({formatPercent(trade.net_return)} of price, after fees and slippage).</p>
        <p>New York entry time: {evidence.entry_session_ny}{evidence.killzone && <> ({evidence.killzone} killzone)</>}.</p>
        {evidence.leading_symbols != null && evidence.leading_symbols.length > 0 && <p>
          <strong>Markets at the sweep</strong> · Took the level (leading): {evidence.leading_symbols.join(', ')}.
          {' '}Did not (lagging): {evidence.lagging_symbols?.join(', ') || 'none'}.
          {' '}PSP (C2 closed the opposite way): {evidence.psp_symbols?.join(', ') || 'none'}. Recorded only, not used as a filter.</p>}
        <p>Opposite candle bodies: {evidence.opposed_close_symbols.join(', ') || 'none'}.
          {' '}This observation alone is not a verified PSP or Strength Switch.</p>
      </> : <p>No saved sequence evidence is available for this trade.</p>}
      {trade.same_bar_ambiguity && <p>Stop and target touched in one candle; stop assumed first.</p>}
      {trade.exit_reason === 'end_of_data' && (heldThroughBreak
        ? <p>Trade truncated at the end of available contiguous data.</p>
        : <p>Trade truncated at the end of available contiguous data, often the daily session break. The setting "Hold through the session break" lets a trade run on past that break to its stop, target or time limit.</p>)}
    </div>
  )
}
