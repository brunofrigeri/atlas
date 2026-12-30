import { useCallback, useEffect, useState } from 'react'
import type { UpdateStatus } from '@shared/types'
import { installBlockedReason } from '@shared/update-gate'
import { invoke, useAtlasEvents } from './bridge'

/**
 * The updater's state, for whoever is drawing it.
 *
 * Seeded from `update.status` and then kept current by the event of the same name: a screen that
 * opens halfway through a download has missed every event so far, and an updater that only spoke in
 * events would leave it blank until the next one.
 *
 * Not in TanStack Query: there is no refetching to do. One value, pushed from main.
 */
export function useUpdateStatus(): {
  status: UpdateStatus | null
  /** Null when a restart is available; otherwise why it is not. */
  blocked: string | null
  check: () => void
  install: () => Promise<string | null>
} {
  const [status, setStatus] = useState<UpdateStatus | null>(null)

  useEffect(() => {
    void invoke('update.status', undefined)
      .then(setStatus)
      .catch(() => {
        /* an unreachable updater is not worth a broken screen */
      })
  }, [])

  useAtlasEvents((event) => {
    if (event.type === 'update.status') setStatus(event.status)
  })

  const check = useCallback(() => {
    void invoke('update.check', undefined)
      .then(setStatus)
      .catch(() => undefined)
  }, [])

  /** Resolves to null when the relaunch is under way, or to main's reason for refusing. */
  const install = useCallback(async () => {
    try {
      const result = await invoke('update.install', undefined)
      return result.installing ? null : result.reason
    } catch {
      return 'The update could not be started.'
    }
  }, [])

  return {
    status,
    // Recomputed from the status rather than stored: the live session count arrives with it, so the
    // sentence on screen always matches the numbers the refusal would be based on.
    blocked: status ? installBlockedReason(status.state, status.liveSessions) : 'Checking…',
    check,
    install,
  }
}
