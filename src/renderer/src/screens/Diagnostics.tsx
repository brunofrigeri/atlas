import { useState, type JSX } from 'react'
import { invoke } from '../bridge'
import { errorMessage, useCommandQuery } from '../data'
import { useUpdateStatus } from '../update'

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

      <UpdateSection />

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

/**
 * Where an update stands, and the one button that applies it.
 *
 * The restart is disabled with its reason spelled out rather than hidden: "Restart to update" that
 * silently does nothing while three sessions run is worse than no button, and the reason names the
 * count so there is something to go and do about it.
 */
function UpdateSection(): JSX.Element {
  const { status, blocked, check, install } = useUpdateStatus()
  const [refused, setRefused] = useState('')

  const line = (): string => {
    if (!status) return 'Asking…'
    if (status.state === 'checking') return 'Checking for an update…'
    if (status.state === 'available') return `Found ${status.availableVersion}. Downloading…`
    if (status.state === 'downloading') return `Downloading ${status.availableVersion} — ${status.percent ?? 0}%`
    if (status.state === 'ready') return `Version ${status.availableVersion} is ready to install.`
    if (status.state === 'error') return status.message ?? 'The update failed.'
    return status.message ?? 'Up to date.'
  }

  return (
    <div className="sect">
      <div className="sect-h">
        <h2>Updates</h2>
        <span>checked on launch, then every six hours</span>
      </div>
      <div className="row r-diag">
        <span
          className={`dot ${
            status?.state === 'error' ? 'err' : status?.state === 'ready' ? 'ok' : 'idle'
          }`}
        />
        <div>
          <div className="nm">{line()}</div>
          {status && <div className="mono muted">running {status.currentVersion}</div>}
          {refused && <div className="muted fix">{refused}</div>}
        </div>
        <span className="spacer" />
        <button className="btn sm" onClick={check}>
          Check now
        </button>
        <button
          className="btn primary sm"
          disabled={Boolean(blocked)}
          // The title carries the reason for anyone who cannot see a disabled button's styling.
          title={blocked ?? 'Relaunch into the new version'}
          onClick={() => void install().then((reason) => setRefused(reason ?? ''))}
        >
          Restart to update
        </button>
      </div>
    </div>
  )
}
