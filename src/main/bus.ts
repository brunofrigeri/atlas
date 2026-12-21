import type { BrowserWindow } from 'electron'
import { EVENT_CHANNEL, type AtlasEvent } from '@shared/ipc'

/**
 * The one main → renderer event path. Everything the UI learns about asynchronously — session
 * deltas, approvals, worktree progress, poller results — goes through here, so the renderer has a
 * single subscription and a single dispatch (SPEC §2).
 */
class EventBus {
  private windows = new Set<BrowserWindow>()
  private listeners = new Set<(event: AtlasEvent) => void>()

  register(window: BrowserWindow): void {
    this.windows.add(window)
    window.on('closed', () => this.windows.delete(window))
  }

  /**
   * Main-process listeners on the same stream the renderer sees. Used by the auto-rebase watch,
   * which reacts to a session going quiet (SPEC §7).
   *
   * Deliberately the same events rather than a second internal channel: one thing happened, and two
   * descriptions of it would drift.
   */
  subscribe(listener: (event: AtlasEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * Whether any window is open. The PR poller asks: polling GitHub every two minutes for a UI
   * nobody is looking at spends someone's rate limit on nothing (SPEC §9).
   */
  hasWindow(): boolean {
    for (const window of this.windows) if (!window.isDestroyed()) return true
    return false
  }

  emit(event: AtlasEvent): void {
    for (const window of this.windows) {
      // A window can be closing between the `closed` handler and this call.
      if (!window.isDestroyed()) window.webContents.send(EVENT_CHANNEL, event)
    }
    for (const listener of this.listeners) {
      // A throwing listener must not stop the rest, nor the window send above it.
      try {
        listener(event)
      } catch {
        /* a listener's own problem */
      }
    }
  }
}

export const bus = new EventBus()
