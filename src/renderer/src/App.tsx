import { useCallback, useEffect, useState, type JSX } from 'react'
import { createHashRouter, NavLink, Outlet, RouterProvider, useNavigate } from 'react-router-dom'
import type { AtlasEvent } from '@shared/ipc'
import { invoke, useAtlasEvents, useCommand } from './bridge'
import { Today } from './screens/Today'
import { Stub } from './screens/Stub'

const THEME_KEY = 'ui.theme'

/** Top-level destinations. Everything below them is reached through the hierarchy (SPEC §3). */
const NAV = [
  { to: '/', label: 'Today' },
  { to: '/projects', label: 'Projects' },
  { to: '/prs', label: 'Pull requests' },
  { to: '/skills', label: 'Agents & skills' },
]

function useTheme(): [string, () => void] {
  const [theme, setTheme] = useState('light')

  useEffect(() => {
    invoke('settings.get', { key: THEME_KEY })
      .then((stored) => stored && setTheme(stored))
      .catch(() => {
        /* first run, no row yet */
      })
  }, [])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  const toggle = useCallback(() => {
    setTheme((current) => {
      const next = current === 'dark' ? 'light' : 'dark'
      void invoke('settings.set', { key: THEME_KEY, value: next })
      return next
    })
  }, [])

  return [theme, toggle]
}

function Shell(): JSX.Element {
  const [theme, toggleTheme] = useTheme()
  const [lastEvent, setLastEvent] = useState<AtlasEvent | null>(null)
  const navigate = useNavigate()

  useAtlasEvents((event) => setLastEvent(event))

  // Back navigation (SPEC §3): the PR screen is reachable from anywhere and belongs nowhere in the
  // hierarchy, so a breadcrumb alone cannot get you home.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey && e.key === '[') {
        e.preventDefault()
        navigate(-1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [navigate])

  return (
    <div className="app">
      <div className="titlebar">
        <span className="wordmark">atlas</span>
      </div>

      <div className="topbar">
        <button className="navbtn" onClick={() => navigate(-1)} title="Back  ⌘[">
          ‹
        </button>
        <nav style={{ display: 'flex', gap: 2 }}>
          {NAV.map(({ to, label }) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              className={({ isActive }) => (isActive ? 'navbtn on' : 'navbtn')}
            >
              {label}
            </NavLink>
          ))}
        </nav>

        <span className="spacer" />

        <span className="muted" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className={lastEvent ? 'dot run' : 'dot idle'} />
          {lastEvent ? lastEvent.type : 'connecting…'}
        </span>
        <button className="btn sm" onClick={toggleTheme}>
          {theme === 'dark' ? 'Light' : 'Dark'}
        </button>
      </div>

      <div className="body">
        <Outlet />
      </div>
    </div>
  )
}

function Health(): JSX.Element {
  const { data, error } = useCommand('health', undefined)
  return (
    <div className="page">
      <div className="page-head">
        <h1>Health</h1>
      </div>
      <div className="page-sub">M0 — proves the IPC round-trip and the database are real.</div>
      {error && <div className="stub">Command failed: {error}</div>}
      {data && (
        <div className="kv">
          <div>app version</div>
          <div>{data.version}</div>
          <div>electron</div>
          <div className="mono">{data.electron}</div>
          <div>node</div>
          <div className="mono">{data.node}</div>
          <div>chrome</div>
          <div className="mono">{data.chrome}</div>
          <div>database</div>
          <div className="mono">{data.dbPath}</div>
          <div>schema version</div>
          <div className="mono">{data.schemaVersion}</div>
          <div>started</div>
          <div className="mono">{data.startedAt}</div>
        </div>
      )}
    </div>
  )
}

const router = createHashRouter([
  {
    path: '/',
    element: <Shell />,
    children: [
      { index: true, element: <Today /> },
      { path: 'projects', element: <Stub title="Projects" milestone="M1" /> },
      { path: 'p/:projectId', element: <Stub title="Project" milestone="M1" /> },
      { path: 'p/:projectId/s/:subId', element: <Stub title="Sub-project" milestone="M1" /> },
      {
        path: 'p/:projectId/s/:subId/t/:ticketId',
        element: <Stub title="Sub-ticket chat" milestone="M2" />,
      },
      { path: 'prs', element: <Stub title="Pull requests" milestone="M4.5" /> },
      { path: 'skills', element: <Stub title="Agents & skills" milestone="M5" /> },
      { path: 'doc/:docId', element: <Stub title="Document reader" milestone="M3" /> },
      { path: 'health', element: <Health /> },
    ],
  },
])

export function App(): JSX.Element {
  return <RouterProvider router={router} />
}
