import { useCallback, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { sessionRoute } from '@shared/session-route'
import { invoke } from './bridge'
import { errorMessage } from './data'

/**
 * Start a session on a project and nothing else — no sub-project, no ticket, no worktree.
 *
 * Shared, because this is the thing you reach for most and it was the hardest to reach: the only
 * ways in were the command palette and a `New` button inside the chat sidebar, which you can only
 * see once you are already in a chat. A screen that lists sessions should be able to start one.
 *
 * Creating costs nothing — the subprocess starts with the first message — so this needs no
 * confirmation, but it does navigate, because a session you cannot see is not obviously made.
 */
export function useStartSession(): {
  start: (projectId: string) => Promise<void>
  busy: boolean
  error: string
} {
  const navigate = useNavigate()
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const start = useCallback(
    async (projectId: string) => {
      setBusy(true)
      setError('')
      try {
        // No mode passed: main resolves the stored default, so this lands wherever every other way
        // of starting a session lands.
        const created = await invoke('sessions.create', { projectId, ticketId: null })
        await client.invalidateQueries({ queryKey: ['sessions.all'] })
        await client.invalidateQueries({ queryKey: ['sessions.list'] })
        navigate(sessionRoute({ ...created, subProjectId: null }))
      } catch (caught) {
        setError(errorMessage(caught))
      } finally {
        setBusy(false)
      }
    },
    [client, navigate],
  )

  return { start, busy, error }
}
