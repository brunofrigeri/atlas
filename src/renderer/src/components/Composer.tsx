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
import type { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import Placeholder from '@tiptap/extension-placeholder'
import type { SlashCommand as SlashCommandItem } from '@shared/types'
import { tokenAt, type CompletionToken } from '@shared/composer-complete'
import { COMMAND_NODE, docToPrompt, FILE_NODE, type PromptNode } from '@shared/prompt-doc'
import { invoke } from '../bridge'
import { useQueryClient } from '@tanstack/react-query'
import { useCommandQuery } from '../data'
import { FileReference, SlashCommand } from './prompt/prompt-nodes'

/**
 * The message box: a TipTap editor, so a file reference and a slash command are *nodes* rather than
 * runs of characters. Rewrite the sentence around a path and the path is still a path.
 *
 * Everything the model receives still comes out as text (`docToPrompt`) — the pills are how the
 * prompt reads on screen, not a different protocol.
 *
 * Only prose extensions are enabled. Bold, code, headings and lists are deliberately off: their
 * input rules would eat the markdown someone types *for the model* — `**important**` would become
 * bold text and serialise back as `important`, silently dropping the emphasis from the prompt.
 */

/**
 * How many rows the menu draws at once. Claude Code shows about two dozen and counts the rest as
 * `↓ N more`; the whole list stays reachable by arrowing down. Cutting the *list* short instead,
 * which this did before, hides commands the project owns.
 */
const VISIBLE_ROWS = 24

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
        bulletList: false,
        code: false,
        codeBlock: false,
        heading: false,
        horizontalRule: false,
        italic: false,
        listItem: false,
        orderedList: false,
        strike: false,
        link: false,
      }),
      Placeholder.configure({
        placeholder: () =>
          running ? 'Claude is working — your message queues' : 'Message Claude…',
      }),
      FileReference,
      SlashCommand,
    ],
    editorProps: {
      attributes: { class: 'prompt-input' },
      handleKeyDown: (_view, event) => handleKeyDown(event),
    },
    onUpdate: ({ editor: current }) => {
      setEmpty(current.isEmpty)
      resync(current)
    },
    onSelectionUpdate: ({ editor: current }) => resync(current),
  })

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

    // Enter sends, Shift+Enter is a newline, ⌘Enter sends too.
    if (event.key === 'Enter' && (event.metaKey || !event.shiftKey)) {
      send()
      return true
    }
    return false
  }

  const send = useCallback((): void => {
    if (!editor) return
    const prompt = docToPrompt(editor.getJSON() as PromptNode)
    if (!prompt) return
    editor.commands.clearContent(true)
    setEmpty(true)
    onSend(prompt)
  }, [editor, onSend])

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

  // The placeholder depends on whether a turn is running, and the extension is built once.
  useEffect(() => {
    editor?.view.dispatch(editor.state.tr)
  }, [running, editor])

  return (
    <footer className="composer">
      <div className="composer-box">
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
