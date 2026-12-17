import type { JSX } from 'react'
import type { ContextProposal } from '@shared/types'
import { invoke } from '../bridge'
import { useCommandQuery } from '../data'

/**
 * Writes waiting for a human (SPEC §8).
 *
 * The existing document is shown above the proposed paragraph, not a diff: the write is an append,
 * so there is nothing to diff — the question is only whether this paragraph belongs in that
 * document, and the reason the session gave is the thing to read.
 */
export function ProposalQueue({ projectId }: { projectId?: string }): JSX.Element | null {
  const { data } = useCommandQuery('context.proposals', { projectId })
  const proposals = data ?? []
  if (proposals.length === 0) return null

  return (
    <div className="sect">
      <div className="sect-h">
        <h2>Proposed context</h2>
        <span>project and topic scope need your yes before anything is written</span>
      </div>
      {proposals.map((proposal) => (
        <ProposalCard key={proposal.id} proposal={proposal} />
      ))}
    </div>
  )
}

function ProposalCard({ proposal }: { proposal: ContextProposal }): JSX.Element {
  return (
    <div className="proposal">
      <div className="proposal-h">
        <span className={`chip ${proposal.scope}`}>{proposal.scope}</span>
        <b>{proposal.title || proposal.key}</b>
        <span className="spacer" />
        <span className="muted">{proposal.proposedAt.slice(0, 16).replace('T', ' ')}</span>
      </div>

      {proposal.reason && <div className="proposal-why">{proposal.reason}</div>}
      <div className="proposal-body">{proposal.body}</div>

      {proposal.existingBody !== undefined && (
        <details className="proposal-existing">
          <summary>What the document says now</summary>
          <div className="proposal-body dim">{proposal.existingBody}</div>
        </details>
      )}

      <div className="proposal-actions">
        <span className="spacer" />
        <button className="btn sm" onClick={() => void invoke('context.reject', { id: proposal.id })}>
          Reject
        </button>
        <button
          className="btn primary sm"
          onClick={() => void invoke('context.accept', { id: proposal.id })}
        >
          Accept
        </button>
      </div>
    </div>
  )
}
