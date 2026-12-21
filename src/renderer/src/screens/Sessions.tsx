import { useMemo, type JSX } from 'react'
import { useNavigate } from 'react-router-dom'
import type { SessionPlace } from '@shared/types'
import { errorMessage, useCommandQuery } from '../data'
import { ago, billedTokens, tokens, usd } from '../format'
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

      {groups.map((group) => (
        <section key={group.key} className="session-group">
          <div className="group-head">
            <span className="nm">{group.project}</span>
            {group.where && <span className="muted"> › {group.where}</span>}
            <span className="spacer" />
            <span className="muted">{group.sessions.length}</span>
          </div>
          {group.sessions.map((session) => (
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
              <div className="usage">
                <span>{tokens(billedTokens(session.usage))}</span>
                <span className="c">tok</span>
              </div>
              <div className="usage">
                <span>{usd(session.usage.totalCostUsd)}</span>
              </div>
            </div>
          ))}
        </section>
      ))}
    </div>
  )
}

interface Group {
  key: string
  project: string
  /** The sub-project and sub-ticket, when the session has them. */
  where: string
}

/**
 * Group by place, keeping the newest-first order `sessions.all` returns: a group appears where its
 * most recent session does, so the places you are working in float to the top on their own.
 */
function groupSessions(sessions: SessionPlace[]): (Group & { sessions: SessionPlace[] })[] {
  const out = new Map<string, Group & { sessions: SessionPlace[] }>()
  for (const session of sessions) {
    const key = `${session.projectId}/${session.subProjectId ?? ''}/${session.ticketId ?? ''}`
    const where = [session.subProjectTitle, session.ticketTitle ?? session.ticketKey]
      .filter(Boolean)
      .join(' › ')
    const group = out.get(key)
    if (group) group.sessions.push(session)
    else out.set(key, { key, project: session.projectName, where, sessions: [session] })
  }
  return [...out.values()]
}

/** The route the hierarchy would have used to reach this session (see the router in `App.tsx`). */
function chatRoute(session: SessionPlace): string {
  const query = `?session=${session.id}`
  if (session.ticketId && session.subProjectId) {
    return `/p/${session.projectId}/s/${session.subProjectId}/t/${session.ticketId}${query}`
  }
  if (session.ticketId) return `/p/${session.projectId}/t/${session.ticketId}${query}`
  return `/p/${session.projectId}/sessions${query}`
}
