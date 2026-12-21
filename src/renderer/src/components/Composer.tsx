import { useEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent } from 'react'
import type { SlashCommand } from '@shared/types'
import { applyCompletion, tokenAt, type CompletionToken } from '@shared/composer-complete'
import { invoke } from '../bridge'
import { useCommandQuery } from '../data'

/**
 * The message box, with the two completions `claude` has: `/` for skills and commands, `@` for
 * files in the session's own working directory.
 *
 * The menu owns Enter, Tab, the arrows and Escape *only while it is open*. That is the whole design
 * problem here: Enter sends a message, Escape twice interrupts a turn, and an autocomplete that
 * swallowed either of those permanently would be worse than having none.
 */

const MAX_ROWS = 10

export function Composer({
  sessionId,
  projectId,
  text,
  running,
  onChange,
  onSend,
}: {
  sessionId: string
  projectId: string
  text: string
  running: boolean
  onChange: (next: string) => void
  onSend: () => void
}): JSX.Element {
  const area = useRef<HTMLTextAreaElement>(null)
  const [token, setToken] = useState<CompletionToken | null>(null)
  const [cursor, setCursor] = useState(0)
  const [files, setFiles] = useState<string[]>([])

  const commands = useCommandQuery('sessions.commands', { projectId })

  // Files are asked for per query rather than held in the renderer: the list is the repo's, it
  // changes under us, and main already caches it for a few seconds.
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
    if (token.kind === 'file') return files.map((path) => ({ value: path, label: path, hint: '' }))
    const needle = token.query.toLowerCase()
    return (commands.data ?? [])
      .filter((command) => command.name.toLowerCase().includes(needle))
      .slice(0, MAX_ROWS)
      .map((command) => ({
        value: command.name,
        label: `/${command.name}`,
        hint: command.description,
        tag: tagOf(command),
      }))
  }, [token, files, commands.data])

  const open = Boolean(token) && options.length > 0
  const active = options[Math.min(cursor, options.length - 1)]

  function resync(): void {
    const element = area.current
    if (!element) return
    const next = tokenAt(element.value, element.selectionStart ?? 0)
    setToken(next)
    setCursor(0)
  }

  function accept(option: Option): void {
    if (!token) return
    const result = applyCompletion(text, token, option.value)
    onChange(result.text)
    setToken(null)
    // The caret has to be put back by hand: React re-renders the value and the browser would
    // otherwise drop the caret at the end of whatever is now in the box.
    requestAnimationFrame(() => {
      const element = area.current
      if (!element) return
      element.focus()
      element.setSelectionRange(result.caret, result.caret)
    })
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (open && active) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setCursor((at) => (at + 1) % options.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setCursor((at) => (at - 1 + options.length) % options.length)
        return
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey && !event.metaKey)) {
        event.preventDefault()
        accept(active)
        return
      }
      if (event.key === 'Escape') {
        // Only the menu closes. The Esc-Esc interrupt lives on `window`, so stopping propagation
        // here is what keeps the first Esc from also counting as half an interrupt.
        event.preventDefault()
        event.stopPropagation()
        setToken(null)
        return
      }
    }

    // Enter sends, Shift+Enter is a newline, ⌘Enter sends too — for fingers that learned it
    // elsewhere.
    if (event.key === 'Enter' && (event.metaKey || !event.shiftKey)) {
      event.preventDefault()
      onSend()
    }
  }

  return (
    <div className="composer-box">
      {open && (
        <div className="completions" role="listbox">
          {options.map((option, index) => (
            <button
              key={option.value}
              role="option"
              aria-selected={index === cursor}
              className={index === cursor ? 'completion on' : 'completion'}
              // `mousedown` rather than `click`: a click would blur the textarea first, and the
              // caret restore would then fight the blur.
              onMouseDown={(event) => {
                event.preventDefault()
                accept(option)
              }}
              // Real pointer movement moves the highlight, not mere hover: opening the menu under
              // a resting pointer fires a zero-movement mousemove, and rows sliding under it during
              // arrow-key navigation would otherwise steal the selection (orca's rule).
              onMouseMove={(event) => {
                if (event.movementX !== 0 || event.movementY !== 0) setCursor(index)
              }}
            >
              <span className="mono nm">{option.label}</span>
              {option.tag && <span className="tag">{option.tag}</span>}
              {option.hint && <span className="muted">{option.hint}</span>}
            </button>
          ))}
        </div>
      )}
      <textarea
        ref={area}
        value={text}
        rows={2}
        placeholder={running ? 'Claude is working — your message queues' : 'Message Claude…'}
        onChange={(event) => {
          onChange(event.target.value)
          resync()
        }}
        onKeyUp={resync}
        onClick={resync}
        onBlur={() => setToken(null)}
        onKeyDown={onKeyDown}
      />
    </div>
  )
}

interface Option {
  value: string
  label: string
  hint: string
  tag?: string
}

/** Where the command came from, in the one word that matters: a project skill is the house's. */
function tagOf(command: SlashCommand): string {
  if (command.source === 'project') return 'project'
  if (command.source === 'plugin') return 'plugin'
  return command.kind === 'skill' ? 'skill' : 'command'
}
