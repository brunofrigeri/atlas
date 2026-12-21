import { useRef, type JSX } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import type { ChangedItem, ResumePoint, TodayBlock, WaitingItem } from '@shared/types'
import { invoke } from '../bridge'
import { StatusGroup } from '../components/StatusGroup'
import { UsageStrip } from '../components/UsageStrip'
import { errorMessage, useCommandQuery } from '../data'
import { ago, billedTokens, plural, tokens, usd } from '../format'

/**
 * Today (SPEC §12) — the landing screen: one block per project, ordered by last activity, each
 * answering *Where you left off*, *Waiting on you* and *Changed while you were away*.
 *
 * Quiet projects collapse into a single group at the bottom. A screen that lists eleven projects
 * to say nothing happened in nine of them is a screen you learn to scroll past.
 */
export function Today(): JSX.Element {
  const { data, error, isLoading, isFetching } = useCommandQuery('today.overview', undefined)
  const navigate = useNavigate()

  /*
   * The "away" window is frozen once, so a refetch — a session going idle, a poll landing — does
   * not move it under someone who is reading it.
   *
   * Frozen only once the query has settled, not on the first render: TanStack hands back the
   * previous cached answer while it refetches, and freezing that captured the value from before the
   * window was opened. The first smoke run read "grouped by project" with no "3 days ago" for
   * exactly this reason.
   */
  const frozen = useRef<{ lastSeenAt: string | null; daysSince: number | null } | null>(null)
  if (data && !isFetching && !frozen.current) {
    frozen.current = { lastSeenAt: data.lastSeenAt, daysSince: data.daysSince }
  }

  if (error) return <div className="page"><div className="errbox">{errorMessage(error)}</div></div>
  if (isLoading || !data) return <div className="page"><div className="page-sub">Loading…</div></div>

  const busy = data.blocks.filter((block) => !block.quiet)
  const quiet = data.blocks.filter((block) => block.quiet)

  return (
    <div className="page">
      <div className="page-head">
        <h1>Today</h1>
        <span className="spacer" />
        {data.blocks.length > 0 && (
          <button
            className="btn sm"
            onClick={() => void invoke('today.markSeen', undefined)}
            title="Reset “changed while you were away” to now"
          >
            Mark seen
          </button>
        )}
      </div>
      <div className="page-sub">{since(frozen.current?.daysSince ?? data.daysSince)}</div>

      {data.blocks.length > 0 && (
        <UsageStrip
          items={[
            { k: 'Tokens', v: tokens(billedTokens(data.usage)) },
            { k: 'Spend', v: usd(data.usage.totalCostUsd) },
            {
              k: 'Sessions',
              v: data.liveSessions,
              note: data.liveSessions > 0 ? 'live' : undefined,
            },
            {
              k: 'Pending',
              v: data.pendingApprovals,
              note: data.pendingApprovals > 0 ? 'waiting on you' : undefined,
            },
          ]}
        />
      )}

      {data.blocks.length === 0 ? (
        <div className="stub">
          <div style={{ color: 'var(--ink)', fontWeight: 600, marginBottom: 6 }}>
            Nothing to resume
          </div>
          <div>
            Add a project — a folder with a git repository — and the sub-projects, sub-tickets and
            sessions you leave open will gather here.
          </div>
          <div style={{ marginTop: 14, display: 'flex', gap: 8 }}>
            <Link className="btn" to="/projects">
              Projects
            </Link>
            <Link className="btn" to="/health">
              Health
            </Link>
          </div>
        </div>
      ) : (
        busy.map((block) => (
          <Block key={block.projectId} block={block} onOpen={(to) => navigate(to)} />
        ))
      )}

      {quiet.length > 0 && (
        <div className="sect">
          <StatusGroup
            glyph="▪"
            glyphClass="s-arch"
            label="Quiet"
            count={quiet.length}
            note="nothing waiting, nothing changed"
          >
            {quiet.map((block) => (
              <Link key={block.projectId} className="row r-quiet" to={`/p/${block.projectId}`}>
                <div className="nm">{block.projectName}</div>
                <div className="muted">{ago(block.lastActivityAt)}</div>
                <div className="go">›</div>
              </Link>
            ))}
          </StatusGroup>
        </div>
      )}
    </div>
  )
}

/** "since you were last here, N days ago" rather than anything that implies yesterday (SPEC §12). */
function since(daysSince: number | null): string {
  if (daysSince === null) return 'Where you stopped, grouped by project.'
  if (daysSince === 0) return 'Where you stopped, grouped by project. Changes since you were last here.'
  // `plural` already carries the number — "3 3 days ago" was the first version of this line.
  return `Where you stopped, grouped by project. Changes since you were last here, ${plural(daysSince, 'day')} ago.`
}

function Block({
  block,
  onOpen,
}: {
  block: TodayBlock
  onOpen: (to: string) => void
}): JSX.Element {
  return (
    <div className="sect">
      <div className="sect-h">
        <h2>{block.projectName}</h2>
        <span>{ago(block.lastActivityAt)}</span>
        <span className="spacer" />
        <Link className="btn sm" to={`/p/${block.projectId}`}>
          Open
        </Link>
      </div>

      {block.waiting.length > 0 && (
        <>
          <div className="block-h">Waiting on you</div>
          {block.waiting.map((item, index) => (
            <Waiting key={`${item.kind}-${index}`} item={item} onOpen={onOpen} />
          ))}
        </>
      )}

      {block.resume.length > 0 && (
        <>
          <div className="block-h">Where you left off</div>
          {block.resume.map((point) => (
            <Resume key={point.sessionId} point={point} onOpen={onOpen} />
          ))}
        </>
      )}

      {block.changed.length > 0 && (
        <>
          <div className="block-h">Changed while you were away</div>
          {block.changed.slice(0, 6).map((item, index) => (
            <Changed key={`${item.kind}-${index}`} item={item} onOpen={onOpen} />
          ))}
        </>
      )}
    </div>
  )
}

function Waiting({
  item,
  onOpen,
}: {
  item: WaitingItem
  onOpen: (to: string) => void
}): JSX.Element {
  return (
    <button className="row r-wait" onClick={() => onOpen(item.to)}>
      <span className={`si ${glyphClass(item.kind)}`}>{glyph(item.kind)}</span>
      <div>
        <div className="nm">{item.label}</div>
        <div className="mono muted">{item.detail}</div>
      </div>
      <div className="go">›</div>
    </button>
  )
}

function glyph(kind: WaitingItem['kind']): string {
  switch (kind) {
    case 'approval':
      return '◉'
    case 'held_worktree':
      return '⚠'
    case 'proposal':
      return '◆'
    case 'pr_approved':
      return '✓'
    default:
      return '◆'
  }
}

function glyphClass(kind: WaitingItem['kind']): string {
  if (kind === 'pr_approved') return 'pr-approved'
  if (kind === 'held_worktree' || kind === 'pr_changes_requested') return 'pr-changes_requested'
  return 'pr-review_requested'
}

/**
 * A resume row. The quoted last assistant message is the row's body, because it is the thing that
 * actually restores context — "idle, 3 hours ago" tells you nothing you did not already know.
 */
function Resume({
  point,
  onOpen,
}: {
  point: ResumePoint
  onOpen: (to: string) => void
}): JSX.Element {
  return (
    <button className="row r-resume" onClick={() => onOpen(point.to)}>
      <div>
        <div className="nm">
          {point.ticketKey ? (
            <span className="mono muted">{point.ticketKey} </span>
          ) : (
            // A session with no sub-ticket is not an incomplete one, so the slot where a key would
            // go says what it is instead of sitting empty.
            <span className="tag">No ticket</span>
          )}{' '}
          {point.title}
        </div>
        <div className="quoted">{point.lastMessage || 'This session never reached the model.'}</div>
        <div className="stopline">
          <span className={stopClass(point.stop)}>{stopLabel(point)}</span>
          {point.stopDetail && <span className="mono muted"> · {point.stopDetail}</span>}
        </div>
      </div>
      <div className="muted">{ago(point.lastActivityAt)}</div>
      <div className="go">›</div>
    </button>
  )
}

function stopLabel(point: ResumePoint): string {
  switch (point.stop) {
    case 'awaiting_approval':
      return 'awaiting your approval'
    case 'running':
      return 'still running'
    case 'error':
      return 'stopped on an error'
    case 'interrupted':
      // The reassurance belongs next to the word that prompts the worry, not in a tooltip.
      if (point.worktreeClean === true) return 'interrupted mid-turn — worktree clean, nothing lost'
      if (point.worktreeClean === false) return 'interrupted mid-turn — the worktree has changes'
      return 'interrupted mid-turn'
    default:
      return 'ended cleanly'
  }
}

function stopClass(stop: ResumePoint['stop']): string {
  if (stop === 'awaiting_approval' || stop === 'running') return 'amber'
  if (stop === 'error') return 'err'
  return 'muted'
}

function Changed({
  item,
  onOpen,
}: {
  item: ChangedItem
  onOpen: (to: string) => void
}): JSX.Element {
  return (
    <button className="row r-changed" onClick={() => onOpen(item.to)}>
      <span className="si s-new">{item.kind === 'context' ? '§' : '◆'}</span>
      <div>
        <div className="nm">{item.label}</div>
        <div className="muted">{item.detail}</div>
      </div>
      <div className="muted">{ago(item.at)}</div>
      <div className="go">›</div>
    </button>
  )
}
