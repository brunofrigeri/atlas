import { BrowserWindow, Notification } from 'electron'
import { attentionFor, type AttentionReason } from '@shared/attention'
import type { AtlasEvent } from '@shared/ipc'
import { NOTIFY_DEFAULT, SETTING_KEYS } from '@shared/settings'
import type { SessionPlace, SessionState } from '@shared/types'
import { bus } from './bus'
import { getSession, listAllSessions } from './store/sessions'
import { getSetting } from './store/settings'

/**
 * Telling you a session wants you, when you are not looking at it.
 *
 * A session blocks on an approval and then waits — indefinitely, silently, costing nothing and
 * finishing nothing. That is the failure this exists to stop: work parked behind a question nobody
 * knew had been asked.
 *
 * Three things are worth interrupting someone for, and they are deliberately not "anything that
 * changed": a session `blocked` on a question, one that `finished` its turn, and one that `failed`.
 * Which transitions those are — and which are pointedly excluded — is `shared/attention.ts`; this
 * module decides whether to *show* it and what it says.
 *
 * This lives in main, on the same `bus` the renderer reads, for the reason the auto-rebase watch
 * does: one thing happened, and a second description of it would drift from the first.
 */

/** The last state we saw, so a *transition* can be told from a repeat (`shared/attention.ts`). */
const seen = new Map<string, SessionState>()

/**
 * Which session is on screen, as last reported by the renderer. Null when the chat screen is not
 * open at all.
 *
 * Needed because "is atlas focused" is the wrong question. The case this feature is for is three
 * sessions running while you work in a fourth — the app is focused the whole time. Only the one
 * conversation you are actually watching should stay quiet.
 */
let watching: string | null = null

export function setWatchedSession(sessionId: string | null): void {
  watching = sessionId
}

function enabled(): boolean {
  const stored = getSetting(SETTING_KEYS.notifications)
  return stored === null ? NOTIFY_DEFAULT : stored === 'on'
}

/** Whether the person can already see this session's state change happen. */
function alreadyLooking(sessionId: string): boolean {
  return watching === sessionId && BrowserWindow.getFocusedWindow() !== null
}

function placeOf(sessionId: string): SessionPlace | null {
  // The full place, not `getSession`: the notification names the project and the ticket, and
  // clicking it has to reach the right route, which needs `subProjectId`.
  return listAllSessions().find((session) => session.id === sessionId) ?? null
}

/** `chronos-mobile · SCHED-4717`, or as much of it as the session has. */
function whereOf(place: SessionPlace): string {
  return [place.projectName, place.ticketKey ?? place.subProjectTitle].filter(Boolean).join(' · ')
}

function bodyOf(reason: AttentionReason, place: SessionPlace): string {
  const title = place.title ?? 'Untitled session'
  if (reason === 'blocked') return `${title} is waiting for an answer`
  if (reason === 'failed') return `${title} stopped: ${place.lastError ?? 'an error'}`
  return `${title} finished its turn`
}

function show(reason: AttentionReason, sessionId: string): void {
  if (!enabled() || !Notification.isSupported()) return
  if (alreadyLooking(sessionId)) return

  const place = placeOf(sessionId)
  if (!place) return

  const notification = new Notification({
    title: whereOf(place) || 'atlas',
    body: bodyOf(reason, place),
    // Only the blocked case is genuinely waiting on a human. A finished turn and a failed session
    // are worth knowing and are not worth a sound at midnight.
    silent: reason !== 'blocked',
  })

  notification.on('click', () => {
    const window = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed())
    if (window) {
      if (window.isMinimized()) window.restore()
      window.show()
      window.focus()
    }
    // The renderer owns navigation — it holds the router. Main says which session, not which route,
    // so there is one place that knows how a session maps to a URL (`session-route.ts`).
    bus.emit({ type: 'notify.activate', sessionId })
  })

  notification.show()
}

/**
 * Start watching. Returns the unsubscribe, as the other `bus` watchers do.
 *
 * Nothing is notified for a session whose state we have not seen before: on startup every live
 * session is "new" to this map, and a cold start that fired a notification per session it found
 * would be a burst of news about things that happened while atlas was not running.
 */
export function startNotifications(): () => void {
  for (const session of listAllSessions()) seen.set(session.id, session.state)

  return bus.subscribe((event: AtlasEvent) => {
    if (event.type === 'session.approval') {
      show('blocked', event.sessionId)
      return
    }

    if (event.type !== 'session.changed') return

    const session = getSession(event.sessionId)
    if (!session) {
      seen.delete(event.sessionId)
      return
    }

    const before = seen.get(event.sessionId) ?? null
    seen.set(event.sessionId, session.state)

    const reason = attentionFor(before, session.state)
    if (reason) show(reason, event.sessionId)
  })
}
