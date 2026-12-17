import type { JSX } from 'react'
import { Link } from 'react-router-dom'

/**
 * Today — "where did you stop yesterday", grouped by project (SPEC §9).
 *
 * M0 ships the empty state only. With no projects added there is genuinely nothing to resume, so
 * this is the screen's real first-run appearance, not a placeholder for it; M4 fills in the groups.
 */
export function Today(): JSX.Element {
  return (
    <div className="page">
      <div className="page-head">
        <h1>Today</h1>
      </div>
      <div className="page-sub">Where you stopped, grouped by project.</div>

      <div className="stub">
        <div style={{ color: 'var(--ink)', fontWeight: 600, marginBottom: 6 }}>Nothing to resume</div>
        <div>
          Add a project — a folder with a git repository — and the sub-projects, sub-tickets and
          sessions you leave open will gather here.
        </div>
        <div style={{ marginTop: 14, display: 'flex', gap: 8 }}>
          <Link className="btn" to="/projects">
            Projects
          </Link>
          <Link className="btn" to="/health">
            Health
          </Link>
        </div>
      </div>
    </div>
  )
}
