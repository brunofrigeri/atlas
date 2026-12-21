/**
 * What the composer is completing at the caret.
 *
 * Pure and shared so it can be tested without a DOM: the bugs in an autocomplete are all in
 * "which token am I on", not in the popup.
 *
 * Two triggers, deliberately the ones `claude` itself has:
 * - `/` **at the very start of the message** — a slash command. Mid-sentence a slash is a path or a
 *   date, and completing `and/or` into a skill name would be infuriating.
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

export function tokenAt(text: string, caret: number): CompletionToken | null {
  const before = text.slice(0, caret)

  // A slash command owns the whole message, so the trigger only counts at offset 0 and only while
  // nothing but the command name has been typed.
  const slash = /^\/([A-Za-z0-9_:-]*)$/.exec(before)
  if (slash) return { kind: 'slash', query: slash[1] ?? '', start: 0, end: caret }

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
  // The space is skipped when the next character is already one: completing a token in the middle
  // of a sentence should not leave a double space behind the caret.
  const rest = text.slice(token.end)
  const spacer = /^\s/.test(rest) ? '' : ' '
  const inserted = `${token.kind === 'slash' ? '/' : '@'}${value}${spacer}`
  return {
    text: text.slice(0, token.start) + inserted + rest,
    caret: token.start + inserted.length + (spacer ? 0 : 1),
  }
}
