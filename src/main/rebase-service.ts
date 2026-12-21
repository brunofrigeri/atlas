import type { RebaseResult } from '@shared/types'
import { baseStatusOf, rebaseRefusal } from './base-status'
import { bus } from './bus'
import * as git from './git'
import { requireProject } from './store/projects'
import { getTicket, requireTicket, updateTicket } from './store/tickets'
import { getWorktreeByTicket } from './store/worktrees'
import { createSession, sendToSession } from './session-service'
import { projectConfig } from './worktree-service'

/**
 * Catching a dependent up with its base (SPEC §7).
 *
 * Rebase, not merge: a stack of dependent branches reviewed as merges is unreadable, and the whole
 * arrangement exists so each sub-ticket's PR shows only its own work.
 *
 * Three things this module will not do, by design:
 *   - run while a session is live, the tree is dirty, or a rebase is already in progress;
 *   - resolve a conflict itself — it leaves the rebase in progress and hands it to that ticket's
 *     own session, which has the context to fix it;
 *   - push anything, ever.
 */

/** How long an auto-rebase can be undone for (SPEC §7). */
export const UNDO_WINDOW_MS = 10 * 60 * 1000

interface UndoEntry {
  ticketId: string
  sha: string
  at: number
}

/** In memory on purpose: an undo that survives a restart would reset a branch someone has moved on from. */
const undoable = new Map<string, UndoEntry>()

export async function rebaseTicket(
  ticketId: string,
  options: { handOffConflict?: boolean } = {},
): Promise<RebaseResult> {
  const ticket = requireTicket(ticketId)
  const project = requireProject(ticket.projectId)
  const config = projectConfig(project.root)
  const worktree = getWorktreeByTicket(ticket.id)

  const base = { ticketId, previousSha: null, behindBefore: 0, conflicted: [] }

  if (!worktree || worktree.state === 'removed') {
    return { ...base, outcome: 'refused', message: 'this sub-ticket has no worktree' }
  }

  const status = await baseStatusOf(ticket, project.root, config)
  if (status.refusal) {
    return { ...base, outcome: 'refused', message: status.refusal, behindBefore: status.behind }
  }
  if (!status.baseRef) {
    return { ...base, outcome: 'refused', message: 'its base sub-ticket is gone' }
  }
  // The merged check comes **before** the behind check, and the order is load-bearing: a dependent
  // whose base has landed is 0 behind that base — the base stopped moving when it merged — while
  // being behind develop by everything that landed after it. Checking `behind` first meant the one
  // case retargeting exists for always answered "up to date".
  if (status.baseMergedIntoDefault) {
    return retargetTicket(ticketId, options)
  }

  if (status.behind === 0) {
    return { ...base, outcome: 'up-to-date', message: null }
  }

  const previousSha = await git.revParse(worktree.path, 'HEAD')
  const result = await git.rebaseOnto(worktree.path, status.baseRef)

  if (result.ok) {
    remember(ticketId, previousSha)
    bus.emit({ type: 'worktree.changed', worktreeId: worktree.id, ticketId })
    return {
      ...base,
      outcome: 'rebased',
      previousSha,
      behindBefore: status.behind,
      message: result.output || null,
    }
  }

  // Left in progress deliberately. The worktree is now a half-finished rebase, which is exactly the
  // state a session needs to fix it — and the removal gate already refuses to touch it.
  const handed = options.handOffConflict === false ? undefined : await handOff(ticket.id, result.conflicted, status.baseRef)
  bus.emit({ type: 'worktree.changed', worktreeId: worktree.id, ticketId })
  return {
    ...base,
    outcome: 'conflicted',
    previousSha,
    behindBefore: status.behind,
    conflicted: result.conflicted,
    message: result.output || null,
    ...(handed ? { sessionId: handed } : {}),
  }
}

/**
 * The base merged: move this branch's own commits onto the default branch and leave the base behind
 * (SPEC §7).
 *
 * `--onto origin/<default> <baseShaAtCreate> <branch>` — the recorded start point is what makes this
 * possible. Without it there is no way to say which commits are this ticket's own once the base
 * branch's history has been rewritten by its own rebase or squash-merge.
 */
export async function retargetTicket(
  ticketId: string,
  options: { handOffConflict?: boolean } = {},
): Promise<RebaseResult> {
  const ticket = requireTicket(ticketId)
  const project = requireProject(ticket.projectId)
  const config = projectConfig(project.root)
  const worktree = getWorktreeByTicket(ticket.id)
  const base = { ticketId, previousSha: null, behindBefore: 0, conflicted: [] }

  if (!worktree || worktree.state === 'removed') {
    return { ...base, outcome: 'refused', message: 'this sub-ticket has no worktree' }
  }
  const refusal = await rebaseRefusal(ticket.id, worktree.id)
  if (refusal) return { ...base, outcome: 'refused', message: refusal }

  if (!ticket.baseShaAtCreate) {
    return {
      ...base,
      outcome: 'refused',
      message: 'no recorded start point — rebase onto develop by hand',
    }
  }

  await git.fetch(project.root, config.remote, config.defaultBranch)
  const onto = `${config.remote}/${config.defaultBranch}`
  const previousSha = await git.revParse(worktree.path, 'HEAD')
  const result = await git.rebaseOnto(worktree.path, onto, ticket.baseShaAtCreate)

  if (result.ok) {
    // The branch now stands on the default branch on its own; the base ticket is no longer its base.
    // Leaving the row pointing at a merged sibling is how a stack silently stops making sense.
    updateTicket(ticketId, {
      baseType: 'branch',
      baseBranch: config.defaultBranch,
      baseTicketId: null,
    })
    remember(ticketId, previousSha)
    bus.emit({ type: 'ticket.changed', ticketId, projectId: ticket.projectId })
    bus.emit({ type: 'worktree.changed', worktreeId: worktree.id, ticketId })
    return { ...base, outcome: 'rebased', previousSha, message: `retargeted onto ${onto}` }
  }

  const handed =
    options.handOffConflict === false ? undefined : await handOff(ticket.id, result.conflicted, onto)
  bus.emit({ type: 'worktree.changed', worktreeId: worktree.id, ticketId })
  return {
    ...base,
    outcome: 'conflicted',
    previousSha,
    conflicted: result.conflicted,
    message: result.output || null,
    ...(handed ? { sessionId: handed } : {}),
  }
}

/**
 * What the session is told. Pure, and separate from starting one, for two reasons: it is the part
 * worth testing, and starting a session spawns a `claude` subprocess that costs money — which a
 * test suite must never do by accident.
 *
 * The conflicted files are named rather than described, because the first thing the session would
 * otherwise do is run `git status` to find out.
 */
export function conflictPrompt(branch: string, baseRef: string, conflicted: string[]): string {
  return [
    `A rebase of \`${branch}\` onto \`${baseRef}\` stopped on a conflict. The rebase is still in`,
    'progress in this worktree — it has not been aborted.',
    '',
    conflicted.length > 0
      ? `Conflicted files:\n${conflicted.map((file) => `- ${file}`).join('\n')}`
      : 'Run `git status` to see what it stopped on.',
    '',
    'Resolve the conflicts, keeping the intent of both sides, then `git add` them and run',
    '`git rebase --continue`. If the two sides genuinely cannot be reconciled, stop and explain why',
    'rather than guessing — do not run `git rebase --abort` without saying so first.',
    '',
    'Do not push anything.',
  ].join('\n')
}

/**
 * Hands a stopped rebase to a session of its own.
 *
 * A new session rather than whichever one happens to exist, and `acceptEdits` because editing files
 * is what resolving a conflict *is* — asking for each hunk would make this useless.
 *
 * This spends tokens, so it happens only on the path where someone pressed Rebase and is watching.
 * The auto-rebase path never calls it: SPEC §7 says a conflict there aborts instead.
 */
async function handOff(
  ticketId: string,
  conflicted: string[],
  baseRef: string,
): Promise<string | undefined> {
  const ticket = getTicket(ticketId)
  if (!ticket) return undefined

  try {
    const session = createSession({
      projectId: ticket.projectId,
      ticketId,
      title: 'Resolve rebase conflict',
      permissionMode: 'acceptEdits',
    })
    await sendToSession(session.id, conflictPrompt(ticket.branch, baseRef, conflicted))
    return session.id
  } catch {
    // A conflict that could not be handed off is still a conflict the caller must report. Failing
    // here — the live-session cap, a missing credential — must not become "the rebase failed".
    return undefined
  }
}

function remember(ticketId: string, sha: string | null): void {
  if (!sha) return
  undoable.set(ticketId, { ticketId, sha, at: Date.now() })
}

/** Whether this ticket can still be put back, and to what. */
export function undoableRebase(ticketId: string): { sha: string; expiresAt: string } | null {
  const entry = undoable.get(ticketId)
  if (!entry) return null
  if (Date.now() - entry.at > UNDO_WINDOW_MS) {
    undoable.delete(ticketId)
    return null
  }
  return { sha: entry.sha, expiresAt: new Date(entry.at + UNDO_WINDOW_MS).toISOString() }
}

/**
 * Puts the branch back where it was before the rebase, within the window.
 *
 * Re-checks the gate first: the tip it would reset to is only safe while the tree is still clean,
 * and something may well have happened in the ten minutes since.
 */
export async function undoRebase(ticketId: string): Promise<RebaseResult> {
  const ticket = requireTicket(ticketId)
  const worktree = getWorktreeByTicket(ticketId)
  const entry = undoableRebase(ticketId)
  const base = { ticketId, previousSha: null, behindBefore: 0, conflicted: [] }

  if (!entry) return { ...base, outcome: 'refused', message: 'nothing to undo' }
  if (!worktree || worktree.state === 'removed') {
    return { ...base, outcome: 'refused', message: 'this sub-ticket has no worktree' }
  }
  const refusal = await rebaseRefusal(ticketId, worktree.id)
  if (refusal) return { ...base, outcome: 'refused', message: refusal }

  await git.resetHard(worktree.path, entry.sha)
  undoable.delete(ticketId)
  bus.emit({ type: 'worktree.changed', worktreeId: worktree.id, ticketId: ticket.id })
  return { ...base, outcome: 'rebased', previousSha: entry.sha, message: `back to ${entry.sha.slice(0, 8)}` }
}
