import { useState, type JSX } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import type { SubProjectStatus, SubProjectSummary } from '@shared/types'
import { invoke } from '../bridge'
import { AutoRebasePanel } from '../components/AutoRebasePanel'
import { ContextSection } from '../components/ContextSection'
import { Modal } from '../components/Modal'
import { ProposalQueue } from '../components/ProposalQueue'
import { RefreshStatuses } from '../components/RefreshStatuses'
import { ReviewQueue } from '../components/ReviewQueue'
import { NewTicketDialog } from '../components/NewTicketDialog'
import { StatusGroup } from '../components/StatusGroup'
import { TicketRow } from '../components/TicketRow'
import { UsageStrip } from '../components/UsageStrip'
import { errorMessage, useBaseStatuses, useCommandQuery } from '../data'
import { useStartSession } from '../start-session'
import {
  billedTokens,
  plural,
  progress,
  SUB_PROJECT_STATUS,
  SUB_PROJECT_STATUS_ORDER,
  TICKET_STATUS,
  TICKET_STATUS_ORDER,
  tildePath,
  tokens,
  usd,
} from '../format'

/**
 * Project (SPEC §3): the usage strip, the open-PR review queue, sub-projects grouped by status,
 * and the one-off tickets.
 *
 * The queue sits above the sub-projects because it is the part that is waiting on *you*: what
 * someone else needs read is more urgent than what you were going to write next.
 */
export function Project(): JSX.Element {
  const { projectId = '' } = useParams()
  const navigate = useNavigate()
  const [newSubProject, setNewSubProject] = useState(false)
  const [newTicket, setNewTicket] = useState(false)
  const { start, busy: starting, error: startError } = useStartSession()

  const { data, error, isLoading } = useCommandQuery('projects.get', { id: projectId })
  const bases = useBaseStatuses(projectId)
  const { data: prCounts } = useCommandQuery('prs.counts', { projectId }, {
    enabled: Boolean(projectId),
  })

  if (error) return <div className="page"><div className="errbox">{errorMessage(error)}</div></div>
  if (isLoading || !data) return <div className="page"><div className="page-sub">Loading…</div></div>

  const { project, config, subProjects, looseTickets } = data
  /*
   * Straight off the project, not added up from what is below it. Summing the sub-projects and
   * one-off tickets silently left out the project's own sessions: a project whose work happened in
   * project sessions read `Tokens —  Spend —` next to a session that had spent $18.97.
   */
  const usage = project.usage.totalCostUsd
  const tokenTotal = billedTokens(project.usage)
  const liveSessions = project.liveSessionCount
  const held =
    subProjects.reduce((total, sub) => total + sub.heldWorktreeCount, 0) +
    looseTickets.filter((ticket) => ticket.worktree?.state === 'held').length

  return (
    <div className="page">
      <div className="page-head">
        <h1>{project.name}</h1>
        <span className="mono muted">{project.defaultBranch}</span>
        <span className="spacer" />
        <RefreshStatuses projectId={project.id} label="Refresh statuses" />
        <button
          className="btn sm"
          onClick={() =>
            void invoke('worktrees.openInEditor', { path: project.root, projectId: project.id })
          }
        >
          Open
        </button>
        <button className="btn sm" onClick={() => setNewTicket(true)}>
          + One-off ticket
        </button>
        <button className="btn primary" onClick={() => setNewSubProject(true)}>
          + Sub-project
        </button>
      </div>
      <div className="page-sub mono">{tildePath(project.root)}</div>

      <UsageStrip
        items={[
          { k: 'Tokens', v: tokens(tokenTotal) },
          { k: 'Spend', v: usd(usage) },
          { k: 'Sessions', v: liveSessions, note: liveSessions > 0 ? 'live' : undefined },
          { k: 'Worktrees', v: data.worktrees.length, note: held > 0 ? `${held} held` : undefined },
          // Two numbers, and never a zero that only means "we could not ask" (SPEC §9).
          {
            k: 'PRs by me',
            v:
              prCounts && prCounts.opened !== null
                ? `${prCounts.opened} opened · ${prCounts.merged} merged`
                : 'unavailable',
            note: prCounts?.available ? `last ${prCounts.windowDays} days` : undefined,
          },
        ]}
      />

      <ReviewQueue projectId={project.id} />

      <div className="sect">
        <div className="sect-h">
          <h2>Sub-projects</h2>
          <span>each one holds the sub-tickets that share its context</span>
        </div>

        {subProjects.length === 0 ? (
          <div className="empty">
            No sub-projects yet. A sub-project is a unit of work — an epic, a feature — whose
            sub-tickets share one context.
          </div>
        ) : (
          SUB_PROJECT_STATUS_ORDER.map((status) => {
            const inStatus = subProjects.filter((sub) => sub.status === status)
            if (inStatus.length === 0) return null
            const meta = SUB_PROJECT_STATUS[status]
            return (
              <StatusGroup
                key={status}
                glyph={meta.glyph}
                glyphClass={meta.className}
                label={meta.label}
                count={inStatus.length}
                note={status === 'completed' ? 'context kept and selectable' : undefined}
                defaultOpen={status === 'wip' || status === 'not_started'}
                dim={status === 'archived'}
              >
                {inStatus.map((sub) => (
                  <SubProjectRow
                    key={sub.id}
                    sub={sub}
                    onOpen={() => navigate(`/p/${project.id}/s/${sub.id}`)}
                  />
                ))}
              </StatusGroup>
            )
          })
        )}
      </div>

      {looseTickets.length > 0 && (
        <div className="sect">
          <div className="sect-h">
            <h2>One-off tickets</h2>
            <span>own branch and worktree, no sub-project</span>
          </div>
          {/* Grouped by status, exactly as the sub-project board groups its sub-tickets. A one-off
              ticket has the same six states and the same need to be found by the one it is in;
              drawing these flat was the only reason the board stopped at the sub-project screen. */}
          {TICKET_STATUS_ORDER.map((status) => {
            const inStatus = looseTickets.filter((ticket) => ticket.status === status)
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
                    projectId={project.id}
                    baseStatus={bases.get(ticket.id)}
                  />
                ))}
              </StatusGroup>
            )
          })}
        </div>
      )}

      <div className="sect">
        <div className="sect-h">
          <h2>Project sessions</h2>
          <span className="tag">No ticket</span>
          <span>no branch, no worktree — the main checkout</span>
          <span className="spacer" />
          {/* Start one from here. Opening the list and finding the `New` button inside the chat
              sidebar was the only way in, and you had to already be in a chat to see it. */}
          <button
            className="btn sm primary"
            disabled={starting}
            onClick={() => void start(project.id)}
          >
            + New session
          </button>
          <Link className="btn sm" to={`/p/${project.id}/sessions`}>
            Open
          </Link>
        </div>
        <div className="muted">
          For reading the repo and planning: no branch of its own, so nothing lands on one unless
          you say so. It starts in whatever you have set as the default mode.
        </div>
        {startError && <div className="errbox">{startError}</div>}
      </div>

      <AutoRebasePanel projectId={project.id} config={config} />
      <ProposalQueue projectId={project.id} />
      <ContextSection projectId={project.id} />

      {newSubProject && (
        <NewSubProjectDialog projectId={project.id} onClose={() => setNewSubProject(false)} />
      )}
      {newTicket && (
        <NewTicketDialog
          projectId={project.id}
          subProjectId={null}
          config={config}
          baseCandidates={[]}
          onClose={() => setNewTicket(false)}
        />
      )}
    </div>
  )
}

function SubProjectRow({
  sub,
  onOpen,
}: {
  sub: SubProjectSummary
  onOpen: () => void
}): JSX.Element {
  return (
    <button className="row r-sub" onClick={onOpen}>
      <div>
        <div className="nm">{sub.title}</div>
        <div className="mono muted">{sub.baseLabel ?? 'no branches yet'}</div>
      </div>
      <div className="muted">
        {progress(sub.doneTicketCount, sub.ticketCount)}
        {sub.heldWorktreeCount > 0 && <span className="err"> · {sub.heldWorktreeCount} held</span>}
      </div>
      <div className={billedTokens(sub.usage) > 0 ? 'usage' : 'usage muted'}>
        <span>{tokens(billedTokens(sub.usage))}</span>
        {billedTokens(sub.usage) > 0 && <span className="c">tok</span>}
      </div>
      <div className={sub.usage.totalCostUsd > 0 ? 'usage' : 'usage muted'}>
        <span>{usd(sub.usage.totalCostUsd)}</span>
      </div>
      <div className="go">›</div>
    </button>
  )
}

function NewSubProjectDialog({
  projectId,
  onClose,
}: {
  projectId: string
  onClose: () => void
}): JSX.Element {
  const [title, setTitle] = useState('')
  const [key, setKey] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function create(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      await invoke('subProjects.create', { projectId, title: title.trim(), key: key.trim() })
      onClose()
    } catch (caught) {
      setError(errorMessage(caught))
      setBusy(false)
    }
  }

  return (
    <Modal
      title="New sub-project"
      subtitle="A unit of work whose sub-tickets share one context."
      onClose={onClose}
      width={520}
      footer={
        <>
          <span className="spacer" />
          <button className="btn sm" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary sm" disabled={!title.trim() || busy} onClick={() => void create()}>
            {busy ? 'Creating…' : 'Create'}
          </button>
        </>
      }
    >
      {error && <div className="errbox">{error}</div>}
      <label className="field">
        <span>Title</span>
        <input
          type="text"
          value={title}
          placeholder="My Agenda"
          autoFocus
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && title.trim() && !busy) void create()
          }}
        />
      </label>
      <label className="field">
        <span>Key (optional)</span>
        <input
          type="text"
          value={key}
          placeholder="SCHED-5200"
          onChange={(event) => setKey(event.target.value)}
        />
        <div className="hint">The epic or parent ticket, when there is one.</div>
      </label>
      <div className="muted">
        It starts as <b>Not started</b> and becomes <b>In progress</b> when its first sub-ticket
        gets a worktree. Completed and Archived are yours to set — neither deletes anything.
      </div>
    </Modal>
  )
}
