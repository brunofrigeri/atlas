import type { SessionUsage, SubProjectStatus, TicketStatus, UsageTotals } from '@shared/types'

/** Display helpers. Every number the UI shows is formatted here, so rows line up. */

/**
 * Tokens as the sketch shows them: `2.41M`, `486k`, `9.4k`. Billing totals, not context size —
 * those are two different numbers and the UI must never blur them (SPEC §10).
 */
export function tokens(n: number): string {
  if (n <= 0) return '—'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}k`
  return String(n)
}

export function usd(n: number): string {
  if (n <= 0) return '—'
  return `$${n.toFixed(2)}`
}

/** Total billed tokens: input + output + both cache figures. */
export function billedTokens(usage: UsageTotals): number {
  return (
    usage.inputTokens + usage.outputTokens + usage.cacheWriteTokens + usage.cacheReadTokens
  )
}

/**
 * What a session has used, in one line.
 *
 * A turn is only billed when it ends, so a session on its first long turn — a `/work`-style run is
 * many minutes and several approvals — had nothing to show and read as a session that had cost
 * nothing, sitting next to one reading `$18.97`. Until the first turn settles, the honest number is
 * the context it is working against, labelled as what it is.
 */
export function usageSummary(usage: SessionUsage): string {
  const billed = billedTokens(usage)
  if (billed > 0) return `${tokens(billed)} · ${usd(usage.totalCostUsd)}`
  if (usage.lastContextTokens > 0) return `${tokens(usage.lastContextTokens)} ctx · not billed yet`
  return '— · —'
}

/** `~/Desktop/Projects/atlas` — the home prefix is noise in a list of paths. */
export function tildePath(path: string, home = '/Users'): string {
  const match = new RegExp(`^${home}/[^/]+`).exec(path)
  return match ? `~${path.slice(match[0].length)}` : path
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** "4 min ago", "3 h", "12-15" — short, and never a lie about how long ago it was. */
export function ago(iso: string | null, now = Date.now()): string {
  if (!iso) return '—'
  const then = Date.parse(iso)
  if (Number.isNaN(then)) return '—'
  const delta = now - then

  if (delta < MINUTE) return 'just now'
  if (delta < HOUR) return `${Math.floor(delta / MINUTE)} min ago`
  if (delta < DAY) return `${Math.floor(delta / HOUR)} h ago`
  if (delta < 7 * DAY) return `${Math.floor(delta / DAY)} d ago`

  const date = new Date(then)
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export function bytes(n: number): string {
  if (n <= 0) return ''
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  if (n >= 1024) return `${Math.round(n / 1024)} kB`
  return `${n} B`
}

/** Status glyphs and labels (SPEC §4). The glyph never appears without its word. */
export const SUB_PROJECT_STATUS: Record<
  SubProjectStatus,
  { glyph: string; label: string; className: string }
> = {
  wip: { glyph: '◐', label: 'In progress', className: 's-wip' },
  not_started: { glyph: '○', label: 'Not started', className: 's-new' },
  completed: { glyph: '✓', label: 'Completed', className: 's-done' },
  archived: { glyph: '▪', label: 'Archived', className: 's-arch' },
}

export const SUB_PROJECT_STATUS_ORDER: SubProjectStatus[] = [
  'wip',
  'not_started',
  'completed',
  'archived',
]

export const TICKET_STATUS: Record<
  TicketStatus,
  { glyph: string; label: string; className: string }
> = {
  in_progress: { glyph: '◐', label: 'In progress', className: 's-wip' },
  in_review: { glyph: '◆', label: 'In review', className: 's-review' },
  qa: { glyph: '⬢', label: 'QA', className: 's-qa' },
  blocked: { glyph: '⚠', label: 'Blocked', className: 's-blocked' },
  not_started: { glyph: '○', label: 'Not started', className: 's-new' },
  done: { glyph: '✓', label: 'Done', className: 's-done' },
}

export const TICKET_STATUS_ORDER: TicketStatus[] = [
  'in_progress',
  'in_review',
  'qa',
  'blocked',
  'not_started',
  'done',
]

/** `3 of 5`, or `—` when there is nothing to count. */
export function progress(done: number, total: number): string {
  return total === 0 ? '—' : `${done} of ${total}`
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}
