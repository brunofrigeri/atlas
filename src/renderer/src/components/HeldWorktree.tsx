import { useState, type JSX } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { Worktree } from '@shared/types'
import { invoke } from '../bridge'
import { errorMessage } from '../data'
import { Modal } from './Modal'

/**
 * A held removal, expanded under its row (SPEC §7.4): the reason, and the three ways out.
 *
 * Nothing here retries on its own. A hold means work would have been lost, and the only thing that
 * should happen next is whatever the person decides.
 */
export function HeldWorktree({ worktree }: { worktree: Worktree }): JSX.Element {
  const client = useQueryClient()
  const [commits, setCommits] = useState<string[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)

  const refresh = async () => {
    await client.invalidateQueries({ queryKey: ['projects.get'] })
    await client.invalidateQueries({ queryKey: ['subProjects.get'] })
  }

  async function run(action: () => Promise<unknown>): Promise<void> {
    setBusy(true)
    setError('')
    try {
      await action()
      await refresh()
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="held">
      <div className="why">Worktree removal held</div>
      <div>{worktree.heldReason}</div>
      <div className="muted mono" style={{ fontSize: 12, marginTop: 4 }}>
        {worktree.path}
      </div>

      {commits && (
        <pre>{commits.length > 0 ? commits.join('\n') : 'No unpushed commits — the hold is about uncommitted changes.'}</pre>
      )}
      {error && <div className="errbox" style={{ marginTop: 10, marginBottom: 0 }}>{error}</div>}

      <div className="acts">
        <button
          className="btn sm"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              setCommits(await invoke('worktrees.commits', { worktreeId: worktree.id }))
            })
          }
        >
          Show commits
        </button>
        <button
          className="btn sm"
          disabled={busy}
          onClick={() =>
            void run(() => invoke('worktrees.pushAndRemove', { worktreeId: worktree.id }))
          }
        >
          Push &amp; remove
        </button>
        <button className="btn sm" disabled={busy} onClick={() => void run(() => invoke('worktrees.remove', { worktreeId: worktree.id }))}>
          Try again
        </button>
        <span className="spacer" />
        <button className="btn sm danger" disabled={busy} onClick={() => setConfirming(true)}>
          Remove anyway
        </button>
      </div>

      {confirming && (
        <ForceRemoveDialog
          worktree={worktree}
          onClose={() => setConfirming(false)}
          onDone={() => {
            setConfirming(false)
            void refresh()
          }}
        />
      )}
    </div>
  )
}

/**
 * The only path that passes `--force`. It asks for the branch name typed out, and main checks the
 * phrase again — the renderer saying "the user confirmed" is not evidence.
 */
function ForceRemoveDialog({
  worktree,
  onClose,
  onDone,
}: {
  worktree: Worktree
  onClose: () => void
  onDone: () => void
}): JSX.Element {
  const [phrase, setPhrase] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function force(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      await invoke('worktrees.remove', {
        worktreeId: worktree.id,
        force: true,
        confirmPhrase: phrase,
      })
      onDone()
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="Remove anyway?"
      subtitle="This discards the uncommitted changes and unpushed commits in this worktree. There is no undo."
      onClose={onClose}
      width={520}
      footer={
        <>
          <span className="muted">The branch goes too, if it is unmerged.</span>
          <span className="spacer" />
          <button className="btn sm" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn sm danger"
            disabled={phrase !== worktree.branch || busy}
            onClick={() => void force()}
          >
            {busy ? 'Removing…' : 'Remove anyway'}
          </button>
        </>
      }
    >
      {error && <div className="errbox">{error}</div>}
      <label className="field">
        <span>
          Type <code>{worktree.branch}</code> to confirm
        </span>
        <input
          type="text"
          value={phrase}
          autoFocus
          onChange={(event) => setPhrase(event.target.value)}
        />
      </label>
    </Modal>
  )
}
