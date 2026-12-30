import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type MutableRefObject,
} from 'react'
import { EditorContent, useEditor } from '@tiptap/react'
import type { Editor, JSONContent } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import Placeholder from '@tiptap/extension-placeholder'
import type { SlashCommand as SlashCommandItem } from '@shared/types'
import { tokenAt, type CompletionToken } from '@shared/composer-complete'
import { COMMAND_NODE, docToPrompt, FILE_NODE, type PromptNode } from '@shared/prompt-doc'
import { invoke } from '../bridge'
import { useQueryClient } from '@tanstack/react-query'
import { useCommandQuery } from '../data'
import { clearDraft, readDraft, writeDraft } from '../draft'
import { FileReference, SlashCommand } from './prompt/prompt-nodes'
import { CommandHighlight } from './prompt/command-highlight'

/**
 * The message box: a TipTap editor, so a file reference and a slash command are *nodes* rather than
 * runs of characters. Rewrite the sentence around a path and the path is still a path.
 *
 * Everything the model receives still comes out as text (`docToPrompt`) — the pills are how the
 * prompt reads on screen, not a different protocol.
 *
 * Lists are on, and they are the one kind of formatting that is: typing `- ` starts a bullet,
 * `1. ` a numbered item, and Tab / Shift+Tab move an item in and out. Structure is the part of a
 * prompt that carries meaning — a list of five things asked as five bullets is read as five things
 * — and `docToPrompt` sends them back out as markdown, so nothing is lost on the way.
 *
 * Bold, code, headings and blockquote stay off. Their input rules would eat the markdown someone
 * types *for the model*: `**important**` would become bold text and serialise back as `important`,
 * silently dropping the emphasis from the prompt.
 */

/**
 * How many rows the menu draws at once. Claude Code shows about two dozen and counts the rest as
 * `↓ N more`; the whole list stays reachable by arrowing down. Cutting the *list* short instead,
 * which this did before, hides commands the project owns.
 */
const VISIBLE_ROWS = 24

/**
 * How long after the last keystroke the draft is written. Long enough that typing a sentence is one
 * write rather than forty, short enough that nothing plausible happens between the last character
 * and navigating away.
 */
const SAVE_AFTER_MS = 400

export function Composer({
  sessionId,
  running,
  costLabel,
  onSend,
  onInterrupt,
  restoreRef,
}: {
  sessionId: string
  running: boolean
  /** Shown next to Send. Formatted by the screen, which owns what a session costs. */
  costLabel: string
  /** Given the serialised prompt. The editor owns the draft; the screen owns the sending. */
  onSend: (prompt: string) => void
  onInterrupt: () => void
  /** Filled with a way to put a prompt back in the box — used when sending failed. */
  restoreRef?: MutableRefObject<((prompt: string) => void) | null>
}): JSX.Element {
  const [token, setToken] = useState<CompletionToken | null>(null)
  const [cursor, setCursor] = useState(0)
  const [files, setFiles] = useState<string[]>([])
  const [empty, setEmpty] = useState(true)
  /** How many files are being copied right now, and why the last attempt failed. */
  const [attaching, setAttaching] = useState(0)
  const [attachError, setAttachError] = useState('')
  /** Whether something draggable is over the box, for the drop outline. */
  const [over, setOver] = useState(false)
  const client = useQueryClient()

  /*
   * Asked per session, because the running subprocess is what knows the real list — built-ins
   * included. `warm: true` starts that subprocess when the menu is first opened: before it runs,
   * all that can be known is what is on disk, which is skills and command files and none of
   * `/status`, `/usage` or `/context`.
   */
  const commands = useCommandQuery('sessions.commands', { sessionId })

  /*
   * Opening the menu for the first time starts the subprocess, in the background, and refreshes the
   * list when it answers. Two steps rather than one await: the disk list is on screen immediately,
   * and the built-ins fill in a second later instead of the menu hanging empty while Claude Code
   * boots.
   */
  const warmed = useRef(false)
  useEffect(() => {
    if (token?.kind !== 'slash' || warmed.current) return
    warmed.current = true
    void invoke('sessions.commands', { sessionId, warm: true })
      .then((full) => client.setQueryData(['sessions.commands', { sessionId }], full))
      .catch(() => {
        // No subprocess, no built-ins: the disk list is still a usable menu.
      })
  }, [token?.kind, sessionId, client])

  /**
   * Every name and alias this session will actually run, for the highlighter.
   *
   * Aliases included because typing `/cost` runs `/usage`: a command that works has to *look* like
   * one, or the highlight becomes a thing you learn to distrust.
   */
  const commandNames = useRef<Set<string>>(new Set())
  commandNames.current = useMemo(() => {
    const names = new Set<string>()
    for (const command of commands.data ?? []) {
      names.add(command.name.toLowerCase())
      for (const alias of command.aliases ?? []) names.add(alias.toLowerCase())
    }
    return names
  }, [commands.data])

  // The menu's state has to be readable from a ProseMirror keymap, which is built once and does not
  // see React state. A ref is the bridge.
  const menu = useRef<{ token: CompletionToken | null; options: Option[]; cursor: number }>({
    token: null,
    options: [],
    cursor: 0,
  })

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        blockquote: false,
        bold: false,
        code: false,
        codeBlock: false,
        heading: false,
        horizontalRule: false,
        italic: false,
        strike: false,
        link: false,
      }),
      Placeholder.configure({
        placeholder: () =>
          running ? 'Claude is working — your message queues' : 'Message Claude…',
      }),
      FileReference,
      SlashCommand,
      // Reads the ref, not a captured value: the extension is built once and the command list
      // arrives a second later.
      CommandHighlight.configure({ names: () => commandNames.current }),
    ],
    editorProps: {
      attributes: { class: 'prompt-input' },
      handleKeyDown: (_view, event) => handleKeyDown(event),
      handleDrop: (_view, event) => takeFiles((event as DragEvent).dataTransfer),
      handlePaste: (_view, event) => takeFiles(event.clipboardData),
    },
    onUpdate: ({ editor: current }) => {
      setEmpty(current.isEmpty)
      resync(current)
      saveSoon(current)
    },
    onSelectionUpdate: ({ editor: current }) => resync(current),
  })

  /*
   * The draft survives leaving the screen.
   *
   * Every screen unmounts on navigation (`App.tsx`), and the draft lives in the editor rather than
   * in React state — deliberately, see the screen's `send` — so without this it dies with the
   * component. What is stored is `getJSON()`, not text: the pills have to come back as pills.
   *
   * `owner` is which session the content in the box belongs to. It is not always `sessionId`: the
   * conversation is not keyed by session, so switching sessions in the sidebar hands this same
   * editor instance a new `sessionId`, and a draft written under the new id would be the *previous*
   * session's message.
   */
  const owner = useRef<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const flush = useCallback((current: Editor | null): void => {
    if (timer.current) {
      clearTimeout(timer.current)
      timer.current = null
    }
    const id = owner.current
    if (!current || !id) return
    writeDraft(id, current.isEmpty ? null : (current.getJSON() as JSONContent))
  }, [])

  const saveSoon = useCallback(
    (current: Editor): void => {
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => {
        timer.current = null
        flush(current)
      }, SAVE_AFTER_MS)
    },
    [flush],
  )

  useEffect(() => {
    if (!editor || owner.current === sessionId) return
    // Hand the outgoing session its draft before taking the box away from it.
    if (owner.current) flush(editor)
    owner.current = sessionId
    const stored = readDraft(sessionId)
    // `emitUpdate: false` so restoring does not fire `onUpdate` and immediately rewrite what was
    // just read back out again.
    if (stored) editor.commands.setContent(stored, { emitUpdate: false })
    else editor.commands.clearContent()
    setEmpty(editor.isEmpty)
  }, [editor, sessionId, flush])

  // Unmount is the case this whole mechanism exists for: navigating away is what used to lose it.
  useEffect(() => {
    return () => flush(editor)
  }, [editor, flush])

  /** The text before the caret, with pills already in their token form — what `tokenAt` reads. */
  function textBeforeCaret(current: Editor): string {
    return current.state.doc.textBetween(0, current.state.selection.from, '\n', (node) =>
      node.type.name === FILE_NODE
        ? `@${node.attrs.path} `
        : node.type.name === COMMAND_NODE
          ? `/${node.attrs.name} `
          : '',
    )
  }

  const resync = useCallback((current: Editor): void => {
    const before = textBeforeCaret(current)
    const next = tokenAt(before, before.length)
    setToken(next)
    setCursor(0)
  }, [])

  useEffect(() => {
    if (token?.kind !== 'file') return
    let live = true
    void invoke('sessions.files', { sessionId, query: token.query })
      .then((paths) => {
        if (live) setFiles(paths)
      })
      .catch(() => {
        if (live) setFiles([])
      })
    return () => {
      live = false
    }
  }, [token?.kind, token?.query, sessionId])

  const options = useMemo<Option[]>(() => {
    if (!token) return []
    if (token.kind === 'file') {
      return files.map((path) => ({ kind: 'file' as const, value: path, label: path, hint: '' }))
    }
    const needle = token.query.toLowerCase()
    return (commands.data ?? [])
      .filter(
        (command) =>
          command.name.toLowerCase().includes(needle) ||
          // `/cost` and `/stats` both run `/usage`: typing an alias has to find the row it runs.
          (command.aliases ?? []).some((alias) => alias.toLowerCase().includes(needle)),
      )
      .map((command) => ({
        kind: 'slash' as const,
        value: command.name,
        label: `/${command.name}`,
        hint: command.description,
        tag: tagOf(command),
      }))
  }, [token, files, commands.data])

  const open = Boolean(token) && options.length > 0
  menu.current = { token, options, cursor }

  /**
   * Replace the typed token with a node.
   *
   * The token is always plain text — the triggers cannot fire inside a pill — so its length in
   * characters is its length in document positions, and the range can be computed from the caret.
   */
  const accept = useCallback(
    (option: Option, current: Editor, active: CompletionToken): void => {
      const at = current.state.selection.from
      const from = at - (active.end - active.start)
      current
        .chain()
        .focus()
        .deleteRange({ from, to: at })
        .insertContent([
          option.kind === 'file'
            ? { type: FILE_NODE, attrs: { path: option.value } }
            : { type: COMMAND_NODE, attrs: { name: option.value } },
          { type: 'text', text: ' ' },
        ])
        .run()
      setToken(null)
    },
    [],
  )

  function handleKeyDown(event: KeyboardEvent): boolean {
    // Mid-composition (Japanese, Chinese, Korean input), Enter commits the candidate the IME is
    // showing. Sending the message on that keystroke would send a half-typed word and steal the
    // commit — `isComposing` is the only reliable signal, so nothing below runs during one.
    if (event.isComposing || event.keyCode === 229) return false

    const current = editor
    const state = menu.current
    const active = state.options[Math.min(state.cursor, state.options.length - 1)]

    if (current && state.token && active) {
      if (event.key === 'ArrowDown') {
        setCursor((at) => (at + 1) % state.options.length)
        return true
      }
      if (event.key === 'ArrowUp') {
        setCursor((at) => (at - 1 + state.options.length) % state.options.length)
        return true
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey && !event.metaKey)) {
        accept(active, current, state.token)
        return true
      }
      if (event.key === 'Escape') {
        // Only the menu closes. Esc-Esc interrupts a turn from a window listener, so this one
        // press must not reach it.
        event.stopPropagation()
        setToken(null)
        return true
      }
    }

    /*
     * Tab indents, once the completion menu above has had its turn at it.
     *
     * In a list it moves the item a level in or out, which is what Tab means in every editor that
     * has lists. Anywhere else it inserts a real tab rather than walking the focus out of the box —
     * `docToPrompt` strips indentation that is only typed, so this is free to be literal.
     *
     * Shift+Tab outside a list is left alone: it is how you get back out of the composer.
     */
    if (event.key === 'Tab' && current) {
      if (current.isActive('listItem')) {
        const moved = event.shiftKey
          ? current.chain().focus().liftListItem('listItem').run()
          : current.chain().focus().sinkListItem('listItem').run()
        // The first item of a list cannot sink — there is nothing above it to sink under. Swallow
        // the key anyway: moving focus out of the box is not what the press meant.
        if (!moved && event.shiftKey) return false
        return true
      }
      if (!event.shiftKey) {
        current.commands.insertContent('\t')
        return true
      }
      return false
    }

    /*
     * Enter in a list makes the next item instead of sending. Writing a three-item list is the
     * whole point of having lists, and it is not possible if the first Enter posts the message.
     *
     * The way out is the one every editor uses: Enter on an empty item lifts you out of the list,
     * so Enter-Enter ends the list and the next Enter sends. ⌘Enter still sends from anywhere,
     * which is the escape hatch for someone who does not want to count their keystrokes.
     */
    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && current?.isActive('listItem')) {
      const split = current.chain().focus().splitListItem('listItem').run()
      if (!split) current.chain().focus().liftListItem('listItem').run()
      return true
    }

    // Enter sends, Shift+Enter is a newline, ⌘Enter sends too.
    if (event.key === 'Enter' && (event.metaKey || !event.shiftKey)) {
      send()
      return true
    }
    return false
  }

  /**
   * Files dropped on the box, or pasted into it.
   *
   * Returns whether the event was ours. `false` lets ProseMirror do what it always did — a dropped
   * URL, a paste of text — so this only ever takes over when there are actual files involved.
   *
   * The work itself cannot be awaited here (ProseMirror wants a synchronous verdict), so it is
   * started and the event is claimed. The pills appear a moment later, which is also roughly how
   * long reading a screenshot off disk takes.
   */
  function takeFiles(data: DataTransfer | null): boolean {
    const dropped = [...(data?.files ?? [])]
    if (dropped.length === 0) return false
    void attach(dropped)
    return true
  }

  const attach = useCallback(
    async (dropped: File[]): Promise<void> => {
      if (!editor) return
      setAttaching(dropped.length)
      setAttachError('')
      try {
        for (const file of dropped) {
          /*
           * The bytes, not the path. Electron stopped exposing `File.path` to the renderer, and a
           * pasted screenshot never had one — copying is the only route that works for both, and it
           * is the route that keeps the prompt valid after the original is moved or deleted.
           */
          const bytes = new Uint8Array(await file.arrayBuffer())
          const path = await invoke('sessions.attach', {
            sessionId,
            name: file.name || 'pasted',
            bytes,
          })
          // The same pill the `@` menu inserts: an attachment is a file reference, and the model
          // reads it as the identical `@path`. One mechanism, not two.
          editor
            .chain()
            .focus()
            .insertContent([
              { type: FILE_NODE, attrs: { path } },
              { type: 'text', text: ' ' },
            ])
            .run()
        }
      } catch (caught) {
        setAttachError(caught instanceof Error ? caught.message : String(caught))
      } finally {
        setAttaching(0)
      }
    },
    [editor, sessionId],
  )

  const send = useCallback((): void => {
    if (!editor) return
    const prompt = docToPrompt(editor.getJSON() as PromptNode)
    if (!prompt) return
    editor.commands.clearContent(true)
    setEmpty(true)
    // Sent is not a draft. The pending timer goes with it, or it would write the cleared box back a
    // moment later — harmless, but it would also undo a `restoreRef` that lands in between.
    if (timer.current) {
      clearTimeout(timer.current)
      timer.current = null
    }
    clearDraft(sessionId)
    onSend(prompt)
  }, [editor, onSend, sessionId])

  useEffect(() => {
    if (!restoreRef) return
    // Plain text, not the original document: a send that failed is rare, and restoring the words is
    // what matters. The pills can be re-picked.
    restoreRef.current = (prompt: string) => {
      editor?.commands.setContent(prompt)
      editor?.commands.focus('end')
      setEmpty(false)
    }
    return () => {
      restoreRef.current = null
    }
  }, [editor, restoreRef])

  /*
   * Nudge the view when something outside the document changes what it should draw.
   *
   * Both of these are extensions built once, reading state they do not own: the placeholder depends
   * on whether a turn is running, and the command highlighter on a list that arrives from the
   * subprocess a second after the box is usable. Decorations are only recomputed on a transaction,
   * so an empty one is how a `/status` already typed lights up when the answer lands — rather than
   * staying grey until the next keystroke.
   */
  useEffect(() => {
    editor?.view.dispatch(editor.state.tr)
  }, [running, editor, commands.data])

  return (
    <footer className="composer">
      <div
        className={over ? 'composer-box over' : 'composer-box'}
        /*
         * The outline is the whole affordance: a box that does not react to a file held over it
         * reads as a box that will not take one. `dragover` has to be cancelled or the window
         * navigates to the dropped file instead, which in an Electron app means the UI is simply
         * replaced by the image.
         */
        onDragOver={(event) => {
          if (![...event.dataTransfer.types].includes('Files')) return
          event.preventDefault()
          setOver(true)
        }}
        onDragLeave={(event) => {
          // Only when the pointer left the box itself, not when it crossed onto a child of it.
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false)
        }}
        onDrop={() => setOver(false)}
      >
        {open && token && editor && (
          <div className="completions" role="listbox">
          {windowOf(options, cursor).map(({ option, index }) => (
            <button
              key={option.value}
              role="option"
              aria-selected={index === cursor}
              className={index === cursor ? 'completion on' : 'completion'}
              // Accept before focus moves: the editor owns the caret this replaces.
              onPointerDown={(event) => {
                event.preventDefault()
                accept(option, editor, token)
              }}
              // Real pointer movement moves the highlight, not mere hover: a menu opening under a
              // resting pointer fires a zero-movement mousemove, and rows sliding under it during
              // arrow-key navigation would otherwise steal the selection (orca's rule).
              onMouseMove={(event) => {
                if (event.movementX !== 0 || event.movementY !== 0) setCursor(index)
              }}
            >
              {/* The caret marks the row the keys act on, exactly as the CLI's menu does. */}
              <span className="completion-mark">{index === cursor ? '❯' : ''}</span>
              <span className="completion-name">{option.label}</span>
              <span className="completion-hint">{option.hint}</span>
            </button>
          ))}
          {options.length > VISIBLE_ROWS && (
            <div className="completion-more">↓ {options.length - VISIBLE_ROWS} more</div>
          )}
        </div>
      )}
        <EditorContent editor={editor} className="prompt" />
        {/* Said only while it is true. A standing "drop files here" hint under every message box is
            a label on a box that is mostly used for typing. */}
        {over && <div className="dropnote">Drop to attach</div>}
        {attaching > 0 && (
          <div className="dropnote">
            Attaching {attaching === 1 ? 'a file' : `${attaching} files`}…
          </div>
        )}
        {attachError && <div className="errbox">{attachError}</div>}
      </div>
      <div className="composer-side">
        {/* Cost in USD only above the composer (SPEC §10): the token breakdown lives in the
            inspector, and a number nobody can act on does not belong next to the send button. */}
        <span className="muted mono">{costLabel}</span>
        {running ? (
          <button className="btn" onClick={onInterrupt}>
            Stop
          </button>
        ) : (
          <button className="btn primary" disabled={empty} onClick={() => send()}>
            Send
          </button>
        )}
      </div>
    </footer>
  )
}

/**
 * The slice of the list to draw, keeping the highlighted row inside it.
 *
 * The menu scrolls with the selection instead of clipping the list: a command you own must not
 * become unreachable because twenty others sort above it.
 */
function windowOf(options: Option[], cursor: number): { option: Option; index: number }[] {
  const start = Math.max(0, Math.min(cursor - VISIBLE_ROWS + 1, options.length - VISIBLE_ROWS))
  return options
    .slice(start, start + VISIBLE_ROWS)
    .map((option, offset) => ({ option, index: start + offset }))
}

interface Option {
  kind: 'file' | 'slash'
  value: string
  label: string
  hint: string
  tag?: string
}

/** Where the command came from, in the one word that matters: a project skill is the house's. */
function tagOf(command: SlashCommandItem): string {
  if (command.source === 'project') return 'project'
  if (command.source === 'plugin') return 'plugin'
  return command.kind === 'skill' ? 'skill' : 'command'
}
