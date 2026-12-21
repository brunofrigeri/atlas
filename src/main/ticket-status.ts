import type { TicketStatus, WorktreeState } from '@shared/types'

/**
 * Sub-ticket status (SPEC §4): derived from facts, overridable by hand.
 *
 * Pure on purpose — every input is a fact someone else gathered: the worktree from git, the PR
 * fields from the cache `pr-poller` fills. Optional fields are facts nobody could observe, not
 * facts that are false.
 */

export interface StatusFacts {
  worktreeState: WorktreeState | null
  /** A rebase left in progress blocks the ticket until a human resolves it. */
  rebaseInProgress?: boolean
  prState?: 'OPEN' | 'MERGED' | 'CLOSED' | null
  prReviewDecision?: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null
  /** Branch is an ancestor of `origin/staging`. Only meaningful in repos that have one. */
  onStaging?: boolean
}

/**
 * The flow, in order. `blocked` sits at the same rank as `in_progress`: it means "started and
 * stuck", not a stage of its own, so reaching it never counts as progress past an override.
 */
const RANK: Record<TicketStatus, number> = {
  not_started: 0,
  in_progress: 1,
  blocked: 1,
  in_review: 2,
  qa: 3,
  done: 4,
}

export function deriveTicketStatus(facts: StatusFacts): TicketStatus {
  if (facts.prState === 'MERGED') return 'done'

  // Blocked beats the PR states below it: a held worktree or an unfinished rebase needs a human
  // before anything else about the ticket matters.
  if (facts.worktreeState === 'held' || facts.rebaseInProgress) return 'blocked'
  if (facts.prReviewDecision === 'CHANGES_REQUESTED') return 'blocked'

  if (facts.onStaging) return 'qa'
  if (facts.prState === 'OPEN') return 'in_review'
  if (facts.worktreeState && facts.worktreeState !== 'removed') return 'in_progress'
  return 'not_started'
}

/**
 * Apply an override to a derived status.
 *
 * The override sticks until the derived status moves *further along the flow*, then the derived
 * value wins and the override is dropped. Without that release condition an override freezes a
 * ticket forever — mark something `done` by hand and it would still read `done` after you opened a
 * new PR on it.
 */
export function effectiveStatus(
  derived: TicketStatus,
  override: TicketStatus | null,
): { status: TicketStatus; clearOverride: boolean } {
  if (!override) return { status: derived, clearOverride: false }
  if (RANK[derived] > RANK[override]) return { status: derived, clearOverride: true }
  return { status: override, clearOverride: false }
}

/** Group order on the sub-project board, and the glyph each group shows (SPEC §4). */
export const TICKET_STATUS_ORDER: TicketStatus[] = [
  'in_progress',
  'in_review',
  'qa',
  'blocked',
  'not_started',
  'done',
]
