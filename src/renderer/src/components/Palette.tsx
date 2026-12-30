import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { useNavigate } from 'react-router-dom'
import { invoke } from '../bridge'
import { errorMessage, useCommandQuery } from '../data'
import { filterItems, type PaletteItem } from '@shared/palette-filter'

/**
 * The command palette, `⌘K` (SPEC §3 visual language).
 *
 * It does four things: jump to a project, sub-project or sub-ticket, go to a top-level screen, act
 * on something that is waiting, and run the handful of commands worth a keystroke. Everything in it
 * is reachable by clicking too — a palette that is the *only* way to do something is a feature
 * nobody discovers.
 */

export function Palette({ onClose }: { onClose: () => void }): JSX.Element {
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const [error, setError] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  const projects = useCommandQuery('projects.list', undefined)
  const today = useCommandQuery('today.overview', undefined)

  const items = useMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = []
    const go = (to: string) => () => {
      navigate(to)
      onClose()
    }

    for (const screen of [
      { label: 'Today', to: '/' },
      { label: 'Projects', to: '/projects' },
      { label: 'Pull requests', to: '/prs' },
      { label: 'Agents & skills', to: '/skills' },
      { label: 'Health', to: '/health' },
    ]) {
      out.push({
        id: `screen:${screen.to}`,
        label: screen.label,
        detail: screen.to,
        group: 'Go to',
        run: go(screen.to),
      })
    }

    for (const project of projects.data ?? []) {
      out.push({
        id: `project:${project.id}`,
        label: project.name,
        detail: project.root,
        group: 'Projects',
        run: go(`/p/${project.id}`),
      })
      // Starting a session is the one thing you want from anywhere, so it is a palette command and
      // not only a button two screens deep. Creating one spends nothing until a prompt is sent,
      // which is why this can start it rather than merely navigate to where you could.
      out.push({
        id: `new-session:${project.id}`,
        label: `New session, no ticket — ${project.name}`,
        detail: 'the main checkout, plan mode',
        group: 'Commands',
        run: async () => {
          try {
            const created = await invoke('sessions.create', {
              projectId: project.id,
              ticketId: null,
            })
            navigate(`/p/${project.id}/sessions?session=${created.id}`)
            onClose()
          } catch (caught) {
            setError(errorMessage(caught))
          }
        },
      })
    }

    // Anything waiting on you, with the row that resolves it — the palette is the fastest way to
    // the thing that is blocked, which is most of why it exists. Taken from Today's blocks rather
    // than from `sessions.pending`: an approval knows its session but not its project, and a
    // palette row that navigates to the wrong screen is worse than no row.
    for (const block of today.data?.blocks ?? []) {
      for (const [index, item] of block.waiting.entries()) {
        out.push({
          id: `waiting:${block.projectId}:${index}`,
          label: item.label,
          detail: `${block.projectName} · ${item.detail}`,
          group: 'Waiting on you',
          run: go(item.to),
        })
      }
      for (const point of block.resume) {
        out.push({
          id: `resume:${point.sessionId}`,
          label: `Resume ${point.ticketKey ? `${point.ticketKey} — ` : ''}${point.title}`,
          detail: `${block.projectName} · ${point.stop.replace('_', ' ')}${
            point.ticketKey ? '' : ' · no ticket'
          }`,
          group: 'Resume',
          run: go(point.to),
        })
      }
    }

    for (const project of projects.data ?? []) {
      out.push({
        id: `refresh:${project.id}`,
        label: `Refresh pull requests — ${project.name}`,
        detail: 'asks gh now',
        group: 'Commands',
        run: async () => {
          try {
            await invoke('prs.refresh', { projectId: project.id })
            onClose()
          } catch (caught) {
            setError(errorMessage(caught))
          }
        },
      })
      out.push({
        id: `reindex:${project.id}`,
        label: `Reindex context — ${project.name}`,
        detail: 'rebuilds the search index from disk',
        group: 'Commands',
        run: async () => {
          try {
            await invoke('context.reindex', { projectId: project.id })
            onClose()
          } catch (caught) {
            setError(errorMessage(caught))
          }
        },
      })
    }

    return out
  }, [projects.data, today.data, navigate, onClose])

  // Capped: past forty rows it is a list to scroll, and the whole point is the first one.
  const matches = useMemo(() => filterItems(items, query).slice(0, 40), [items, query])

  useEffect(() => {
    inputRef.current?.focus()
  }, [])
  useEffect(() => {
    setCursor(0)
  }, [query])

  function onKeyDown(event: React.KeyboardEvent): void {
    if (event.key === 'ArrowDown' || (event.key === 'n' && event.ctrlKey)) {
      event.preventDefault()
      setCursor((at) => Math.min(at + 1, matches.length - 1))
    } else if (event.key === 'ArrowUp' || (event.key === 'p' && event.ctrlKey)) {
      event.preventDefault()
      setCursor((at) => Math.max(at - 1, 0))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      void matches[cursor]?.run()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      onClose()
    }
  }

  let lastGroup = ''

  return (
    <div
      className="veil palette-veil"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="palette" role="dialog" aria-modal="true">
        <input
          ref={inputRef}
          className="palette-input"
          value={query}
          placeholder="Jump to a project, resume a session, run a command…"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
        />
        {error && <div className="errbox">{error}</div>}
        <div className="palette-list">
          {matches.length === 0 ? (
            <div className="empty">Nothing matches.</div>
          ) : (
            matches.map((item, index) => {
              const header = item.group !== lastGroup ? item.group : null
              lastGroup = item.group
              return (
                <div key={item.id}>
                  {header && <div className="block-h">{header}</div>}
                  <button
                    className={index === cursor ? 'palette-row on' : 'palette-row'}
                    // Pointer, not click: a click fires after the input has lost focus, and the
                    // blur was closing the palette before the row could run.
                    onMouseDown={(event) => {
                      event.preventDefault()
                      void item.run()
                    }}
                    // Real pointer movement, not mere hover — the same rule the composer's
                    // completion menu follows. The palette opens under wherever the pointer was
                    // resting, which fires a zero-movement mousemove, and arrowing down then slides
                    // rows under a still pointer that would steal the highlight back.
                    onMouseMove={(event) => {
                      if (event.movementX !== 0 || event.movementY !== 0) setCursor(index)
                    }}
                  >
                    <span className="nm">{item.label}</span>
                    <span className="mono muted">{item.detail}</span>
                  </button>
                </div>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
