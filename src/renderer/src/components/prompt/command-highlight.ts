import { Extension } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { EditorState } from '@tiptap/pm/state'

/**
 * Draw a typed `/command` as a command while it is still text.
 *
 * Accepting one from the menu turns it into a pill, but nothing made you use the menu: type
 * `/status` and keep going and it stayed plain prose, indistinguishable from the sentence around it
 * — while Claude Code would in fact run it. The editor knew; the screen did not say.
 *
 * A *decoration* rather than swapping in the pill node. Two reasons, both about not lying:
 *
 * - The pill is an atom. Converting mid-typing would freeze the word the moment it matched, so
 *   `/review` could never be typed on the way to `/reviewer` — and backspacing into it would delete
 *   the whole thing rather than the last letter.
 * - Decorations are drawn, not stored. The document still holds the characters you typed, so
 *   `docToPrompt` is untouched and what is sent is exactly what is on screen.
 *
 * Only names the session actually has are marked. `and/or` and `src/main` stay prose, and so does
 * `/nonsense` — a highlight on a command that does not exist would be a promise nothing keeps.
 */

const key = new PluginKey('commandHighlight')

/** Mirrors `composer-complete.ts`: start of the block, or after whitespace. Never mid-word. */
const COMMAND = /(^|\s)\/([A-Za-z0-9_:-]+)/g

export interface CommandHighlightOptions {
  /**
   * Every command name and alias the running session knows, lowercased.
   *
   * A function rather than a value because the list arrives a second after the subprocess starts
   * (`sessions.commands`), and an extension is built once. Reading it at decoration time means the
   * `/status` already on screen lights up when the answer lands, instead of staying grey until the
   * next keystroke.
   */
  names: () => ReadonlySet<string>
}

export const CommandHighlight = Extension.create<CommandHighlightOptions>({
  name: 'commandHighlight',

  addOptions() {
    return { names: () => new Set<string>() }
  },

  addProseMirrorPlugins() {
    const { names } = this.options
    return [
      new Plugin({
        key,
        props: {
          decorations: (state: EditorState) => decorationsFor(state, names()),
        },
      }),
    ]
  },
})

function decorationsFor(state: EditorState, names: ReadonlySet<string>): DecorationSet {
  if (names.size === 0) return DecorationSet.empty

  const found: Decoration[] = []
  state.doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return
    COMMAND.lastIndex = 0
    for (const match of node.text.matchAll(COMMAND)) {
      const name = match[2] ?? ''
      if (!names.has(name.toLowerCase())) continue
      // `index` is at the whitespace the match had to start with; the `/` is after it.
      const at = (match.index ?? 0) + (match[1]?.length ?? 0)
      found.push(
        Decoration.inline(pos + at, pos + at + name.length + 1, { class: 'cmd-text' }),
      )
    }
  })
  return DecorationSet.create(state.doc, found)
}
