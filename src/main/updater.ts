import { app } from 'electron'
import pkg from 'electron-updater'
import { canInstallNow, installBlockedReason } from '@shared/update-gate'
import type { UpdateState, UpdateStatus } from '@shared/types'
import { bus } from './bus'
import { listLiveSessions } from './store/sessions'

/**
 * Keeping the installed app current.
 *
 * `electron-updater` polls the `latest-mac.yml` that `electron-builder`'s `publish:` block writes
 * into each GitHub release, downloads the new build, and swaps it in on relaunch. The repo is
 * public, so the client needs no credential of its own.
 *
 * The one rule this module exists to enforce: **never relaunch while a session is live.** A session
 * is a `claude` subprocess holding a worktree, and replacing the app under it loses a turn that has
 * already been paid for. Downloading is unconditional — a file on disk costs nothing and makes the
 * eventual restart instant — but installing waits.
 *
 * Mostly that happens by itself. `autoInstallOnAppQuit` hands the swap to the existing `before-quit`
 * handler in `index.ts`, which already sets `quitting`, calls `stopAllRunners()` and waits for the
 * subprocesses to go. The explicit "Restart now" path is the one that has to check, and it checks
 * here in main rather than trusting the screen's own disabled button.
 */

// electron-updater ships CommonJS; `autoUpdater` is a property of the default export, not a named
// one. Destructuring the namespace is what works under both bundlers.
const { autoUpdater } = pkg

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000

let state: UpdateState = 'idle'
let availableVersion: string | null = null
let percent: number | null = null
let message: string | null = null

export function updateStatus(): UpdateStatus {
  return {
    state,
    currentVersion: app.getVersion(),
    availableVersion,
    percent,
    message,
    liveSessions: listLiveSessions().length,
  }
}

function moveTo(next: UpdateState, patch: Partial<UpdateStatus> = {}): void {
  state = next
  if ('availableVersion' in patch) availableVersion = patch.availableVersion ?? null
  if ('percent' in patch) percent = patch.percent ?? null
  if ('message' in patch) message = patch.message ?? null
  bus.emit({ type: 'update.status', status: updateStatus() })
}

/** Ask now. Safe to call when a check is already running — electron-updater coalesces. */
export async function checkForUpdate(): Promise<UpdateStatus> {
  if (!app.isPackaged) {
    // A dev build has no release to compare against, and `checkForUpdates` would throw about a
    // missing `app-update.yml`. Say so plainly rather than surfacing that as an error state.
    moveTo('idle', { message: 'Updates apply to installed builds only.' })
    return updateStatus()
  }
  moveTo('checking', { message: null })
  try {
    await autoUpdater.checkForUpdates()
  } catch (error) {
    moveTo('error', { message: error instanceof Error ? error.message : String(error) })
  }
  return updateStatus()
}

/**
 * Relaunch into the waiting version, unless a session would be lost.
 *
 * The refusal is the point: the renderer disables its own button, but a screen can be stale and the
 * decision has to be made where the session list actually is.
 */
export function installUpdate(): { installing: boolean; reason: string | null } {
  const live = listLiveSessions().length
  if (!canInstallNow(state, live)) {
    return { installing: false, reason: installBlockedReason(state, live) }
  }
  // `isSilent: true`, `isForceRunAfter: true`: no installer UI, and come back up afterwards. The
  // quit this triggers still runs `before-quit`, so the (empty) runner set is torn down properly.
  setImmediate(() => autoUpdater.quitAndInstall(true, true))
  return { installing: true, reason: null }
}

/** Start checking. Returns the teardown, as the other watchers in main do. */
export function startUpdater(): () => void {
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  // A prerelease is for whoever asked for it, not for everyone with the app open.
  autoUpdater.allowPrerelease = false
  // The updater's own logging would otherwise go nowhere useful; atlas prefixes its console lines.
  autoUpdater.logger = {
    info: (m: unknown) => console.log('[atlas:update]', m),
    warn: (m: unknown) => console.warn('[atlas:update]', m),
    error: (m: unknown) => console.error('[atlas:update]', m),
    debug: () => undefined,
  }

  autoUpdater.on('checking-for-update', () => moveTo('checking', { message: null }))
  autoUpdater.on('update-available', (info: { version: string }) =>
    moveTo('available', { availableVersion: info.version, percent: 0 }),
  )
  autoUpdater.on('update-not-available', () =>
    moveTo('idle', { availableVersion: null, percent: null, message: null }),
  )
  autoUpdater.on('download-progress', (progress: { percent: number }) =>
    moveTo('downloading', { percent: Math.round(progress.percent) }),
  )
  autoUpdater.on('update-downloaded', (info: { version: string }) =>
    moveTo('ready', { availableVersion: info.version, percent: 100 }),
  )
  autoUpdater.on('error', (error: Error) =>
    moveTo('error', { message: error.message || 'The update failed.' }),
  )

  void checkForUpdate()
  const timer = setInterval(() => void checkForUpdate(), CHECK_EVERY_MS)

  return () => {
    clearInterval(timer)
    autoUpdater.removeAllListeners()
  }
}
