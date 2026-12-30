import { useState, type JSX } from 'react'
import { Link, useParams } from 'react-router-dom'
import type { SubProjectStatus } from '@shared/types'
import { invoke } from '../bridge'
import { ContextPicker } from '../components/ContextPicker'
import { NewTicketDialog } from '../components/NewTicketDialog'
import { RefreshStatuses } from '../components/RefreshStatuses'
import { StatusGroup } from '../components/StatusGroup'
import { TicketRow } from '../components/TicketRow'
import { errorMessage, useBaseStatuses, useCommandQuery } from '../data'
import {
  ago,
  billedTokens,
  progress,
  SUB_PROJECT_STATUS,
  TICKET_STATUS,
  TICKET_STATUS_ORDER,
  tokens,
  usd,
} from '../format'

/**
 * Sub-project (SPEC §3): the summary leads, then the sub-tickets grouped by status.
 *
 * The shared context document and the plans list belong on this screen too (M3). What M1 can
 * answer is the part the summary is for: how much is done, what is live, and what needs you.
 */
export function SubProject(): JSX.Element {
  const { projectId = '', subId = '' } = useParams()
  const [newTicket, setNewTicket] = useState(false)

  const { data, error, isLoading } = useCommandQuery('subProjects.get', { id: subId })
  const { data: projectDetail } = useCommandQuery('projects.get', { id: projectId })
  const baseStatuses = useBaseStatuses(projectId)

  if (error) return <div className="page"><div className="errbox">{errorMessage(error)}</div></div>
  if (isLoading || !data) return <div className="page"><div className="page-sub">Loading…</div></div>

  const { subProject, tickets } = data
  const meta = SUB_PROJECT_STATUS[subProject.status]
  const done = tickets.filter((ticket) => ticket.status === 'done').length
  const live = tickets.reduce((total, ticket) => total + ticket.liveSessionCount, 0)
  const needsYou = tickets.filter(
    (ticket) => ticket.worktree?.state === 'held' || ticket.worktree?.state === 'broken',
  ).length
  const spend = tickets.reduce((total, ticket) => total + ticket.usage.totalCostUsd, 0)
  const tokenTotal = tickets.reduce((total, ticket) => total + billedTokens(ticket.usage), 0)

  const bases = [
    ...new Set(
      tickets.map((ticket) =>
        ticket.baseType === 'ticket'
          ? (tickets.find((t) => t.id === ticket.baseTicketId)?.branch ?? 'another sub-ticket')
          : (ticket.baseBranch ?? ''),
      ),
    ),
  ].filter(Boolean)

  return (
    <div className="page">
      <div className="page-head">
        <Link className="muted" to={`/p/${projectId}`}>
          {projectDetail?.project.name ?? 'Project'}
        </Link>
        <h1>{subProject.title}</h1>
        {subProject.key && <span className="mono muted">{subProject.key}</span>}
        <StatusPicker id={subProject.id} status={subProject.status} />
        <span className="spacer" />
        <RefreshStatuses projectId={projectId} label="Refresh statuses" />
        <button className="btn primary" onClick={() => setNewTicket(true)}>
          + Sub-ticket
        </button>
      </div>
      <div className="page-sub">
        {tickets.length === 0
          ? 'No sub-tickets yet.'
          : `${tickets.length} sub-${tickets.length === 1 ? 'ticket' : 'tickets'} · opened ${ago(subProject.createdAt)}`}
        {bases.length === 1 && (
          <>
            {' · all branches based on '}
            <code>{bases[0]}</code>
          </>
        )}
      </div>

      <div className="summary">
        <p className="goal">
          {tickets.length === 0
            ? 'Add the sub-tickets that make up this work. Each one gets its own branch, worktree and chat; the one they depend on can be their base, so the others branch from it.'
            : `${meta.label}. Every sub-ticket here shares this sub-project's context.`}
        </p>
        <div className="facts">
          <div>
            <h4>Progress</h4>
            <div className="big">{progress(done, tickets.length)}</div>
          </div>
          <div>
            <h4>Live sessions</h4>
            <div className={live > 0 ? 'big amber' : 'big'}>{live}</div>
          </div>
          <div>
            <h4>Needs you</h4>
            <div className={needsYou > 0 ? 'big amber' : 'big'}>{needsYou}</div>
          </div>
          <div>
            <h4>Tokens</h4>
            <div className="big">{tokens(tokenTotal)}</div>
          </div>
          <div>
            <h4>Spend</h4>
            <div className="big">{usd(spend)}</div>
          </div>
        </div>
      </div>

      <div className="sect">
        <div className="sect-h">
          <h2>Sub-tickets</h2>
          <span>each one is a worktree and a session</span>
        </div>

        {tickets.length === 0 ? (
          <div className="empty">Nothing here yet.</div>
        ) : (
          TICKET_STATUS_ORDER.map((status) => {
            const inStatus = tickets.filter((ticket) => ticket.status === status)
            if (inStatus.length === 0) return null
            const statusMeta = TICKET_STATUS[status]
            return (
              <StatusGroup
                key={status}
                glyph={statusMeta.glyph}
                glyphClass={statusMeta.className}
                label={statusMeta.label}
                count={inStatus.length}
                defaultOpen={status !== 'done'}
                dim={status === 'done'}
              >
                {inStatus.map((ticket) => (
                  <TicketRow
                    key={ticket.id}
                    ticket={ticket}
                    projectId={projectId}
                    baseStatus={baseStatuses.get(ticket.id)}
                  />
                ))}
              </StatusGroup>
            )
          })
        )}
      </div>

      <ExtraContext subProjectId={subProject.id} projectId={projectId} />

      {newTicket && projectDetail && (
        <NewTicketDialog
          projectId={projectId}
          subProjectId={subProject.id}
          config={projectDetail.config}
          baseCandidates={tickets}
          onClose={() => setNewTicket(false)}
        />
      )}
    </div>
  )
}

/**
 * What this sub-project's sessions are given beyond their own scopes (SPEC §8).
 *
 * On the sub-project screen rather than in the chat: the choice belongs to the work, and every
 * session under it inherits the same list — which is the whole point of a workstream sharing context.
 */
function ExtraContext({
  subProjectId,
  projectId,
}: {
  subProjectId: string
  projectId: string
}): JSX.Element {
  const [picking, setPicking] = useState(false)
  const { data } = useCommandQuery('context.extras', { subProjectId })
  const extras = data ?? []

  return (
    <div className="sect">
      <div className="sect-h">
        <h2>Extra context</h2>
        <span>given to every session here, on top of its own scopes</span>
        <span className="spacer" />
        <button className="btn sm" onClick={() => setPicking(true)}>
          Choose…
        </button>
      </div>

      {extras.length === 0 ? (
        <div className="muted">
          Nothing extra. These sessions already get the project document, this sub-project's, their
          own ticket's, and any matching topics.
        </div>
      ) : (
        extras.map((extra) => (
          <Link
            key={`${extra.sourceProjectId}:${extra.docId}`}
            className="row r-doc"
            to={`/p/${extra.sourceProjectId}/doc/${encodeURIComponent(extra.docId)}`}
          >
            <div>
              <div className="nm">{extra.docId.split('/').pop()}</div>
              <div className="mono muted">{extra.docId}</div>
            </div>
            <div className="muted">
              {extra.sourceProjectId === projectId ? 'this project' : extra.sourceProjectName}
            </div>
            <div className="muted">
              {extra.sourceProjectId === projectId ? '' : 'read-only'}
            </div>
            <div className="go">›</div>
          </Link>
        ))
      )}

      {picking && (
        <ContextPicker
          subProjectId={subProjectId}
          projectId={projectId}
          onClose={() => setPicking(false)}
        />
      )}
    </div>
  )
}

/**
 * The status chip from the sketch. Completed and Archived keep everything — context, documents,
 * history and usage stay, and stay selectable (SPEC §4), which is why this is a quiet control and
 * not a destructive-looking one.
 */
function StatusPicker({ id, status }: { id: string; status: SubProjectStatus }): JSX.Element {
  const meta = SUB_PROJECT_STATUS[status]
  return (
    <select
      className={status === 'wip' ? 'tag wip' : status === 'completed' ? 'tag ok' : 'tag'}
      style={{ cursor: 'pointer', background: 'transparent' }}
      value={status}
      aria-label="Sub-project status"
      title={`Status: ${meta.label}`}
      onChange={(event) =>
        void invoke('subProjects.update', {
          id,
          patch: { status: event.target.value as SubProjectStatus },
        })
      }
    >
      <option value="not_started">○ Not started</option>
      <option value="wip">◐ In progress</option>
      <option value="completed">✓ Completed</option>
      <option value="archived">▪ Archived</option>
    </select>
  )
}
