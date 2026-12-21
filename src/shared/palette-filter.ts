/**
 * The command palette's matching.
 *
 * In `shared/` rather than next to the component because it is pure — no React, no IPC, no DOM —
 * and the test project compiles `src/main`, `src/shared` and `tests`. Testing the ranking is worth
 * more than filing it under the screen that happens to use it.
 */

export interface PaletteItem {
  id: string
  /** What the row shows. */
  label: string
  /** The dim second line: the path, the branch, the reason. */
  detail: string
  group: string
  run: () => void | Promise<void>
}

/**
 * Subsequence matching over label + detail, best match first.
 *
 * Subsequence rather than substring because that is what fingers now expect from a palette: `agd`
 * should find "Agenda grid", and a substring match would not. An empty query returns everything in
 * the order it was built, which is how the groups stay in their intended order.
 */
export function filterItems<T extends { label: string; detail: string }>(
  items: T[],
  query: string,
): T[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return items

  const scored: { item: T; score: number }[] = []
  for (const item of items) {
    const score = subsequenceScore(`${item.label} ${item.detail}`.toLowerCase(), needle)
    if (score !== null) scored.push({ item, score })
  }
  // `sort` is stable in every engine this runs on, so equal scores keep their build order.
  return scored.sort((a, b) => a.score - b.score).map((entry) => entry.item)
}

/**
 * Lower is better. The score is how *spread out* the match is first, and where it starts second.
 *
 * Span before start, because the first version scored by where the match ended, and that ranked a
 * query scattered across a short label above the same query sitting adjacent in a longer one —
 * typing `gh` found "AGenda grid geometry · cHronos" ahead of "…asks GH now". Span is the thing
 * that distinguishes a word someone meant from letters that happen to appear in order.
 */
export function subsequenceScore(hay: string, needle: string): number | null {
  let at = 0
  let start = -1
  for (const char of needle) {
    const found = hay.indexOf(char, at)
    if (found === -1) return null
    if (start === -1) start = found
    at = found + 1
  }
  const span = at - 1 - start
  return span * 1000 + start
}
