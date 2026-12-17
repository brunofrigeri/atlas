import { useState, type JSX } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { invoke } from '../bridge'
import { errorMessage } from '../data'
import { Modal } from './Modal'

/**
 * Add a project: pick a folder, confirm it is the repo you meant.
 *
 * The copy manifest is not asked for here. It is read from the repo's own `.atlas/config.json`,
 * with sensible defaults, and edited on the project's Settings — asking for it before the project
 * exists would mean asking about files the user has not seen listed yet.
 */
export function AddProjectDialog({
  onClose,
  onAdded,
}: {
  onClose: () => void
  onAdded: (projectId: string) => void
}): JSX.Element {
  const client = useQueryClient()
  const [path, setPath] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function pick(): Promise<void> {
    const picked = await invoke('projects.pickFolder', undefined)
    if (picked) {
      setPath(picked)
      setError('')
    }
  }

  async function add(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      const project = await invoke('projects.add', { root: path })
      await client.invalidateQueries({ queryKey: ['projects.list'] })
      onAdded(project.id)
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="Add project"
      subtitle="A project is a folder on disk with a git repository in it."
      onClose={onClose}
      width={580}
      footer={
        <>
          <span className="muted">
            Reads <code>.atlas/config.json</code>, or writes it with defaults.
          </span>
          <span className="spacer" />
          <button className="btn sm" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary sm" disabled={!path || busy} onClick={() => void add()}>
            {busy ? 'Adding…' : 'Add project'}
          </button>
        </>
      }
    >
      {error && <div className="errbox">{error}</div>}

      <label className="field">
        <span>Folder</span>
        <input
          type="text"
          value={path}
          placeholder="~/Desktop/Projects/atlas"
          autoFocus
          onChange={(event) => setPath(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && path && !busy) void add()
          }}
        />
        <div className="hint">
          Paste a path, or <button className="btn sm" onClick={() => void pick()}>Choose…</button>
        </div>
      </label>
    </Modal>
  )
}
