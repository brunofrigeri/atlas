import { useEffect, useRef, useState, type JSX } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { EffortLevel, ModelChoice, PermissionMode, SessionSummary } from '@shared/types'
import { invoke } from '../bridge'
import { errorMessage } from '../data'

/**
 * How this session runs: model, effort, and permission mode — one control, opened from one chip.
 *
 * It is a popover and not three selects in the header for the reason the header had become the
 * example of: a row of dropdowns you change once a week does not deserve permanent space next to
 * the thing you read every minute. The chip says what is in force; the panel is where you change it.
 *
 * The model list comes from the running session (`sessions.models`), never from a list kept here.
 */
export function RunPicker({ session }: { session: SessionSummary }): JSX.Element {
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const [models, setModels] = useState<ModelChoice[]>([])
  const [error, setError] = useState('')
  const box = useRef<HTMLDivElement>(null)

  /*
   * Asked for when the panel opens, not on mount: it warms the subprocess, and doing that for every
   * session you glance at would start a Claude Code per click of the sidebar. Opening the panel is
   * a deliberate act, and starting the subprocess still spends nothing until a prompt is sent.
   */
  useEffect(() => {
    if (!open) return
    let live = true
    invoke('sessions.models', { sessionId: session.id, warm: true })
      .then((rows) => live && setModels(rows))
      .catch((caught) => live && setError(errorMessage(caught)))
    return () => {
      live = false
    }
  }, [open, session.id])

  // Click-away and Escape, so the panel behaves like every other popover rather than needing the
  // same chip clicked again.
  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && setOpen(false)
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  const current = models.find((model) => model.value === session.model)
  const efforts: EffortLevel[] = current?.efforts ?? ['low', 'medium', 'high', 'xhigh', 'max']

  async function set(model: string | '', effort: EffortLevel | ''): Promise<void> {
    setError('')
    try {
      await invoke('sessions.setModel', { id: session.id, model, effort })
      await client.invalidateQueries({ queryKey: ['sessions.get'] })
    } catch (caught) {
      setError(errorMessage(caught))
    }
  }

  async function setMode(mode: PermissionMode): Promise<void> {
    setError('')
    try {
      await invoke('sessions.setPermissionMode', { id: session.id, mode })
      await client.invalidateQueries({ queryKey: ['sessions.get'] })
    } catch (caught) {
      setError(errorMessage(caught))
    }
  }

  return (
    <div className="runpick" ref={box}>
      <button className="chip-btn" onClick={() => setOpen((was) => !was)} title="Model, effort, mode">
        {session.model ?? 'default model'}
        {session.effort ? ` · ${session.effort}` : ''}
        <span className="caret">▾</span>
      </button>

      {open && (
        <div className="runpick-panel">
          <div className="pick-label">Model</div>
          {/* Only when the SDK's own list has no `default` row of its own — it usually does, and two
              rows that both mean "whatever the CLI picks" is a choice nobody can make. */}
          {!models.some((model) => model.value === 'default') && (
            <button
              className={session.model ? 'pick' : 'pick on'}
              onClick={() => void set('', session.effort ?? '')}
            >
              <span className="nm">Claude Code's default</span>
              <span className="muted">whatever the CLI picks for this folder</span>
            </button>
          )}
          {models.map((model) => (
            <button
              key={model.value}
              className={model.value === session.model ? 'pick on' : 'pick'}
              onClick={() => void set(model.value, session.effort ?? '')}
            >
              <span className="nm">{model.displayName}</span>
              <span className="muted">{model.description}</span>
            </button>
          ))}
          {models.length === 0 && !error && <div className="muted pad">asking the session…</div>}

          <div className="pick-label">Effort</div>
          <div className="pick-row">
            <button
              className={session.effort ? 'btn sm' : 'btn sm on'}
              onClick={() => void set(session.model ?? '', '')}
            >
              default
            </button>
            {efforts.map((level) => (
              <button
                key={level}
                className={level === session.effort ? 'btn sm on' : 'btn sm'}
                onClick={() => void set(session.model ?? '', level)}
              >
                {level}
              </button>
            ))}
          </div>

          <div className="pick-label">Permissions</div>
          <div className="pick-row">
            {MODES.map(([mode, label]) => (
              <button
                key={mode}
                className={mode === session.permissionMode ? 'btn sm on' : 'btn sm'}
                onClick={() => void setMode(mode)}
              >
                {label}
              </button>
            ))}
          </div>

          {error && <div className="errbox">{error}</div>}
        </div>
      )}
    </div>
  )
}

const MODES: [PermissionMode, string][] = [
  ['default', 'ask'],
  ['acceptEdits', 'accept edits'],
  ['plan', 'plan'],
  ['bypassPermissions', 'bypass'],
]
