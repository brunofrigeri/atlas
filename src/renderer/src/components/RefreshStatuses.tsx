import { useState, type JSX } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { invoke } from '../bridge'
import { errorMessage } from '../data'

/**
 * Re-derive every sub-ticket's status in a project, on demand.
 *
 * Statuses are facts about git and GitHub (SPEC §4), and atlas learns those on its own clock — a
 * base refresh, a PR poll. That is fine until the moment you have *just* merged something and want
 * the board to agree with you: then the only honest answer is to go and look, which is what this
 * does. It is deliberately a button and not a shorter poll; asking GitHub every few seconds to
 * answer a question nobody is asking is how a workbench becomes a dashboard.
 *
 * Failures are shown rather than swallowed: `gh` being absent or unauthenticated is the usual cause
 * and silently leaving the glyphs unchanged would read as "nothing moved".
 */
export function RefreshStatuses({
  projectId,
  label = 'Refresh',
}: {
  projectId: string
  /** Shorter in a 260px sidebar than in a page head. */
  label?: string
}): JSX.Element {
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function refresh(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      await invoke('tickets.refreshStatuses', { projectId })
      /*
       * Invalidated here as well as by the `ticket.changed` events the refresh emits. The events
       * only fire for tickets that actually moved, and pressing Refresh has to feel like it did
       * something even when the answer is "nothing has changed" — the refetch is that feedback.
       */
      await Promise.all([
        client.invalidateQueries({ queryKey: ['projects.get'] }),
        client.invalidateQueries({ queryKey: ['subProjects.get'] }),
        client.invalidateQueries({ queryKey: ['sessions.all'] }),
      ])
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <button
        className="btn sm"
        disabled={busy}
        title="Re-read the worktrees and pull requests, and move every sub-ticket to the status they imply"
        onClick={() => void refresh()}
      >
        {busy ? '…' : label}
      </button>
      {error && <div className="errbox">{error}</div>}
    </>
  )
}
