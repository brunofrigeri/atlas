import { useState, type JSX } from 'react'
import { Link } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import type { BaseStatus, TicketSummary } from '@shared/types'
import { invoke } from '../bridge'
import { errorMessage } from '../data'
import { billedTokens, tokens, usd } from '../format'
import { BaseBadge } from './BaseBadge'
import { HeldWorktree } from './HeldWorktree'
import { ProgressLog, useWorktreeProgress } from './WorktreeProgress'

/**
 * One sub-ticket row, used on both the Project screen (one-off tickets) and the Sub-project board.
 *
 * The row says three things in order: what it is, where it lives (branch and worktree — asked for
 * explicitly), and what it has cost. The action on the right is whatever that row actually needs.
 */
export function TicketRow({
  ticket,
  projectId,
  baseStatus,
}: {
  ticket: TicketSummary
  projectId: string
  /** Read once per project (`projects.baseStatuses`) and handed down, not fetched per row. */
  baseStatus?: BaseStatus
}): JSX.Element {
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const steps = useWorktreeProgress(busy ? ticket.id : null)

  const worktree = ticket.worktree
  const held = worktree?.state === 'held'
  const broken = worktree?.state === 'broken'

  async function run(action: () => Promise<unknown>): Promise<void> {
    setBusy(true)
    setError('')
    try {
      await action()
      await client.invalidateQueries({ queryKey: ['projects.get'] })
      await client.invalidateQueries({ queryKey: ['subProjects.get'] })
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  // The branch, not the path: it is the identity of the work, and the path is its tail anyway.
  // The full worktree path is on the title, one hover away.
  const where = worktree
    ? ticket.branch
    : ticket.status === 'done'
      ? 'worktree removed'
      : '— no worktree yet'

  const detail = broken
    ? 'creation failed'
    : held
      ? 'removal held'
      : ticket.liveSessionCount > 0
        ? `${ticket.liveSessionCount} live`
        : worktree
          ? 'idle'
          : '—'

  return (
    <>
      <div className="row r-tkt">
        <span className={dotClass(ticket, held || broken)} />
        <span className="mono">{ticket.key}</span>
        {/* The title opens the chat. A sub-ticket *is* its conversation, so the row's main label
            should go there rather than to a detail page that only repeats the row. */}
        <Link
          className={ticket.status === 'not_started' ? 'muted' : 'nm'}
          to={chatPath(projectId, ticket)}
        >
          {ticket.title}
        </Link>
        <span className="br mono" title={worktree?.path ?? ticket.branch}>
          {where}
        </span>
        <span className={held || broken ? 'err' : 'muted'}>{detail}</span>
        <span className={billedTokens(ticket.usage) > 0 ? 'usage' : 'usage muted'}>
          <span>{tokens(billedTokens(ticket.usage))}</span>
          {ticket.usage.totalCostUsd > 0 && (
            <span className="c">tok · {usd(ticket.usage.totalCostUsd)}</span>
          )}
        </span>
        <span className="rb">
          {!worktree && ticket.status !== 'done' && (
            <button
              className="btn sm"
              disabled={busy}
              onClick={() => void run(() => invoke('worktrees.create', { ticketId: ticket.id }))}
            >
              {busy ? '…' : 'Create'}
            </button>
          )}
          {worktree && !held && (
            <button
              className="btn sm"
              disabled={busy}
              title="Mark done — the worktree is removed if nothing would be lost"
              onClick={() => void run(() => invoke('tickets.markDone', { id: ticket.id }))}
            >
              ✓
            </button>
          )}
          {held && <span title={worktree?.heldReason ?? ''}>⚠</span>}
        </span>
      </div>

      {error && <div className="errbox">{error}</div>}
      {baseStatus && <BaseBadge status={baseStatus} />}
      {steps.length > 0 && busy && <ProgressLog steps={steps} />}
      {held && worktree && <HeldWorktree worktree={worktree} />}
      {broken && worktree && (
        <div className="held">
          <div className="why">Worktree creation failed</div>
          <div className="muted">{worktree.error}</div>
          <div className="acts">
            <button
              className="btn sm"
              disabled={busy}
              onClick={() =>
                void run(() =>
                  invoke('worktrees.openInEditor', { path: worktree.path, projectId }),
                )
              }
            >
              Open in editor
            </button>
            <button
              className="btn sm"
              disabled={busy}
              onClick={() => void run(() => invoke('shell.reveal', { path: worktree.path }))}
            >
              Reveal
            </button>
            <button
              className="btn sm danger"
              disabled={busy}
              onClick={() => void run(() => invoke('worktrees.remove', { worktreeId: worktree.id }))}
            >
              Remove the half-made worktree
            </button>
          </div>
        </div>
      )}
    </>
  )
}

/** A sub-ticket under a sub-project keeps the sub-project in its path; a one-off has none. */
function chatPath(projectId: string, ticket: TicketSummary): string {
  return ticket.subProjectId
    ? `/p/${projectId}/s/${ticket.subProjectId}/t/${ticket.id}`
    : `/p/${projectId}/t/${ticket.id}`
}

function dotClass(ticket: TicketSummary, bad: boolean): string {
  if (bad) return 'dot err'
  if (ticket.liveSessionCount > 0) return 'dot run'
  if (ticket.status === 'done') return 'dot gone'
  if (ticket.status === 'in_review') return 'dot info'
  if (ticket.status === 'qa') return 'dot pur'
  if (!ticket.worktree) return 'dot idle'
  return 'dot ok'
}
