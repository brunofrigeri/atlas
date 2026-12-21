import type { PrCounts, PullRequestRecord, ReviewQueue } from '@shared/types'
import { bus } from './bus'
import * as gh from './gh'
import { countMine, groupPullRequests, toRecord } from './review-queue'
import { listProjectRoots, requireProject } from './store/projects'
import { listPullRequests, replacePullRequests } from './store/pull-requests'
import { listProjectTickets } from './store/tickets'
import { getWorktreeByTicket } from './store/worktrees'
import { markTicketDone } from './worktree-service'

/**
 * One `gh` poller per project (SPEC §9): every two minutes while a window is open, plus on demand.
 *
 * The cache is what the UI reads. A poll failure therefore degrades to "these numbers are from
 * 12:04" rather than to an empty screen, and no `gh` at all degrades to `unavailable` — never to
 * zero, which would be a claim about the week rather than an admission of not knowing.
 */

const POLL_MS = 2 * 60 * 1000

/** Per project: whether a poll is in flight, and what the last one concluded. */
interface PollState {
  running: boolean
  available: boolean
  fetchedAt: string | null
  error: string | null
}

const state = new Map<string, PollState>()
let timer: NodeJS.Timeout | null = null

function stateOf(projectId: string): PollState {
  const existing = state.get(projectId)
  if (existing) return existing
  const fresh: PollState = { running: false, available: false, fetchedAt: null, error: null }
  state.set(projectId, fresh)
  return fresh
}

/**
 * Polls one project. Returns the queue it ended up with, so `on demand` and the timer share one
 * code path and the caller never has to poll-then-read.
 */
export async function pollProject(projectId: string): Promise<ReviewQueue> {
  const project = requireProject(projectId)
  const current = stateOf(projectId)
  // Overlapping polls would race on the same table for no gain; the in-flight one is about to
  // produce the same answer.
  if (current.running) return queueOf(projectId)
  current.running = true

  try {
    const login = await gh.currentLogin(project.root)
    if (!login.ok) {
      current.available = false
      current.error = login.error ?? 'the GitHub CLI (gh) is not installed or not signed in'
      return queueOf(projectId)
    }

    const listed = await gh.listPullRequests(project.root)
    if (!listed.ok) {
      // `gh` works but this call did not — a network blip or a repo with no remote. The cache stays
      // as it was, with the error alongside it.
      current.available = true
      current.error = listed.error ?? null
      return queueOf(projectId)
    }

    const fetchedAt = new Date().toISOString()
    const records = (listed.value ?? []).map((raw) =>
      toRecord(projectId, raw, login.value ?? '', fetchedAt),
    )
    replacePullRequests(projectId, records)

    current.available = true
    current.error = null
    current.fetchedAt = fetchedAt
    bus.emit({ type: 'prs.changed', projectId })

    await noticeMerges(projectId, records)
    return queueOf(projectId)
  } catch (error) {
    current.error = error instanceof Error ? error.message : String(error)
    return queueOf(projectId)
  } finally {
    current.running = false
  }
}

/**
 * A merged pull request is the standing yes to removing its worktree (SPEC §7.4) — the gate still
 * runs, so unpushed work or a live session holds the row instead of losing anything.
 *
 * Only sub-tickets that still have a worktree are considered, so this does nothing at all on the
 * second poll after a merge.
 */
async function noticeMerges(projectId: string, prs: PullRequestRecord[]): Promise<void> {
  const merged = prs.filter((pr) => pr.state === 'MERGED' && pr.mergedAt)
  if (merged.length === 0) return

  const byBranch = new Map(merged.map((pr) => [pr.headRefName, pr]))
  for (const ticket of listProjectTickets(projectId)) {
    if (!byBranch.has(ticket.branch)) continue
    if (ticket.status === 'done') continue
    const worktree = getWorktreeByTicket(ticket.id)
    if (!worktree || worktree.state === 'removed') continue
    try {
      await markTicketDone(ticket.id, 'pr-merged')
    } catch {
      // One sub-ticket that refuses to tidy up must not stop the poll, and the hold is already on
      // the row for someone to look at.
    }
  }
}

/** The queue as the UI reads it: from the cache, never from the network. */
export function queueOf(projectId: string, options: { includeOther?: boolean } = {}): ReviewQueue {
  const current = stateOf(projectId)
  const prs = listPullRequests(projectId)
  return {
    projectId,
    available: current.available,
    groups: groupPullRequests(prs, options),
    fetchedAt: current.fetchedAt,
    error: current.error,
  }
}

export function countsOf(projectId: string): PrCounts {
  const current = stateOf(projectId)
  return countMine(projectId, listPullRequests(projectId), {
    now: new Date(),
    available: current.available,
  })
}

/**
 * The timer. One pass over every project rather than one timer each: the projects list changes as
 * projects are added, and a single pass is also the thing that can be skipped wholesale when no
 * window is open.
 */
export function startPrPolling(): void {
  if (timer) return
  timer = setInterval(() => {
    if (!bus.hasWindow()) return
    void pollAll()
  }, POLL_MS)
  // `unref` so the timer never holds the process open on quit.
  timer.unref?.()
  void pollAll()
}

export async function pollAll(): Promise<void> {
  for (const project of listProjectRoots()) {
    // Sequentially: each poll is two `gh` subprocesses, and ten projects at once is twenty of them
    // competing for the same rate limit.
    await pollProject(project.id).catch(() => {
      /* already recorded on the project's own state */
    })
  }
}

/**
 * Puts pull requests in the cache as if a poll had returned them, for `--smoke`.
 *
 * It exists because the queue's layout cannot otherwise be looked at: a scratch repository has no
 * GitHub remote, so a real poll correctly reports `unavailable` and the screenshot shows an empty
 * state forever. Only `index.ts`'s smoke calls it — there is no command, so nothing the product
 * does can reach it.
 */
export function seedPullRequestsForSmoke(projectId: string, prs: PullRequestRecord[]): void {
  replacePullRequests(projectId, prs)
  const current = stateOf(projectId)
  current.available = true
  current.error = null
  current.fetchedAt = new Date().toISOString()
  bus.emit({ type: 'prs.changed', projectId })
}

export function stopPrPolling(): void {
  if (timer) clearInterval(timer)
  timer = null
}
