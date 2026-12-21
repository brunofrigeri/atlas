import type { BaseStatus, ProjectConfig, Ticket } from '@shared/types'
import * as git from './git'
import { getTicket, listProjectTickets, liveSessionCount } from './store/tickets'
import { getWorktreeByTicket } from './store/worktrees'
import { inspectWorktree } from './worktree-service'

/**
 * What a sub-ticket's base is doing (SPEC §7).
 *
 * Every figure here is read from git on demand and none of it is stored. A cached "3 behind" is
 * wrong the moment anyone commits, and the whole point of these numbers is to decide whether to
 * rebase right now.
 *
 * `baseRef` is the comparison target and differs by kind: a branch-based ticket compares against
 * `<remote>/<base>` — what the remote actually has, which is what a PR will be merged against —
 * while a dependent compares against the base ticket's **local** branch, because that branch may
 * never have been pushed.
 */
export async function baseStatusOf(
  ticket: Ticket,
  root: string,
  config: ProjectConfig,
): Promise<BaseStatus> {
  const worktree = getWorktreeByTicket(ticket.id)
  const baseTicket = ticket.baseTicketId ? getTicket(ticket.baseTicketId) : null

  const baseRef =
    ticket.baseType === 'ticket'
      ? (baseTicket?.branch ?? null)
      : `${config.remote}/${ticket.baseBranch ?? config.defaultBranch}`

  const status: BaseStatus = {
    ticketId: ticket.id,
    kind: ticket.baseType,
    baseRef,
    baseTicketId: ticket.baseTicketId,
    baseTicketKey: baseTicket?.key ?? null,
    behind: 0,
    ahead: 0,
    baseMergedIntoDefault: false,
    canRebase: false,
    refusal: null,
  }

  // No worktree means nothing to rebase and nothing to count: the branch may not even exist yet.
  if (!worktree || worktree.state === 'removed') {
    status.refusal = 'this sub-ticket has no worktree'
    return status
  }
  if (!baseRef) {
    status.refusal = 'its base sub-ticket is gone'
    return status
  }

  const counts = await git.behindAhead(worktree.path, ticket.branch, baseRef)
  status.behind = counts.behind
  status.ahead = counts.ahead

  // "Has the base already landed?" — asked of git, not of a forge, so it answers offline and for a
  // base branch that was never a PR at all.
  if (ticket.baseType === 'ticket' && baseTicket) {
    const defaultRef = `${config.remote}/${config.defaultBranch}`
    const baseTip = await git.revParse(root, baseTicket.branch)
    status.baseMergedIntoDefault = baseTip
      ? await git.isAncestor(root, baseTip, defaultRef)
      : false
  }

  status.refusal = await rebaseRefusal(ticket.id, worktree.id)
  // Being up to date is not a refusal — there is simply nothing to do, and a disabled button with
  // no reason reads as broken. `behind === 0` is what the UI checks for that.
  //
  // A merged base counts as something to do even at 0 behind: the base stopped moving when it
  // merged, so the work waiting is the retarget, not a catch-up.
  status.canRebase =
    status.refusal === null && (status.behind > 0 || status.baseMergedIntoDefault)
  return status
}

/**
 * Every sub-ticket in a project, in one pass.
 *
 * Sequential, not `Promise.all`: each status is several git invocations, and twenty sub-tickets
 * fanned out at once is eighty git processes competing for the same object store. The screens are
 * reading a cached result, so a few hundred milliseconds here costs nothing a person notices.
 *
 * Sub-tickets without a worktree are skipped rather than reported: there is no branch to compare,
 * and a row with no worktree already says so.
 */
export async function baseStatusesOf(
  projectId: string,
  root: string,
  config: ProjectConfig,
): Promise<BaseStatus[]> {
  const statuses: BaseStatus[] = []
  for (const ticket of listProjectTickets(projectId)) {
    const worktree = getWorktreeByTicket(ticket.id)
    if (!worktree || worktree.state === 'removed') continue
    try {
      statuses.push(await baseStatusOf(ticket, root, config))
    } catch {
      // A worktree that has been deleted from disk, or a branch someone removed by hand: the other
      // rows must still get their numbers.
    }
  }
  return statuses
}

/**
 * The three refusals, in the order that makes them readable (SPEC §7). Each one is a sentence the
 * row can show as-is; a rebase is never silently skipped.
 *
 * A live session is first because it is the one a person can fix instantly and the one that would
 * do the most damage: rewriting the branch under a running subprocess leaves it holding a worktree
 * whose HEAD moved mid-edit.
 */
export async function rebaseRefusal(ticketId: string, worktreeId: string): Promise<string | null> {
  if (liveSessionCount(ticketId) > 0) {
    return 'a session is running here — stop it first'
  }

  // Through `inspectWorktree`, not `changedFiles`: a worktree with overlays stamped into it is
  // *always* modified by design, and counting those as dirt would refuse every rebase in any
  // project that uses overlays.
  const dirt = await inspectWorktree(worktreeId)
  if (dirt.rebaseInProgress) return 'a rebase is already in progress'
  if (dirt.files.length > 0) {
    return `${dirt.files.length} uncommitted change${dirt.files.length === 1 ? '' : 's'} — commit or stash first`
  }
  return null
}
