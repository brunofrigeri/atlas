import { useState, type JSX } from 'react'
import { useNavigate } from 'react-router-dom'
import { AddProjectDialog } from '../components/AddProjectDialog'
import { errorMessage, useCommandQuery } from '../data'
import { ago, billedTokens, plural, tildePath, tokens, usd } from '../format'

/**
 * Projects (SPEC §3): a flat list, no status. A project is a folder; the statuses live on the work
 * inside it.
 */
export function Projects(): JSX.Element {
  const navigate = useNavigate()
  const [adding, setAdding] = useState(false)
  const { data: projects, error } = useCommandQuery('projects.list', undefined)

  return (
    <div className="page">
      <div className="page-head">
        <h1>Projects</h1>
        <span className="spacer" />
        <button className="btn" onClick={() => setAdding(true)}>
          + Add project
        </button>
      </div>
      <div className="page-sub">Each project is a folder on disk.</div>

      {error && <div className="errbox">{errorMessage(error)}</div>}

      {projects?.length === 0 && (
        <div className="empty">
          No projects yet. Add the folder of a git repository and atlas will read (or write) its
          <code> .atlas/config.json</code>.
        </div>
      )}

      {projects?.map((project) => (
        <button
          key={project.id}
          className="row r-project"
          onClick={() => navigate(`/p/${project.id}`)}
        >
          <div>
            <div className="nm">{project.name}</div>
            <div className="mono muted">{tildePath(project.root)}</div>
          </div>
          <div className="muted" title="Sub-projects in progress">
            {project.activeSubProjectCount > 0
              ? `${project.activeSubProjectCount} active`
              : project.lastActivityAt
                ? ago(project.lastActivityAt)
                : '—'}
          </div>
          <div className="num">
            {project.subProjectCount > 0 ? plural(project.subProjectCount, 'sub-project') : '—'}
          </div>
          <div className={project.usage.totalCostUsd > 0 ? 'usage' : 'usage muted'}>
            <span>{tokens(billedTokens(project.usage))}</span>
            {billedTokens(project.usage) > 0 && <span className="c">tok</span>}
          </div>
          <div className={project.usage.totalCostUsd > 0 ? 'usage' : 'usage muted'}>
            <span>{usd(project.usage.totalCostUsd)}</span>
          </div>
          <div className="go">›</div>
        </button>
      ))}

      {adding && (
        <AddProjectDialog
          onClose={() => setAdding(false)}
          onAdded={(projectId) => {
            setAdding(false)
            navigate(`/p/${projectId}`)
          }}
        />
      )}
    </div>
  )
}
