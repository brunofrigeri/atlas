import type { JSONContent } from '@tiptap/core'

/**
 * The unsent message in a session's composer, remembered across navigation.
 *
 * In `localStorage` for the same reason as `collapse.ts`: it is a property of this window's view
 * rather than of the work, and a round trip to main would make the box fill in after it had drawn.
 *
 * The *document* is stored, not its text. A draft holds file and command pills as ProseMirror nodes
 * (`prompt-doc.ts`), and flattening them to a string — which is what the send-failure `restoreRef`
 * path does — turns a pill back into characters that no longer resolve to a path.
 *
 * Nothing here is a secret the main process does not already have: it is text someone typed into
 * their own machine, on its way to a subprocess on that machine.
 */

const PREFIX = 'atlas.draft.'

export function readDraft(sessionId: string): JSONContent | null {
  try {
    const raw = window.localStorage.getItem(PREFIX + sessionId)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    // A document, not an array or a bare string: anything else would make `setContent` throw and
    // take the whole composer down with it.
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as JSONContent)
      : null
  } catch {
    // Corrupt or unavailable: an empty box is the right failure, never a crashed one.
    return null
  }
}

export function writeDraft(sessionId: string, doc: JSONContent | null): void {
  try {
    // An empty editor stores nothing rather than an empty paragraph, so `readDraft` answering null
    // means exactly "no draft" and the restore path has one case fewer.
    if (!doc) window.localStorage.removeItem(PREFIX + sessionId)
    else window.localStorage.setItem(PREFIX + sessionId, JSON.stringify(doc))
  } catch {
    // Out of quota or a private window: the draft still survives this screen, it just will not
    // survive navigation.
  }
}

export function clearDraft(sessionId: string): void {
  writeDraft(sessionId, null)
}
