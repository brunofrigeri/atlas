import type { AutoRebaseRun, RebaseResult } from '@shared/types'
import { baseStatusesOf } from './base-status'
import { bus } from './bus'
import * as git from './git'
import { requireProject } from './store/projects'
import { getSession } from './store/sessions'
import { getTicket } from './store/tickets'
import { getWorktreeByTicket } from './store/worktrees'
import { rebaseTicket, undoableRebase } from './rebase-service'
import { projectConfig } from './worktree-service'

/**
 * Opt-in automatic catch-up for dependents (SPEC §7). Default off, and off is the honest default:
 * a tool that rewrites branch history on a timer has to be asked for.
 *
 * Four rules, each of which exists because its absence is how this feature goes wrong:
 *
 *   - **Serialised per project.** Two rebases in one repo at once fight over the same object store
 *     and the same index lock.
 *   - **Only idle, clean, not diverged.** The same gate as a manual rebase, re-read per ticket
 *     rather than once for the run — a session can start while the run is three tickets in.
 *   - **A conflict aborts.** The manual path leaves a conflict in progress and hands it to a
 *     session; here nobody asked for it, so the branch goes back exactly as it was. Half a rebase
 *     left in a worktree someone is not looking at is the worst of both.
 *   - **Never pushes.** As everywhere else.
 */

/** One run per project at a time; a second request while one is in flight is dropped, not queued. */
const running = new Set<string>()

export async function autoRebaseProject(projectId: string): Promise<AutoRebaseRun> {
  const project = requireProject(projectId)
  const config = projectConfig(project.root)

  const run: AutoRebaseRun = {
    projectId,
    enabled: config.autoRebaseDependents,
    considered: 0,
    rebased: [],
    skipped: [],
    aborted: [],
    startedAt: new Date().toISOString(),
  }

  if (!config.autoRebaseDependents) return run
  if (running.has(projectId)) {
    run.skipped.push({ ticketId: '', key: '', reason: 'a run is already in progress' })
    return run
  }

  running.add(projectId)
  try {
    const statuses = await baseStatusesOf(projectId, project.root, config)
    for (const status of statuses) {
      // Dependents only. A branch-based ticket behind origin/develop is a judgement call about when
      // to take other people's work; a dependent behind its own base is just bookkeeping.
      if (status.kind !== 'ticket') continue
      run.considered += 1

      const ticket = getTicket(status.ticketId)
      if (!ticket) continue
      const key = ticket.key

      if (status.refusal) {
        run.skipped.push({ ticketId: ticket.id, key, reason: status.refusal })
        continue
      }
      if (status.behind === 0 && !status.baseMergedIntoDefault) continue
      // Retargeting rewrites which branch a PR is aimed at. That is not a thing to do unattended.
      if (status.baseMergedIntoDefault) {
        run.skipped.push({ ticketId: ticket.id, key, reason: 'base merged — retarget by hand' })
        continue
      }

      const result = await rebaseTicket(ticket.id, { handOffConflict: false })
      if (result.outcome === 'rebased') {
        run.rebased.push({ ticketId: ticket.id, key, behindBefore: result.behindBefore })
        continue
      }
      if (result.outcome === 'conflicted') {
        await abortBack(ticket.id, result)
        run.aborted.push({ ticketId: ticket.id, key, conflicted: result.conflicted })
        continue
      }
      if (result.outcome === 'refused') {
        run.skipped.push({ ticketId: ticket.id, key, reason: result.message ?? 'refused' })
      }
    }
  } finally {
    running.delete(projectId)
  }

  run.finishedAt = new Date().toISOString()
  if (run.rebased.length > 0 || run.aborted.length > 0) {
    bus.emit({ type: 'autoRebase.ran', run })
  }
  return run
}

/**
 * Puts a conflicted auto-rebase back where it started.
 *
 * `rebase --abort` alone is enough in the normal case; the reset is the belt-and-braces half, for
 * the case where the abort itself fails and would otherwise leave the branch mid-rebase. Both are
 * safe here only because the gate proved the tree was clean moments ago.
 */
async function abortBack(ticketId: string, result: RebaseResult): Promise<void> {
  const worktree = getWorktreeByTicket(ticketId)
  if (!worktree) return
  await git.rebaseAbort(worktree.path)
  if (result.previousSha && (await git.rebaseInProgress(worktree.path))) {
    await git.resetHard(worktree.path, result.previousSha)
  }
}

/**
 * When a pass runs by itself.
 *
 * The trigger is a session in the project going quiet, not a timer: a dependent falls behind when
 * its base branch gains a commit, and a session finishing a turn is overwhelmingly when that
 * happened. A clock would instead wake up at arbitrary moments, usually with nothing to do, and
 * occasionally in the middle of something.
 *
 * Debounced per project, because the last turn of a session emits several state changes, and
 * because a stack being worked on produces a burst of them.
 */
const pending = new Map<string, NodeJS.Timeout>()
const SETTLE_MS = 4000

export function startAutoRebaseWatch(): () => void {
  return bus.subscribe((event) => {
    if (event.type !== 'session.changed') return
    const session = sessionProject(event.sessionId)
    if (!session) return

    clearTimeout(pending.get(session))
    pending.set(
      session,
      setTimeout(() => {
        pending.delete(session)
        void autoRebaseProject(session).catch(() => undefined)
      }, SETTLE_MS),
    )
  })
}

function sessionProject(sessionId: string): string | null {
  const session = getSession(sessionId)
  // Only once it has stopped. Rebasing a dependent while its *base* is mid-turn is allowed — the
  // gate is about the ticket being rebased — but there is no point starting while work continues.
  if (!session || session.state === 'running' || session.state === 'awaiting_permission') return null
  return session.projectId
}

export function stopAutoRebaseWatch(): void {
  for (const timer of pending.values()) clearTimeout(timer)
  pending.clear()
}

/** Whether anything from the last run can still be undone, for the banner's "Undo" (SPEC §7). */
export function undoableIn(run: AutoRebaseRun): { ticketId: string; key: string }[] {
  return run.rebased.filter((entry) => undoableRebase(entry.ticketId) !== null)
}
