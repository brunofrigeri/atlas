import { useEffect, type JSX } from 'react'
import { Link } from 'react-router-dom'
import { invoke } from '../bridge'
import { ReviewQueue } from '../components/ReviewQueue'
import { useCommandQuery } from '../data'

/**
 * `/prs` (SPEC §3, §9): every project's pull requests, grouped by state, collapsible.
 *
 * No throughput table and no approval-rate metric. GitHub's PR fields carry no "approved at"
 * timestamp, so every rate anyone could compute here would be measuring something other than what
 * its label claimed — and a wrong number in a dashboard outlives the person who added it.
 */
export function Prs(): JSX.Element {
  const { data: projects } = useCommandQuery('projects.list', undefined)

  // One poll per project on open, so the screen someone navigated to is the screen that refreshes.
  // The two-minute timer in main keeps it current afterwards.
  //
  // Keyed on the ids, not on `projects`: that array is a fresh identity on every refetch, and
  // `project.changed` / `ticket.changed` both invalidate `projects.list` — so depending on the array
  // itself turned "once on open" into a GitHub round trip per project every time anything about any
  // project changed.
  const projectIds = (projects ?? []).map((project) => project.id).join(',')
  useEffect(() => {
    for (const id of projectIds ? projectIds.split(',') : []) {
      void invoke('prs.refresh', { projectId: id }).catch(() => {
        /* the queue shows its own error */
      })
    }
  }, [projectIds])

  if (!projects) return <div className="page"><div className="page-sub">Loading…</div></div>

  return (
    <div className="page">
      <div className="page-head">
        <h1>Pull requests</h1>
      </div>
      <div className="page-sub">
        Grouped by what each one is waiting for. Reviews run in an ephemeral worktree in plan mode
        and write to a file; nothing is posted to GitHub.
      </div>

      {projects.length === 0 ? (
        <div className="empty">
          No projects yet. <Link to="/projects">Add one</Link> and its pull requests appear here.
        </div>
      ) : (
        projects.map((project) => (
          <ReviewQueue
            key={project.id}
            projectId={project.id}
            includeOther
            title={project.name}
          />
        ))
      )}
    </div>
  )
}
