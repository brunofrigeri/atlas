import { useMemo, useState, type JSX } from 'react'
import { useNavigate } from 'react-router-dom'
import { sessionRoute } from '@shared/session-route'
import type { SessionPlace } from '@shared/types'
import { invoke } from '../bridge'
import { errorMessage, useCommandQuery } from '../data'
import { groupSessions } from '@shared/session-groups'
import { ago, usageSummary } from '../format'
import { SessionTitle } from '../components/SessionTitle'

/**
 * Chat: every session in atlas, newest first, grouped by where it lives — project, then sub-project,
 * then sub-ticket, with the project's own ticket-less sessions in a group of their own.
 *
 * The hierarchy screens (Projects → Project → Sub-project) answer "what is this project doing".
 * This one answers the other question: "where was I". Opening a row goes to the same chat screen the
 * hierarchy would have reached, with the session already selected.
 */
export function Sessions(): JSX.Element {
  const navigate = useNavigate()
  const { data: sessions, error } = useCommandQuery('sessions.all', undefined)

  const groups = useMemo(() => groupSessions(sessions ?? []), [sessions])
  const { data: projects } = useCommandQuery('projects.list', undefined)

  return (
    <div className="page">
      <div className="page-head">
        <h1>Chat</h1>
      </div>
      <div className="page-sub">Every session, newest first, under the work it belongs to.</div>

      {error && <div className="errbox">{errorMessage(error)}</div>}

      {sessions?.length === 0 && (
        <div className="empty">
          No sessions yet. Open a project and start one — it costs nothing until you send something.
        </div>
      )}

      {(projects ?? []).map((project) => (
        <CatchUp key={project.id} projectId={project.id} name={project.name} />
      ))}

      {groups.map((project) =>
        project.tickets.map((ticket) => (
          <section key={`${project.projectId}/${ticket.ticketId}`} className="session-group">
            <div className="group-head">
              <span className="nm">{project.projectName}</span>
              <span className="muted"> › {ticket.label}</span>
              <span className="spacer" />
              <span className="muted">{ticket.sessions.length}</span>
            </div>
            {ticket.sessions.map((session) => (
            <div
              key={session.id}
              className="row r-session"
              onClick={() => navigate(chatRoute(session))}
              onKeyDown={(e) => e.key === 'Enter' && navigate(chatRoute(session))}
              role="button"
              tabIndex={0}
            >
              <div>
                <SessionTitle
                  sessionId={session.id}
                  title={session.title}
                  className="nm"
                />
                <div className="mono muted">
                  {session.ticketKey ?? 'no ticket'} · {session.state}
                </div>
              </div>
              <div className="muted">{ago(session.lastActivityAt)}</div>
              <div className="usage mono muted" style={{ gridColumn: 'span 2' }}>
                {usageSummary(session.usage)}
              </div>
            </div>
            ))}
          </section>
        )),
      )}
    </div>
  )
}

/**
 * The catch-up session for one project: the session you ask what happened in all the others.
 *
 * It is drawn above the groups and never inside them. It is a project session by shape, so it would
 * otherwise sit at the top of its own project's list — and being the thing you open *to read the
 * list* it is almost always the most recently active session there.
 */
function CatchUp({ projectId, name }: { projectId: string; name: string }): JSX.Element {
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function open(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      // Create-or-return: the first click makes it, every click after opens the same one, so the
      // history of what you have been told builds up in one place.
      const session = await invoke('sessions.catchUp', { projectId })
      navigate(sessionRoute({ ...session, subProjectId: null }))
    } catch (caught) {
      setError(errorMessage(caught))
      setBusy(false)
    }
  }

  return (
    <div className="catchup">
      <button className="row r-catchup" disabled={busy} onClick={() => void open()}>
        <span className="mark">✳</span>
        <div>
          <div className="nm">Catch up on {name}</div>
          <div className="muted">
            Ask what moved while you were away. It is briefed with every other session in the
            project and links back to them.
          </div>
        </div>
        <span className="go">›</span>
      </button>
      {error && <div className="errbox">{error}</div>}
    </div>
  )
}

/** The route the hierarchy would have used to reach this session (shared with main). */
function chatRoute(session: SessionPlace): string {
  return sessionRoute(session)
}
