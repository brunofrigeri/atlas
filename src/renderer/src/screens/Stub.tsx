import { Fragment, type JSX } from 'react'
import { useParams } from 'react-router-dom'

/**
 * Placeholder for a screen a later milestone builds. It prints the route params so navigation
 * can be verified in M0 before any of these screens exist.
 */
export function Stub({ title, milestone }: { title: string; milestone: string }): JSX.Element {
  const params = useParams()
  const entries = Object.entries(params)

  return (
    <div className="page">
      <div className="page-head">
        <h1>{title}</h1>
        <span className="kbd">{milestone}</span>
      </div>
      <div className="page-sub">Not built yet — the shell routes here so the hierarchy is walkable.</div>
      {entries.length > 0 && (
        <div className="kv">
          {entries.map(([key, value]) => (
            <Fragment key={key}>
              <div>{key}</div>
              <div className="mono">{value}</div>
            </Fragment>
          ))}
        </div>
      )}
    </div>
  )
}
