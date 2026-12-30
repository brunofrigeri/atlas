import type { UpdateState } from './types'

/**
 * When it is safe to replace the running app, and what to say when it is not.
 *
 * A session is a live `claude` subprocess holding a worktree. Relaunching mid-turn kills it and
 * loses work that has already been paid for, so installing is gated on there being none — whereas
 * *downloading* is never gated, because a file on disk costs nothing and makes the eventual restart
 * instant.
 *
 * The rule lives here, in `shared`, rather than in `main/updater.ts`, for two reasons: the renderer
 * needs the same answer to disable its button and explain why, and `updater.ts` imports `electron`
 * so the test runner cannot load it under `ELECTRON_RUN_AS_NODE` (as `shared/attention.ts`).
 */

export function canInstallNow(state: UpdateState, liveSessions: number): boolean {
  return state === 'ready' && liveSessions === 0
}

/**
 * Why the restart is unavailable, as a sentence, or null when it is available.
 *
 * Naming the count matters: "cannot restart" invites a second click, while "2 sessions are still
 * running" says what to go and do about it.
 */
export function installBlockedReason(state: UpdateState, liveSessions: number): string | null {
  if (state !== 'ready') return 'No update is waiting.'
  if (liveSessions > 0) {
    const plural = liveSessions === 1 ? 'session is' : 'sessions are'
    return `${liveSessions} ${plural} still running — the update applies when you quit.`
  }
  return null
}
