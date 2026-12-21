import { useEffect, useRef, useState, type JSX } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { invoke } from '../bridge'

/**
 * A session's name, renamable in place.
 *
 * A session starts untitled — the first prompt is not always a good name for what the session turns
 * out to be about — so the name has to be editable wherever the session is listed. Double-click, or
 * the pencil, then Enter to keep it and Escape to drop it. An empty name clears back to untitled
 * rather than storing a blank string.
 */
export function SessionTitle({
  sessionId,
  title,
  className,
}: {
  sessionId: string
  title: string | null
  className?: string
}): JSX.Element {
  const client = useQueryClient()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(title ?? '')
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (editing) input.current?.select()
  }, [editing])

  function open(): void {
    setDraft(title ?? '')
    setEditing(true)
  }

  async function commit(): Promise<void> {
    setEditing(false)
    if (draft.trim() === (title ?? '')) return
    await invoke('sessions.rename', { id: sessionId, title: draft })
    await client.invalidateQueries({ queryKey: ['sessions.list'] })
    await client.invalidateQueries({ queryKey: ['sessions.all'] })
    await client.invalidateQueries({ queryKey: ['sessions.get'] })
  }

  if (editing) {
    return (
      <input
        ref={input}
        className="title-edit"
        value={draft}
        placeholder="Name this session"
        onChange={(e) => setDraft(e.target.value)}
        // The row underneath is clickable and the list has its own ⌘1…⌘9 keys; while a name is
        // being typed none of that should fire.
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter') void commit()
          if (e.key === 'Escape') setEditing(false)
        }}
        onBlur={() => void commit()}
      />
    )
  }

  return (
    <span className={className} onDoubleClick={open}>
      {title ?? <span className="muted">Untitled session</span>}{' '}
      <span
        className="pencil"
        title="Rename"
        role="button"
        tabIndex={0}
        onClick={(e) => {
          e.stopPropagation()
          open()
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.stopPropagation()
            open()
          }
        }}
      >
        ✎
      </span>
    </span>
  )
}
