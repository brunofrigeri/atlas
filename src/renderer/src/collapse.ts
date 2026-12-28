import { useCallback, useState } from 'react'

/**
 * Which sections of a tree are folded, remembered across restarts.
 *
 * In `localStorage` rather than the database: it is a property of this window's view, not of the
 * work, and a round trip to main to find out whether a heading is open would make the tree pop open
 * after it had drawn.
 *
 * Only the *exceptions* are stored — the keys whose state differs from the section's default — so a
 * default that changes later (a project that becomes the one you are in) still applies to every
 * heading you never touched.
 */
export function useCollapse(scope: string): {
  isOpen: (key: string, fallback: boolean) => boolean
  toggle: (key: string, fallback: boolean) => void
} {
  const storageKey = `atlas.collapse.${scope}`
  const [flipped, setFlipped] = useState<Set<string>>(() => read(storageKey))

  const isOpen = useCallback(
    (key: string, fallback: boolean) => (flipped.has(key) ? !fallback : fallback),
    [flipped],
  )

  const toggle = useCallback(
    (key: string, fallback: boolean) => {
      setFlipped((previous) => {
        const next = new Set(previous)
        // Toggling back to the default drops the key rather than storing "same as default", so the
        // list stays the set of deliberate exceptions and not a log of every heading ever clicked.
        if (next.has(key)) next.delete(key)
        else next.add(key)
        void fallback
        write(storageKey, next)
        return next
      })
    },
    [storageKey],
  )

  return { isOpen, toggle }
}

function read(key: string): Set<string> {
  try {
    const raw = window.localStorage.getItem(key)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    // A corrupt or unavailable store means everything sits at its default, which is a usable tree.
    return new Set()
  }
}

function write(key: string, value: Set<string>): void {
  try {
    window.localStorage.setItem(key, JSON.stringify([...value]))
  } catch {
    // Out of quota or a private window: the fold still works for this run, it just will not persist.
  }
}
