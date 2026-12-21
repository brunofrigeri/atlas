import { useState, type JSX } from 'react'
import { invoke } from '../bridge'
import { errorMessage, useCommandQuery } from '../data'

/**
 * Diagnostics (M5's error states).
 *
 * The failures this screen names all surface somewhere far from their cause: a session that dies on
 * its first turn, a review queue that is permanently empty, a worktree command that fails on a git
 * that is not there. Each row says what is wrong *and how to fix it* — the fix is the only part
 * that saves anyone time.
 *
 * It runs on demand, not on startup: the credential rows run each project's `${cmd:…}` helper, and
 * that is a thing to do when someone asks, not on every launch.
 */
export function Diagnostics(): JSX.Element {
  const health = useCommandQuery('health', undefined)
  const [rows, setRows] = useState<Awaited<ReturnType<typeof run>> | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function run() {
    return invoke('diagnostics.run', undefined)
  }

  async function check(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      setRows(await run())
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  const bad = (rows ?? []).filter((row) => row.status !== 'ok')

  return (
    <div className="page">
      <div className="page-head">
        <h1>Diagnostics</h1>
        <span className="spacer" />
        <button className="btn primary sm" disabled={busy} onClick={() => void check()}>
          {busy ? 'Checking…' : rows ? 'Check again' : 'Run checks'}
        </button>
      </div>
      <div className="page-sub">
        What has to be true for sessions, worktrees and pull requests to work. Running the checks
        asks each project’s credential helper, which is why it is a button.
      </div>

      {error && <div className="errbox">{error}</div>}

      {rows && (
        <div className="sect">
          <div className="sect-h">
            <h2>Checks</h2>
            <span>
              {bad.length === 0
                ? 'everything the app needs is in place'
                : `${bad.length} need${bad.length === 1 ? 's' : ''} attention`}
            </span>
          </div>
          {rows.map((row) => (
            <div className="row r-diag" key={row.id}>
              <span className={`dot ${row.status === 'ok' ? 'ok' : row.status === 'warn' ? 'run' : 'err'}`} />
              <div>
                <div className="nm">{row.label}</div>
                <div className="mono muted">{row.detail}</div>
                {row.fix && <div className="muted fix">{row.fix}</div>}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="sect">
        <div className="sect-h">
          <h2>Build</h2>
          <span>what this window is running</span>
        </div>
        {health.data && (
          <div className="kv">
            <div>app version</div>
            <div>{health.data.version}</div>
            <div>electron</div>
            <div className="mono">{health.data.electron}</div>
            <div>node</div>
            <div className="mono">{health.data.node}</div>
            <div>chrome</div>
            <div className="mono">{health.data.chrome}</div>
            <div>database</div>
            <div className="mono">{health.data.dbPath}</div>
            <div>schema version</div>
            <div className="mono">{health.data.schemaVersion}</div>
            <div>started</div>
            <div className="mono">{health.data.startedAt}</div>
          </div>
        )}
        {health.error && <div className="errbox">{errorMessage(health.error)}</div>}
      </div>
    </div>
  )
}
