import type { PrState } from '@shared/types'
import { bus } from './bus'
import * as git from './git'
import * as gh from './gh'
import { requireProject } from './store/projects'
import { getTicket, requireTicket } from './store/tickets'
import { getWorktreeByTicket } from './store/worktrees'
import { projectConfig } from './worktree-service'

/**
 * Stacked draft pull requests (SPEC §7).
 *
 * A dependent's PR is opened against its **base ticket's branch**, not against develop, so the diff
 * shows that sub-ticket's own work and nothing else. When the base merges, the PR is retargeted to
 * develop — the same moment the branch itself is retargeted.
 *
 * Pushing happens here, and only from a button press. `atlas never pushes on its own` means
 * unattended: opening a pull request for a branch that exists only locally is impossible, so the
 * control says "Push & open draft PR" and the push is part of what was asked for.
 */

export async function prStateOf(ticketId: string): Promise<PrState> {
  const ticket = requireTicket(ticketId)
  const project = requireProject(ticket.projectId)
  const config = projectConfig(project.root)
  const worktree = getWorktreeByTicket(ticketId)

  const state: PrState = {
    ticketId,
    available: false,
    pushed: false,
    pr: null,
    intendedBase: intendedBase(ticket.id) ?? config.defaultBranch,
    error: null,
  }
  if (!worktree || worktree.state === 'removed') return state

  state.available = await gh.isAvailable(worktree.path)
  state.pushed = Boolean(
    await git.revParse(project.root, `refs/remotes/${config.remote}/${ticket.branch}`),
  )
  if (!state.available) {
    state.error = 'the GitHub CLI (gh) is not installed or not signed in'
    return state
  }

  const found = await gh.prForBranch(worktree.path, ticket.branch)
  if (!found.ok) {
    state.error = found.error ?? null
    return state
  }
  state.pr = found.value ?? null
  return state
}

/** Where this sub-ticket's PR should point: its base ticket's branch, or the default branch. */
function intendedBase(ticketId: string): string | null {
  const ticket = getTicket(ticketId)
  if (!ticket) return null
  if (ticket.baseType === 'ticket' && ticket.baseTicketId) {
    return getTicket(ticket.baseTicketId)?.branch ?? null
  }
  return ticket.baseBranch
}

export async function openDraftPr(ticketId: string): Promise<PrState> {
  const ticket = requireTicket(ticketId)
  const project = requireProject(ticket.projectId)
  const config = projectConfig(project.root)
  const worktree = getWorktreeByTicket(ticketId)
  if (!worktree || worktree.state === 'removed') {
    return { ...(await prStateOf(ticketId)), error: 'this sub-ticket has no worktree' }
  }

  const base = intendedBase(ticketId) ?? config.defaultBranch
  try {
    // Set-upstream, not force: a branch whose remote has diverged is a conversation to have, not a
    // thing to overwrite.
    await git.pushBranch(project.root, config.remote, ticket.branch)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ...(await prStateOf(ticketId)), error: message }
  }

  const created = await gh.createDraftPr(worktree.path, {
    base,
    title: `${ticket.key} ${ticket.title}`,
    body: dependentBody(ticket.baseType === 'ticket' ? base : null, config.defaultBranch),
  })
  const state = await prStateOf(ticketId)
  if (!created.ok) state.error = created.error ?? null
  bus.emit({ type: 'ticket.changed', ticketId, projectId: ticket.projectId })
  return state
}

/**
 * The body a stacked PR opens with. It exists so a reviewer who lands on it out of context knows
 * why it is a draft and what it is waiting for — that is the single most confusing thing about a
 * stack seen from the outside.
 */
function dependentBody(baseBranch: string | null, defaultBranch: string): string {
  if (!baseBranch) return 'Opened by atlas.'
  return [
    `Stacked on \`${baseBranch}\`, so this diff shows only this sub-ticket's own work.`,
    '',
    `Draft until that branch merges; it will then be retargeted onto \`${defaultBranch}\`.`,
  ].join('\n')
}

/** Points an open PR at the default branch, after its base has landed. */
export async function retargetPr(ticketId: string): Promise<PrState> {
  const ticket = requireTicket(ticketId)
  const project = requireProject(ticket.projectId)
  const config = projectConfig(project.root)
  const worktree = getWorktreeByTicket(ticketId)

  const state = await prStateOf(ticketId)
  if (!worktree || !state.pr) {
    return { ...state, error: state.error ?? 'no open pull request for this branch' }
  }

  const result = await gh.retargetPr(worktree.path, ticket.branch, config.defaultBranch)
  const after = await prStateOf(ticketId)
  if (!result.ok) after.error = result.error ?? null
  return after
}
