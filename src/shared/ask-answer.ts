/**
 * What an `AskUserQuestion` card sends back, as two pure functions.
 *
 * This is the one place that decides what the model is told the person said, so it is worth being
 * able to test without a DOM: a wrong answer here is not a visual bug, it is the model acting on a
 * choice nobody made.
 */

/** The selection after clicking `label`. Single-answer questions replace; multi toggle. */
export function nextSelection(current: string[], label: string, multiSelect: boolean): string[] {
  if (!multiSelect) return current.includes(label) ? [] : [label]
  return current.includes(label) ? current.filter((l) => l !== label) : [...current, label]
}

/**
 * The answer string: the chosen labels plus whatever was typed into Other.
 *
 * Joined with commas rather than sent as a list, because the tool reads one string per question —
 * and a person who ticks two boxes means both, not the first one.
 */
export function composeAnswer(picked: string[], typed: string): string {
  return [...picked, typed.trim()].filter((part) => part !== '').join(', ')
}
