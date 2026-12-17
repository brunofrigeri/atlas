import type { JSX, ReactNode } from 'react'

/**
 * The one-line usage strip (SPEC §10). Deliberately one line: the earlier multi-row version was
 * the thing that made the project screen feel like a dashboard instead of a workbench.
 */
export function UsageStrip({
  items,
  children,
}: {
  items: Array<{ k: string; v: ReactNode; note?: ReactNode }>
  /** Trailing controls, pushed to the right. */
  children?: ReactNode
}): JSX.Element {
  return (
    <div className="ustrip">
      {items.map((item) => (
        <div className="u" key={item.k}>
          <span className="k">{item.k}</span>
          <span className="vv">{item.v}</span>
          {item.note && <span className="muted">{item.note}</span>}
        </div>
      ))}
      {children && (
        <>
          <span className="spacer" />
          {children}
        </>
      )}
    </div>
  )
}
