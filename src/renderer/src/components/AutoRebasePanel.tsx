import { useEffect, useState, type JSX } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { AutoRebaseRun, ProjectConfig } from '@shared/types'
import { atlas, invoke } from '../bridge'
import { errorMessage } from '../data'

/**
 * Auto-rebase, per project (SPEC §7): the switch, the button that runs a pass now, and what the
 * last pass did.
 *
 * Off is the default and the copy says why in one line rather than in a tooltip — a tool that
 * rewrites branch history by itself has to be asked for, with its terms visible at the moment of
 * asking.
 */
export function AutoRebasePanel({
  projectId,
  config,
}: {
  projectId: string
  config: ProjectConfig
}): JSX.Element {
  const client = useQueryClient()
  const [run, setRun] = useState<AutoRebaseRun | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // A pass can also start on its own, when a session in this project goes quiet. The panel shows
  // whatever ran last, whichever started it.
  useEffect(
    () =>
      atlas.subscribe((event) => {
        if (event.type === 'autoRebase.ran' && event.run.projectId === projectId) {
          setRun(event.run)
        }
      }),
    [projectId],
  )

  async function toggle(enabled: boolean): Promise<void> {
    setError('')
    try {
      await invoke('projects.config.set', {
        id: projectId,
        config: { ...config, autoRebaseDependents: enabled },
      })
      await client.invalidateQueries({ queryKey: ['projects.get'] })
    } catch (caught) {
      setError(errorMessage(caught))
    }
  }

  async function runNow(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      setRun(await invoke('projects.autoRebase', { id: projectId }))
      await client.invalidateQueries({ queryKey: ['projects.baseStatuses'] })
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="sect">
      <div className="sect-h">
        <h2>Auto-rebase</h2>
        <span>dependents catch up with their base on their own</span>
        <span className="spacer" />
        {config.autoRebaseDependents && (
          <button className="btn sm" disabled={busy} onClick={() => void runNow()}>
            {busy ? 'Running…' : 'Run now'}
          </button>
        )}
      </div>

      <label className="pick">
        <input
          type="checkbox"
          checked={config.autoRebaseDependents}
          onChange={(event) => void toggle(event.target.checked)}
        />
        <span>
          Rebase dependent sub-tickets when a session here goes quiet — only the clean, idle ones,
          one at a time. A conflict puts the branch back instead of leaving a rebase half-done, a
          merged base is left for you to retarget by hand, and nothing is ever pushed.
        </span>
      </label>

      {error && <div className="errbox">{error}</div>}
      {run && <RunSummary run={run} />}
    </div>
  )
}

function RunSummary({ run }: { run: AutoRebaseRun }): JSX.Element {
  const nothing = run.rebased.length === 0 && run.aborted.length === 0 && run.skipped.length === 0

  return (
    <div className="base">
      <div className="base-h">
        <span className="muted">
          {run.considered} dependent{run.considered === 1 ? '' : 's'} looked at
          {nothing ? ' — nothing to do' : ''}
        </span>
      </div>

      {run.rebased.map((entry) => (
        <div key={entry.ticketId} className="base-h">
          <span className="ok">{entry.key}</span>
          <span className="muted">
            caught up — {entry.behindBefore} commit{entry.behindBefore === 1 ? '' : 's'} replayed
          </span>
        </div>
      ))}

      {run.aborted.map((entry) => (
        <div key={entry.ticketId} className="base-h">
          <span className="err">{entry.key}</span>
          <span className="muted">
            conflicted on {entry.conflicted.join(', ') || 'unknown files'} — put back, rebase it by
            hand
          </span>
        </div>
      ))}

      {run.skipped.map((entry) => (
        <div key={`${entry.ticketId}:${entry.reason}`} className="base-h">
          <span className="muted">{entry.key || 'project'}</span>
          <span className="muted">{entry.reason}</span>
        </div>
      ))}
    </div>
  )
}
