import type { TranscriptEntry } from './types'

/**
 * How a transcript is cut into rows: a stretch of consecutive tool calls is one thing, everything
 * else is itself.
 *
 * A turn that reads four files and runs three greps used to put seven rows in the middle of the
 * conversation, between the question and the answer — the part worth reading pushed off screen by
 * the bookkeeping of getting there. Folding them into one row is the fix, and *which* rows fold is
 * decided here rather than in the component, so it can be checked without a window.
 */

export type ToolEntry = Extract<TranscriptEntry, { kind: 'tool' }>

/** A non-empty run: several consecutive tool calls, or one entry of any other kind. */
export type Run = [TranscriptEntry, ...TranscriptEntry[]]

/**
 * Consecutive is the whole rule, and it is the right one: a run of tool calls is a run precisely
 * because the model said nothing in between. The moment it writes a sentence the run ends, which is
 * what keeps the answer the reader is following at the top level of the page.
 */
export function runsOf(entries: TranscriptEntry[]): Run[] {
  const runs: Run[] = []
  for (const entry of entries) {
    const last = runs[runs.length - 1]
    if (entry.kind === 'tool' && last && last[0].kind === 'tool') last.push(entry)
    else runs.push([entry])
  }
  return runs
}

/**
 * What kinds of command a run was: `Read ×7 · Bash ×3`, commonest first.
 *
 * Names rather than a count alone, because the names are what tell you whether the run is worth
 * opening — seven reads is the model looking around, one Bash is the model doing something. Capped
 * so the head stays one line in a narrow pane; the overflow is counted rather than dropped, so the
 * row never claims to list everything it holds.
 */
export function namesOf(entries: ToolEntry[], limit = 3): string {
  const counts = new Map<string, number>()
  for (const entry of entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1)

  // Commonest first, and alphabetical within a tie so the label does not reshuffle between renders
  // of the same run.
  const sorted = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const shown = sorted
    .slice(0, limit)
    .map(([name, n]) => (n > 1 ? `${name} ×${n}` : name))
    .join(' · ')

  const rest = sorted.length - limit
  return rest > 0 ? `${shown} · +${rest} more` : shown
}
