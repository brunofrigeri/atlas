import { useState, type JSX } from 'react'
import type { PullRequestRecord, ReviewQueue as Queue } from '@shared/types'
import { invoke } from '../bridge'
import { errorMessage, useCommandQuery } from '../data'
import { ReviewChooser } from './ReviewChooser'
import { StatusGroup } from './StatusGroup'

/**
 * The open-PR review queue (SPEC §9), grouped by state and collapsible.
 *
 * Reads the cache, never the network: `prs.queue` is answered from SQLite, so the queue is on
 * screen before `gh` has been asked anything. `Refresh` is the one control that polls, and the
 * timestamp next to it is what makes a cached queue honest rather than merely fast.
 */
export function ReviewQueue({
  projectId,
  includeOther = false,
  title = 'Review queue',
}: {
  projectId: string
  includeOther?: boolean
  title?: string
}): JSX.Element | null {
  const { data, error } = useCommandQuery('prs.queue', { projectId, includeOther })
  const [busy, setBusy] = useState(false)
  const [refreshError, setRefreshError] = useState('')
  const [reviewing, setReviewing] = useState<PullRequestRecord | null>(null)

  async function refresh(): Promise<void> {
    setBusy(true)
    setRefreshError('')
    try {
      await invoke('prs.refresh', { projectId })
    } catch (caught) {
      setRefreshError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  if (error) return <div className="errbox">{errorMessage(error)}</div>
  if (!data) return null

  return (
    <div className="sect">
      <div className="sect-h">
        <h2>{title}</h2>
        <span>{describe(data)}</span>
        <span className="spacer" />
        <button className="btn sm" disabled={busy} onClick={() => void refresh()}>
          {busy ? 'Asking gh…' : 'Refresh'}
        </button>
      </div>

      {refreshError && <div className="errbox">{refreshError}</div>}
      {data.error && <div className="errbox">{data.error}</div>}

      {/* No `gh` is `unavailable`, never an empty queue (SPEC §9): an empty queue says "nothing is
          waiting on you", which is a claim this build cannot make. */}
      {!data.available ? (
        <div className="empty">
          The GitHub CLI is not installed or not signed in, so pull requests are{' '}
          <b>unavailable</b> — not zero. Everything else in atlas works without it.
        </div>
      ) : data.groups.length === 0 ? (
        <div className="empty">Nothing open that is waiting on you.</div>
      ) : (
        data.groups.map((group) => (
          <StatusGroup
            key={group.bucket}
            glyph={group.glyph}
            glyphClass={`pr-${group.bucket}`}
            label={group.label}
            count={group.prs.length}
            defaultOpen={group.bucket === 'review_requested' || group.bucket === 'changes_requested'}
            dim={group.bucket === 'other'}
          >
            {group.prs.map((pr) => (
              <PrRow key={pr.number} pr={pr} onReview={() => setReviewing(pr)} />
            ))}
          </StatusGroup>
        ))
      )}

      {reviewing && (
        <ReviewChooser
          projectId={projectId}
          pr={reviewing}
          onClose={() => setReviewing(null)}
        />
      )}
    </div>
  )
}

function describe(queue: Queue): string {
  if (!queue.available) return 'gh unavailable'
  if (!queue.fetchedAt) return 'not polled yet'
  const minutes = Math.round((Date.now() - new Date(queue.fetchedAt).getTime()) / 60_000)
  if (minutes <= 1) return 'just now'
  return `${minutes} min ago`
}

/**
 * One pull request. `headRef → baseRef` is on the row because in a stack it is the only thing that
 * distinguishes two PRs that otherwise look identical (SPEC §9).
 */
function PrRow({ pr, onReview }: { pr: PullRequestRecord; onReview: () => void }): JSX.Element {
  return (
    <div className="row r-pr">
      <div>
        <div className="nm">
          <span className="mono muted">#{pr.number}</span> {pr.title}
        </div>
        <div className="mono muted">
          {pr.headRefName} → {pr.baseRefName}
          {pr.author && <span> · {pr.author}</span>}
        </div>
      </div>
      <span className="spacer" />
      <a className="btn sm" href={pr.url} target="_blank" rel="noreferrer">
        GitHub
      </a>
      <button className="btn sm" onClick={onReview}>
        Review…
      </button>
    </div>
  )
}
