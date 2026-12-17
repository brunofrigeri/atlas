import { useMemo, useState, type JSX } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { ContextDocSummary } from '@shared/types'
import { invoke } from '../bridge'
import { Modal } from '../components/Modal'
import { errorMessage, useCommandQuery } from '../data'

/**
 * The picker (SPEC §8): extra documents this sub-project's sessions are given, on top of what their
 * scopes already entitle them to.
 *
 * Documents from another project are labelled with their project and are injected as **read-only
 * text** — that is said on the dialog, because "give this session the other app's notes" and "let
 * this session edit the other app" are a checkbox apart in someone's head and must not be in the
 * product.
 */
export function ContextPicker({
  subProjectId,
  projectId,
  onClose,
}: {
  subProjectId: string
  projectId: string
  onClose: () => void
}): JSX.Element {
  const client = useQueryClient()
  const current = useCommandQuery('context.extras', { subProjectId })
  const all = useCommandQuery('context.allDocs', undefined)
  const [picked, setPicked] = useState<Set<string> | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // Seeded from what is saved, once it arrives; `null` means "not seeded yet", which is different
  // from "nothing ticked" and is why this is not just an empty Set.
  const selection = useMemo(() => {
    if (picked) return picked
    return new Set((current.data ?? []).map((extra) => key(extra.sourceProjectId, extra.docId)))
  }, [picked, current.data])

  const docs = all.data ?? []
  const own = docs.filter((doc) => doc.projectId === projectId)
  const others = docs.filter((doc) => doc.projectId !== projectId)

  function toggle(doc: ContextDocSummary): void {
    const next = new Set(selection)
    const id = key(doc.projectId, doc.id)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setPicked(next)
  }

  async function save(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      await invoke('context.setExtras', {
        subProjectId,
        picks: [...selection].map((id) => {
          const [sourceProjectId = '', docId = ''] = id.split('::')
          return { sourceProjectId, docId }
        }),
      })
      // Saving writes rows in main but emits no event — the picker is the only thing that changes
      // them, so the one screen that shows them is invalidated here rather than broadcast to all.
      await client.invalidateQueries({ queryKey: ['context.extras'] })
      await client.invalidateQueries({ queryKey: ['context.forSession'] })
      onClose()
    } catch (caught) {
      setError(errorMessage(caught))
      setBusy(false)
    }
  }

  return (
    <Modal
      title="Extra context"
      subtitle="Given to every session in this sub-project, on top of its own scopes."
      onClose={onClose}
      width={620}
      footer={
        <>
          <span className="spacer" />
          <button className="btn sm" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary sm" disabled={busy} onClick={() => void save()}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      {error && <div className="errbox">{error}</div>}

      <div className="ctx-group-h">This project</div>
      {own.length === 0 ? (
        <div className="muted">No documents yet.</div>
      ) : (
        own.map((doc) => (
          <PickRow key={key(doc.projectId, doc.id)} doc={doc} selection={selection} onToggle={toggle} />
        ))
      )}

      <div className="ctx-group-h" style={{ marginTop: 14 }}>
        Other projects
      </div>
      <div className="muted" style={{ paddingBottom: 6 }}>
        Injected as read-only text. A session never gets write access to another project's checkout.
      </div>
      {others.length === 0 ? (
        <div className="muted">Nothing to borrow yet.</div>
      ) : (
        others.map((doc) => (
          <PickRow key={key(doc.projectId, doc.id)} doc={doc} selection={selection} onToggle={toggle} />
        ))
      )}
    </Modal>
  )
}

function PickRow({
  doc,
  selection,
  onToggle,
}: {
  doc: ContextDocSummary
  selection: Set<string>
  onToggle: (doc: ContextDocSummary) => void
}): JSX.Element {
  return (
    <label className="pick">
      <input
        type="checkbox"
        checked={selection.has(key(doc.projectId, doc.id))}
        onChange={() => onToggle(doc)}
      />
      <span className={`chip ${doc.scope}`}>{doc.scope}</span>
      <span className="nm">{doc.title || doc.id}</span>
      <span className="spacer" />
      <span className="muted mono">{doc.id}</span>
    </label>
  )
}

/** `<projectId>::<docId>` — a document id is only unique within its project. */
function key(projectId: string, docId: string): string {
  return `${projectId}::${docId}`
}
