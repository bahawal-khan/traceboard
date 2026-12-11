import type { Tx } from "./tenant";

/**
 * The events of some traces (or threads) with their captured, still encrypted, content: the input of the judge for online
 * evaluation and of "dataset from traces". Bounded: the 14-day retention window and at most 5,000 rows. Content is joined
 * here and nowhere else in the dashboard readers; decryption happens in the caller, which binds each ciphertext to its event.
 */
export const EVENT_ROWS_MAX = 5_000;

export function eventsWithContent(t: Tx, pid: string, targetType: "trace" | "thread", ids: readonly string[]) {
  return t`select ev.event_id::text as event_id, ev.trace_id, ev.thread_id, ev.kind, ev.name, ev.status, ev.latency_ms, ev.parent_id,
                  round(ev.cost_usd * 1000000)::bigint::text as cost_micro, c.input_text, c.output_text
             from events ev left join event_content c on c.project_id = ev.project_id and c.event_id = ev.event_id
            where ev.project_id = ${pid}::uuid and ev.occurred_at > now() - interval '14 days'
              and (case when ${targetType}::text = 'trace' then ev.trace_id else ev.thread_id end) = any(${[...ids]}::text[])
            order by ev.occurred_at, ev.event_id
            limit ${EVENT_ROWS_MAX}::int`;
}
