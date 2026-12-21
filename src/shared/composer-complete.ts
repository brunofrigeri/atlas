/**
 * What the composer is completing at the caret.
 *
 * Pure and shared so it can be tested without a DOM: the bugs in an autocomplete are all in
 * "which token am I on", not in the popup.
 *
 * Two triggers, matching orca's composer (`native-chat-picker-triggers.ts`) rather than inventing a
 * dialect:
 * - `/` at the start of the message, or after whitespace. A slash that follows a non-space is a
 *   path or a date, so `and/or` and `src/main` stay prose, but a command can still be reached
 *   halfway through a sentence.
 * - `@` anywhere — a file path, up to the next whitespace. An email address in a prompt will open
 *   the menu, which is why the menu never inserts anything you did not pick.
 */

export type CompletionKind = 'slash' | 'file'

export interface CompletionToken {
  kind: CompletionKind
  /** What to match against — the text after the `/` or `@`, which may be empty. */
  query: string
  /** Offsets of the token *including* its trigger character, for replacement. */
  start: number
  end: number
}

const LEADING_SLASH = /^\/([A-Za-z0-9_:-]*)$/
const MID_PROMPT_SLASH = /\s\/([A-Za-z0-9_:-]*)$/

export function tokenAt(text: string, caret: number): CompletionToken | null {
  const before = text.slice(0, caret)

  const slash = LEADING_SLASH.exec(before) ?? MID_PROMPT_SLASH.exec(before)
  if (slash) {
    const query = slash[1] ?? ''
    return { kind: 'slash', query, start: caret - query.length - 1, end: caret }
  }

  const file = /@([^\s@]*)$/.exec(before)
  if (file) {
    return {
      kind: 'file',
      query: file[1] ?? '',
      start: caret - (file[1]?.length ?? 0) - 1,
      end: caret,
    }
  }

  return null
}

/**
 * Replace the token with the chosen value and report where the caret lands.
 *
 * A trailing space is part of accepting: the next thing you type is a new word every time, and
 * having to press space yourself after every completion is the kind of papercut that makes people
 * stop using the feature.
 */
export function applyCompletion(
  text: string,
  token: CompletionToken,
  value: string,
): { text: string; caret: number } {
  /*
   * Absorb the rest of a name already typed to the right of the caret, the way orca's
   * `applyPickerSuggestion` does. Someone who typed `/revi`, moved the caret back one and picked
   * `review` should get `/review`, not `/reviewi`.
   */
  const typedRest = /^[A-Za-z0-9_:/.-]*/.exec(text.slice(token.end))?.[0] ?? ''
  // Orca's test: the value you picked contains what was actually typed. If it does not, the text to
  // the right is a different word and keeping it is the only safe thing to do.
  const typed = `${token.query}${typedRest}`.toLowerCase()
  const absorbed = typedRest && value.toLowerCase().includes(typed) ? typedRest.length : 0

  // The space is skipped when the next character is already one: completing a token in the middle
  // of a sentence should not leave a double space behind the caret.
  const rest = text.slice(token.end + absorbed)
  const spacer = /^\s/.test(rest) ? '' : ' '
  const inserted = `${token.kind === 'slash' ? '/' : '@'}${value}${spacer}`
  return {
    text: text.slice(0, token.start) + inserted + rest,
    caret: token.start + inserted.length + (spacer ? 0 : 1),
  }
}
