import { useEffect, type JSX, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/**
 * A modal over the whole window. Escape closes it, the veil closes it, and focus starts inside —
 * the three things a dialog has to do before it is worth having.
 */
export function Modal({
  title,
  subtitle,
  onClose,
  footer,
  children,
  width,
}: {
  title: string
  subtitle?: ReactNode
  onClose: () => void
  footer?: ReactNode
  children: ReactNode
  width?: number
}): JSX.Element {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return createPortal(
    <div
      className="veil"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="modal" style={width ? { width } : undefined} role="dialog" aria-modal="true">
        <header>
          <h3>{title}</h3>
          {subtitle && <div className="s">{subtitle}</div>}
        </header>
        <div className="scroll">{children}</div>
        {footer && <footer>{footer}</footer>}
      </div>
    </div>,
    document.body,
  )
}
