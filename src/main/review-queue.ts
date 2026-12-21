import type { PrBucket, PrCounts, PrGroup, PullRequestRecord } from '@shared/types'
import type { RawPullRequest } from './gh'

/**
 * The review queue, as pure functions (SPEC §9).
 *
 * Nothing here touches `gh`, the database or the clock except through its arguments. That is on
 * purpose: which group a pull request belongs in is the one piece of this feature that is worth
 * testing exhaustively, and it is also the piece a network call would make untestable.
 */

/** `gh` → our row. The identity flags are resolved here, against the login the poller looked up. */
export function toRecord(
  projectId: string,
  raw: RawPullRequest,
  login: string,
  fetchedAt: string,
): PullRequestRecord {
  const author = raw.author?.login ?? ''
  const requested = (raw.reviewRequests ?? []).some(
    // A team request has `slug`/`name` and no login. It is a request on the team, not on you
    // personally, so it does not put the PR in your `◉` group — being one of forty people asked is
    // not the same as being asked.
    (request) => request?.login === login && Boolean(login),
  )
  const reviewed = (raw.reviews ?? []).some(
    (review) => review?.author?.login === login && Boolean(login),
  )

  return {
    projectId,
    number: raw.number,
    url: raw.url,
    title: raw.title,
    state: normaliseState(raw.state),
    isDraft: Boolean(raw.isDraft),
    author,
    baseRefName: raw.baseRefName,
    headRefName: raw.headRefName,
    reviewDecision: raw.reviewDecision ?? '',
    reviewRequestedFromMe: requested,
    mine: Boolean(login) && author === login,
    reviewedByMe: reviewed,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    mergedAt: raw.mergedAt ?? null,
    fetchedAt,
  }
}

function normaliseState(state: string): PullRequestRecord['state'] {
  const upper = state.toUpperCase()
  if (upper === 'MERGED' || upper === 'CLOSED') return upper
  return 'OPEN'
}

/**
 * Which group a pull request belongs in. First match wins, and the order is the point:
 *
 * `review_requested` outranks everything because it is the only group that is an action on *you*
 * from someone else. A draft of yours with changes requested is still a draft — but changes
 * requested on a ready PR of yours outranks approval, since the two can both be set and the work
 * is the part that matters.
 */
export function bucketOf(pr: PullRequestRecord): PrBucket {
  if (pr.state !== 'OPEN') return 'other'
  if (pr.reviewRequestedFromMe && !pr.mine && !pr.reviewedByMe) return 'review_requested'
  if (pr.isDraft) return 'draft'
  if (!pr.mine) return 'other'
  if (pr.reviewDecision === 'CHANGES_REQUESTED') return 'changes_requested'
  if (pr.reviewDecision === 'APPROVED') return 'approved'
  return 'yours_unreviewed'
}

/** Group order, glyph and label, in the order the queue draws them (SPEC §9). */
export const BUCKETS: { bucket: PrBucket; glyph: string; label: string }[] = [
  { bucket: 'review_requested', glyph: '◉', label: 'Review requested from you' },
  { bucket: 'changes_requested', glyph: '◆', label: 'Changes requested' },
  { bucket: 'approved', glyph: '✓', label: 'Approved, not merged' },
  { bucket: 'yours_unreviewed', glyph: '○', label: 'Yours, unreviewed' },
  { bucket: 'draft', glyph: '▪', label: 'Draft / stacked' },
  { bucket: 'other', glyph: '·', label: 'Other open' },
]

/**
 * The queue's groups. Empty groups are dropped rather than drawn empty: five headers over nothing
 * is a screen that says "you have work" when you do not.
 */
export function groupPullRequests(
  prs: PullRequestRecord[],
  options: { includeOther?: boolean } = {},
): PrGroup[] {
  const byBucket = new Map<PrBucket, PullRequestRecord[]>()
  for (const pr of prs) {
    const bucket = bucketOf(pr)
    if (bucket === 'other' && !options.includeOther) continue
    const list = byBucket.get(bucket) ?? []
    list.push(pr)
    byBucket.set(bucket, list)
  }

  const groups: PrGroup[] = []
  for (const { bucket, glyph, label } of BUCKETS) {
    const list = byBucket.get(bucket)
    if (!list || list.length === 0) continue
    // Most recently touched first inside a group: the row you acted on last is the row you are
    // most likely to be coming back to.
    list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    groups.push({ bucket, label, glyph, prs: list })
  }
  return groups
}

/**
 * `PRs by me — N opened · M merged`, rolling 7 days (SPEC §9).
 *
 * Two numbers and no more. There is no throughput table and no approval rate here because GitHub's
 * PR fields carry no "approved at" timestamp, so any rate computed from them would be measuring
 * something other than what its label claimed.
 */
export function countMine(
  projectId: string,
  prs: PullRequestRecord[],
  options: { now: Date; windowDays?: number; available: boolean },
): PrCounts {
  const windowDays = options.windowDays ?? 7
  if (!options.available) {
    return { projectId, windowDays, opened: null, merged: null, available: false }
  }

  const since = new Date(options.now.getTime() - windowDays * 24 * 60 * 60 * 1000).toISOString()
  const mine = prs.filter((pr) => pr.mine)
  return {
    projectId,
    windowDays,
    opened: mine.filter((pr) => pr.createdAt >= since).length,
    merged: mine.filter((pr) => pr.mergedAt !== null && pr.mergedAt >= since).length,
    available: true,
  }
}

/**
 * `approved, not merged` is an action, not a statistic (SPEC §9) — these are the rows the pending
 * popover shows alongside parked approvals.
 */
export function approvedNotMerged(prs: PullRequestRecord[]): PullRequestRecord[] {
  return prs.filter((pr) => bucketOf(pr) === 'approved')
}
