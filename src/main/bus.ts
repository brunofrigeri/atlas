import type { BrowserWindow } from 'electron'
import { EVENT_CHANNEL, type AtlasEvent } from '@shared/ipc'

/**
 * The one main → renderer event path. Everything the UI learns about asynchronously — session
 * deltas, approvals, worktree progress, poller results — goes through here, so the renderer has a
 * single subscription and a single dispatch (SPEC §2).
 */
class EventBus {
  private windows = new Set<BrowserWindow>()

  register(window: BrowserWindow): void {
    this.windows.add(window)
    window.on('closed', () => this.windows.delete(window))
  }

  emit(event: AtlasEvent): void {
    for (const window of this.windows) {
      // A window can be closing between the `closed` handler and this call.
      if (!window.isDestroyed()) window.webContents.send(EVENT_CHANNEL, event)
    }
  }
}

export const bus = new EventBus()
