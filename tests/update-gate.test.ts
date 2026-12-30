import { describe, expect, it } from 'vitest'
import { canInstallNow, installBlockedReason } from '../src/shared/update-gate'

/**
 * The rule that keeps an update from destroying a turn (`main/updater.ts`). Tested here because the
 * updater imports `electron`, and because the refusals are the whole point.
 */
describe('canInstallNow', () => {
  it('installs only when a build is waiting and nothing is running', () => {
    expect(canInstallNow('ready', 0)).toBe(true)
  })

  it('refuses while any session is live, however many', () => {
    // A session is a `claude` subprocess holding a worktree; relaunching loses its turn.
    expect(canInstallNow('ready', 1)).toBe(false)
    expect(canInstallNow('ready', 7)).toBe(false)
  })

  it('refuses when there is nothing downloaded yet', () => {
    // `available` means found, not fetched — quitAndInstall would have no file to swap in.
    expect(canInstallNow('available', 0)).toBe(false)
    expect(canInstallNow('downloading', 0)).toBe(false)
    expect(canInstallNow('checking', 0)).toBe(false)
    expect(canInstallNow('idle', 0)).toBe(false)
    expect(canInstallNow('error', 0)).toBe(false)
  })
})

describe('installBlockedReason', () => {
  it('says nothing when the restart is actually available', () => {
    expect(installBlockedReason('ready', 0)).toBe(null)
  })

  it('counts the sessions, and agrees with itself about plurals', () => {
    expect(installBlockedReason('ready', 1)).toBe(
      '1 session is still running — the update applies when you quit.',
    )
    expect(installBlockedReason('ready', 3)).toBe(
      '3 sessions are still running — the update applies when you quit.',
    )
  })

  it('explains an empty queue rather than blaming the sessions', () => {
    expect(installBlockedReason('idle', 0)).toBe('No update is waiting.')
    // Sessions running is not the reason when there is nothing to install in the first place.
    expect(installBlockedReason('downloading', 2)).toBe('No update is waiting.')
  })

  it('never disagrees with the gate', () => {
    const states = ['idle', 'checking', 'available', 'downloading', 'ready', 'error'] as const
    for (const state of states) {
      for (const live of [0, 1, 4]) {
        expect(canInstallNow(state, live)).toBe(installBlockedReason(state, live) === null)
      }
    }
  })
})
