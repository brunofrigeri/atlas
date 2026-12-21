import type {
  ChangedItem,
  ResumePoint,
  Session,
  TodayBlock,
  TodayOverview,
  UsageTotals,
  WaitingItem,
} from '@shared/types'
import { EMPTY_USAGE } from '@shared/types'
import { allPendingApprovals } from './agent/session-runner'
import { listPendingProposals } from './context/proposals'
import { listContextDocs } from './context/index-sync'
import { openDb } from './db'
import { bucketOf } from './review-queue'
import { listProjectSummaries } from './store/projects'
import { listPullRequests } from './store/pull-requests'
import { lastAssistantText, recentSessions } from './store/sessions'
import { listTicketsWithWorktreeState, getTicket } from './store/tickets'
import { getWorktreeByTicket } from './store/worktrees'
import { inspectWorktree } from './worktree-service'

/**
 * Today (SPEC §12): one block per project, ordered by last activity, each with *Where you left
 * off*, *Waiting on you* and *Changed while you were away*.
 *
 * Everything here is read from state other screens already maintain — sessions, approvals,
 * proposals, held worktrees, the PR cache, the context index. Today owns no data of its own, which
 * is why it can never disagree with the screen you land on after clicking a row.
 */

const LAST_SEEN_KEY = 'ui.lastSeenAt'

/** How many sessions a block offers to resume. Past three it is a list, not a landing. */
const RESUME_LIMIT = 3

export function readLastSeen(): string | null {
  const row = openDb().prepare('SELECT value FROM settings WHERE key = ?').get(LAST_SEEN_KEY) as
    | { value: string }
    | undefined
  return row?.value ?? null
}

/**
 * Written on window blur and on close, so "changed while you were away" has an "away" to measure
 * against. Blur as well as close because the common case is not quitting — it is switching to the
 * terminal for an hour.
 */
export function writeLastSeen(at = new Date().toISOString()): void {
  openDb()
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(LAST_SEEN_KEY, at, new Date().toISOString())
}

export async function todayOverview(): Promise<TodayOverview> {
  const lastSeen = readLastSeen()
  const approvals = allPendingApprovals()
  const projects = listProjectSummaries()

  const blocks: TodayBlock[] = []
  for (const project of projects) {
    const resume = await resumePoints(project.id)
    const waiting = waitingOn(project.id, approvals)
    const changed = changedSince(project.id, lastSeen)
    blocks.push({
      projectId: project.id,
      projectName: project.name,
      lastActivityAt: project.lastActivityAt,
      quiet: resume.length === 0 && waiting.length === 0 && changed.length === 0,
      resume,
      waiting,
      changed,
      usage: project.usage,
    })
  }

  // Most recently active first; a project that has never been touched sorts last rather than
  // first, which is what an empty `lastActivityAt` would otherwise do.
  blocks.sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''))

  return {
    lastSeenAt: lastSeen,
    daysSince: lastSeen ? wholeDaysSince(lastSeen) : null,
    blocks,
    usage: projects.reduce<UsageTotals>((total, project) => add(total, project.usage), {
      ...EMPTY_USAGE,
    }),
    liveSessions: projects.reduce((total, project) => total + project.liveSessionCount, 0),
    pendingApprovals: approvals.length,
  }
}

function add(a: UsageTotals, b: UsageTotals): UsageTotals {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    totalCostUsd: a.totalCostUsd + b.totalCostUsd,
    sessionCount: a.sessionCount + b.sessionCount,
  }
}

/** Whole days, floored: 36 hours ago is "1 day ago", not "2". */
function wholeDaysSince(at: string): number {
  const ms = Date.now() - new Date(at).getTime()
  return Math.max(0, Math.floor(ms / (24 * 60 * 60 * 1000)))
}

async function resumePoints(projectId: string): Promise<ResumePoint[]> {
  const approvals = allPendingApprovals()
  const points: ResumePoint[] = []

  for (const session of recentSessions(projectId, RESUME_LIMIT)) {
    const ticket = session.ticketId ? getTicket(session.ticketId) : null
    const stop = stopOf(session)
    points.push({
      sessionId: session.id,
      projectId,
      ticketId: session.ticketId,
      ticketKey: ticket?.key ?? null,
      title: session.title ?? ticket?.title ?? 'a session',
      lastMessage: lastAssistantText(session.id) ?? '',
      stop,
      stopDetail: detailOf(session, stop, approvals),
      // Only for an interruption, and only because that is the state where the answer matters.
      worktreeClean: stop === 'interrupted' ? await isClean(session) : null,
      lastActivityAt: session.lastActivityAt,
      to: routeTo(session, ticket?.subProjectId ?? null),
    })
  }
  return points
}

function stopOf(session: Session): ResumePoint['stop'] {
  switch (session.state) {
    case 'awaiting_permission':
      return 'awaiting_approval'
    case 'running':
      return 'running'
    case 'interrupted':
      return 'interrupted'
    case 'error':
      return 'error'
    default:
      return 'ended'
  }
}

function detailOf(
  session: Session,
  stop: ResumePoint['stop'],
  approvals: { sessionId: string; summary: string }[],
): string | null {
  if (stop === 'awaiting_approval') {
    return approvals.find((approval) => approval.sessionId === session.id)?.summary ?? null
  }
  if (stop === 'error') return session.lastError
  return null
}

/**
 * Whether an interrupted session's worktree is clean — "nothing lost" is the one thing someone
 * wants to know before reopening it. A project session has no worktree of its own, so the question
 * does not apply and the answer is null rather than a reassuring `true`.
 */
async function isClean(session: Session): Promise<boolean | null> {
  if (!session.ticketId) return null
  const worktree = getWorktreeByTicket(session.ticketId)
  if (!worktree || worktree.state === 'removed') return null
  try {
    return !(await inspectWorktree(worktree.id)).dirty
  } catch {
    return null
  }
}

function routeTo(session: Session, subProjectId: string | null): string {
  if (!session.ticketId) return `/p/${session.projectId}/sessions?session=${session.id}`
  const base = subProjectId
    ? `/p/${session.projectId}/s/${subProjectId}/t/${session.ticketId}`
    : `/p/${session.projectId}/t/${session.ticketId}`
  return `${base}?session=${session.id}`
}

/**
 * *Waiting on you*. Five things can be, and each one links to the control that resolves it — a list
 * of problems with no way to act on them is a worse start to the day than no list at all.
 */
function waitingOn(
  projectId: string,
  approvals: { id: string; sessionId: string; toolName: string; summary: string }[],
): WaitingItem[] {
  const items: WaitingItem[] = []

  const sessionIds = new Set(recentSessions(projectId, 100).map((session) => session.id))
  for (const approval of approvals) {
    if (!sessionIds.has(approval.sessionId)) continue
    items.push({
      kind: 'approval',
      label: `${approval.toolName} is waiting for an answer`,
      detail: approval.summary,
      to: `/p/${projectId}/sessions?session=${approval.sessionId}`,
    })
  }

  for (const ticket of listTicketsWithWorktreeState(projectId, 'held')) {
    items.push({
      kind: 'held_worktree',
      label: `${ticket.key}'s worktree is held`,
      detail: ticket.worktree?.heldReason ?? 'removal was refused',
      to: ticket.subProjectId
        ? `/p/${projectId}/s/${ticket.subProjectId}`
        : `/p/${projectId}`,
    })
  }

  for (const proposal of listPendingProposals(projectId)) {
    items.push({
      kind: 'proposal',
      label: `a session wants to write ${proposal.key}`,
      detail: proposal.reason || `at ${proposal.scope} scope`,
      to: `/p/${projectId}`,
    })
  }

  for (const pr of listPullRequests(projectId)) {
    const bucket = bucketOf(pr)
    // `approved, not merged` is an action, not a statistic (SPEC §9) — so it belongs here and not
    // in a count somewhere.
    if (bucket === 'approved') {
      items.push({
        kind: 'pr_approved',
        label: `#${pr.number} is approved and not merged`,
        detail: pr.title,
        to: '/prs',
      })
    }
    if (bucket === 'changes_requested') {
      items.push({
        kind: 'pr_changes_requested',
        label: `#${pr.number} has changes requested`,
        detail: pr.title,
        to: '/prs',
      })
    }
  }

  return items
}

/**
 * *Changed while you were away*, measured against `lastSeenAt`. With no `lastSeenAt` — a first run
 * — nothing is reported: everything is new, and "47 things changed" on first launch is noise.
 */
function changedSince(projectId: string, lastSeen: string | null): ChangedItem[] {
  if (!lastSeen) return []
  const items: ChangedItem[] = []

  for (const doc of listContextDocs(projectId)) {
    if (!doc.updatedAt || doc.updatedAt <= lastSeen) continue
    items.push({
      kind: 'context',
      label: doc.title || doc.id,
      detail: `${doc.scope} context, updated by ${doc.updatedBy || 'someone'}`,
      at: doc.updatedAt,
      to: `/p/${projectId}/doc/${encodeURIComponent(doc.id)}`,
    })
  }

  for (const pr of listPullRequests(projectId)) {
    if (pr.updatedAt <= lastSeen) continue
    items.push({
      kind: 'pr',
      label: `#${pr.number} ${pr.title}`,
      detail: pr.state === 'MERGED' ? 'merged' : `${pr.headRefName} → ${pr.baseRefName}`,
      at: pr.updatedAt,
      to: '/prs',
    })
  }

  items.sort((a, b) => b.at.localeCompare(a.at))
  return items
}
