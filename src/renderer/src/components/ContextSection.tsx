import { useState, type JSX } from 'react'
import { Link } from 'react-router-dom'
import type { ContextDocSummary, ContextScope } from '@shared/types'
import { invoke } from '../bridge'
import { useCommandQuery } from '../data'

/**
 * The project's context documents: what the sessions have written down (SPEC §8).
 *
 * Grouped by scope rather than listed flat, because the scope *is* the meaning — "true for the repo"
 * and "true while I build this ticket" are different kinds of claim, and a flat list of filenames
 * hides which is which.
 */

const SCOPE_ORDER: ContextScope[] = ['project', 'subproject', 'ticket', 'topic']

const SCOPE_LABEL: Record<ContextScope, string> = {
  project: 'Project',
  subproject: 'Sub-projects',
  ticket: 'Tickets',
  topic: 'Topics',
}

export function ContextSection({ projectId }: { projectId: string }): JSX.Element {
  const [query, setQuery] = useState('')
  const trimmed = query.trim()

  const all = useCommandQuery('context.list', { projectId })
  const found = useCommandQuery(
    'context.search',
    { projectId, query: trimmed },
    // Two characters is where `searchContextDocs` starts returning anything; below that the query
    // would round-trip only to come back empty.
    { enabled: trimmed.length > 1 },
  )

  const searching = trimmed.length > 1
  const docs = searching ? (found.data ?? []) : (all.data ?? [])

  return (
    <div className="sect">
      <div className="sect-h">
        <h2>Context</h2>
        <span>what the sessions wrote down, and what they are given</span>
        <span className="spacer" />
        <input
          className="ctx-search"
          type="search"
          value={query}
          placeholder="Search context…"
          onChange={(event) => setQuery(event.target.value)}
        />
        <button className="btn sm" onClick={() => void invoke('context.reindex', { projectId })}>
          Reindex
        </button>
      </div>

      {docs.length === 0 ? (
        <div className="empty">
          {searching
            ? `Nothing matches “${trimmed}”.`
            : 'Nothing written yet. Sessions write here when they decide something a sibling would need.'}
        </div>
      ) : searching ? (
        docs.map((doc) => <DocRow key={doc.id} doc={doc} />)
      ) : (
        SCOPE_ORDER.map((scope) => {
          const inScope = docs.filter((doc) => doc.scope === scope)
          if (inScope.length === 0) return null
          return (
            <div key={scope} className="ctx-group">
              <div className="ctx-group-h">{SCOPE_LABEL[scope]}</div>
              {inScope.map((doc) => (
                <DocRow key={doc.id} doc={doc} />
              ))}
            </div>
          )
        })
      )}
    </div>
  )
}

function DocRow({ doc }: { doc: ContextDocSummary }): JSX.Element {
  return (
    // The id is a path, so it has to be encoded to survive one route segment.
    <Link className="row r-doc" to={`/p/${doc.projectId}/doc/${encodeURIComponent(doc.id)}`}>
      <div>
        <div className="nm">{doc.title || doc.id}</div>
        <div className="mono muted">{doc.excerpt ?? doc.id}</div>
      </div>
      <div className="muted">{doc.updatedBy}</div>
      <div className="muted">{doc.updatedAt.slice(0, 10)}</div>
      <div className="go">›</div>
    </Link>
  )
}
