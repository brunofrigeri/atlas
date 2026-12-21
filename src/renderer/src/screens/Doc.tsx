import { useState, type JSX } from 'react'
import { Link, useParams } from 'react-router-dom'
import { invoke } from '../bridge'
import { Markdown } from '../components/Markdown'
import { errorMessage, useCommandQuery } from '../data'

/**
 * The document reader (SPEC §8): one context document, in full, with the engineer's own append box.
 *
 * Read-only would be the wrong default. These documents are loaded into every session that follows,
 * so a wrong paragraph is a wrong instruction repeated indefinitely — the person who notices has to
 * be able to correct it, here, and the file on disk is the other way (`Open folder`).
 */
export function Doc(): JSX.Element {
  const { projectId = '', docId = '' } = useParams()
  const id = decodeURIComponent(docId)
  const { data, error, isLoading } = useCommandQuery('context.get', { projectId, docId: id })

  if (error) {
    return (
      <div className="page">
        <div className="errbox">{errorMessage(error)}</div>
      </div>
    )
  }
  if (isLoading) {
    return (
      <div className="page">
        <div className="page-sub">Loading…</div>
      </div>
    )
  }
  if (!data) {
    return (
      <div className="page">
        <div className="page-head">
          <h1>Not found</h1>
        </div>
        <div className="empty">
          No document at <span className="mono">{id}</span>. It may have been deleted on disk —
          reindex the project to catch up.
        </div>
      </div>
    )
  }

  return (
    <div className="page">
      <div className="page-head">
        <span className={`chip ${data.scope}`}>{data.scope}</span>
        <h1>{data.title || id}</h1>
        <span className="spacer" />
        <Link className="btn sm" to={`/p/${projectId}`}>
          Project
        </Link>
      </div>
      <div className="page-sub mono">
        {id} · updated {data.updatedAt.slice(0, 16).replace('T', ' ')} by {data.updatedBy}
      </div>

      {data.appliesTo.length > 0 && (
        <div className="page-sub">
          Given only to: <b>{data.appliesTo.join(', ')}</b>
        </div>
      )}

      {/* Rendered, sanitised, with raw HTML off (SPEC §2). A context document is read far more
          often than it is written, and the headings and lists in it are the structure. */}
      <div className="doc-body">
        <Markdown>{data.body}</Markdown>
      </div>

      <AppendBox projectId={projectId} docId={id} scope={data.scope} />
    </div>
  )
}

function AppendBox({
  projectId,
  docId,
  scope,
}: {
  projectId: string
  docId: string
  scope: 'project' | 'subproject' | 'ticket' | 'topic'
}): JSX.Element {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // The key is the filename without its extension — `contexts/tickets/SCHED-1.md` → `SCHED-1` —
  // which is exactly what `docPath` builds a path from.
  const key = docId.split('/').pop()?.replace(/\.md$/, '') ?? 'project'

  async function append(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      await invoke('context.append', { projectId, scope, key, body: text.trim() })
      setText('')
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="sect">
      <div className="sect-h">
        <h2>Add to this document</h2>
        <span>appended, attributed to you — nothing already here is replaced</span>
      </div>
      {error && <div className="errbox">{error}</div>}
      <textarea
        className="doc-append"
        rows={4}
        value={text}
        placeholder="A decision and its reason."
        onChange={(event) => setText(event.target.value)}
      />
      <div className="doc-append-actions">
        <span className="spacer" />
        <button
          className="btn primary sm"
          disabled={!text.trim() || busy}
          onClick={() => void append()}
        >
          {busy ? 'Writing…' : 'Append'}
        </button>
      </div>
    </div>
  )
}
