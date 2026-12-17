import type { JSX, ReactNode } from 'react'

/**
 * A collapsible status group: twisty, glyph, name, count (SPEC §4).
 *
 * `<details>` rather than React state on purpose — the open/closed state then survives a re-render
 * caused by a live event, and the keyboard already works.
 */
export function StatusGroup({
  glyph,
  glyphClass,
  label,
  count,
  note,
  defaultOpen = false,
  dim = false,
  children,
}: {
  glyph: string
  glyphClass: string
  label: string
  count: number
  /** Extra words after the count: "· context kept and selectable". */
  note?: string
  defaultOpen?: boolean
  dim?: boolean
  children: ReactNode
}): JSX.Element {
  return (
    <details className="grp" open={defaultOpen}>
      <summary>
        <span className="tw">›</span>
        <span className={`si ${glyphClass}`}>{glyph}</span>
        <span className={dim ? 'gn muted' : 'gn'}>{label}</span>
        <span>
          {count}
          {note ? ` · ${note}` : ''}
        </span>
      </summary>
      <div className="inner">{children}</div>
    </details>
  )
}
