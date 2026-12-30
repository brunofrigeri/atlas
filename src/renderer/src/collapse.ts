import { useCallback, useState } from 'react'

/**
 * Which sections of a tree are folded, remembered across restarts.
 *
 * In `localStorage` rather than the database: it is a property of this window's view, not of the
 * work, and a round trip to main to find out whether a heading is open would make the tree pop open
 * after it had drawn.
 *
 * Only the headings someone has actually *touched* are stored, as the state they chose. A heading
 * nobody has clicked is not in the store at all and follows whatever default its screen passes, so
 * a default that changes later — a project that becomes the one you are in — still applies to
 * everything untouched.
 *
 * It used to store the touched keys as a *set of exceptions* to the default, which is a different
 * thing and was wrong in one specific way: opening another project's section and then clicking into
 * that project flipped its default from closed to open, and the stored "differs from the default"
 * marker then read as closed. The section you had just opened collapsed, and the one you came from
 * collapsed with it. A choice has to mean what it meant when it was made.
 *
 * `seed` is the other half of that fix. Storing only what was *touched* still leaves a heading open
 * for no reason other than its default, and a default that depends on where you are — the chat
 * sidebar opens the project you are in — takes that openness away again the moment you navigate.
 * A screen whose defaults move should seed, and then nothing folds unless somebody folds it.
 */
export function useCollapse(scope: string): {
  isOpen: (key: string, fallback: boolean) => boolean
  toggle: (key: string, fallback: boolean) => void
  set: (key: string, open: boolean) => void
  seed: (entries: [string, boolean][]) => void
} {
  const storageKey = `atlas.collapse.${scope}`
  const [chosen, setChosen] = useState<Map<string, boolean>>(() => read(storageKey))

  const isOpen = useCallback(
    (key: string, fallback: boolean) => chosen.get(key) ?? fallback,
    [chosen],
  )

  const toggle = useCallback(
    (key: string, fallback: boolean) => {
      setChosen((previous) => {
        const next = new Map(previous)
        // The first click on an untouched heading is a move away from whatever it is showing now,
        // which is the default it was given.
        next.set(key, !(previous.get(key) ?? fallback))
        write(storageKey, next)
        return next
      })
    },
    [storageKey],
  )

  /** Record a state outright, for a fold the screen performs rather than the pointer. */
  const set = useCallback(
    (key: string, open: boolean) => {
      setChosen((previous) => {
        if (previous.get(key) === open) return previous
        const next = new Map(previous)
        next.set(key, open)
        write(storageKey, next)
        return next
      })
    },
    [storageKey],
  )

  /**
   * Write down what the headings are showing *now*, for the ones nothing has been written about.
   *
   * This is what stops a section folding on its own. A default is allowed to depend on where you
   * are — the chat sidebar opens the project you are in — and that is fine until you leave: the
   * section you were looking at was never clicked, so nothing was stored about it, and the moment
   * its default flipped it closed behind you. Nobody folded it, which makes it the worst kind of
   * state change.
   *
   * Seeding settles the question while the answer is still visible on screen. Existing keys are
   * never touched, so a real choice always wins, and a heading that appears later is seeded with
   * whatever default it appears under.
   */
  const seed = useCallback(
    (entries: [string, boolean][]) => {
      setChosen((previous) => {
        const missing = entries.filter(([key]) => !previous.has(key))
        if (missing.length === 0) return previous
        const next = new Map(previous)
        for (const [key, open] of missing) next.set(key, open)
        write(storageKey, next)
        return next
      })
    },
    [storageKey],
  )

  return { isOpen, toggle, set, seed }
}

function read(key: string): Map<string, boolean> {
  try {
    const raw = window.localStorage.getItem(key)
    const parsed: unknown = raw ? JSON.parse(raw) : {}
    // An array is the old exceptions format. What those keys meant depended on the defaults in force
    // when each was written, which is not recoverable, so they are dropped: every heading starts at
    // its default once, and the next click stores a real answer.
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map()
    return new Map(
      Object.entries(parsed).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'),
    )
  } catch {
    // A corrupt or unavailable store means everything sits at its default, which is a usable tree.
    return new Map()
  }
}

function write(key: string, value: Map<string, boolean>): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(Object.fromEntries(value)))
  } catch {
    // Out of quota or a private window: the fold still works for this run, it just will not persist.
  }
}
