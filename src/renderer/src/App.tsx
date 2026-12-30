import { useCallback, useEffect, useState, type JSX } from 'react'
import { createHashRouter, NavLink, Outlet, RouterProvider, useNavigate } from 'react-router-dom'
import { sessionRoute } from '@shared/session-route'
import { invoke, useAtlasEvents } from './bridge'
import { QueryClientProvider } from '@tanstack/react-query'
import { queryClient, useLiveInvalidation } from './data'
import { useSessionEvents } from './session-stream'
import { useUpdateStatus } from './update'
import { KeyboardMap } from './components/KeyboardMap'
import { Palette } from './components/Palette'
import { Chat } from './screens/Chat'
import { Doc } from './screens/Doc'
import { Diagnostics } from './screens/Diagnostics'
import { Prs } from './screens/Prs'
import { Skills } from './screens/Skills'
import { Project } from './screens/Project'
import { Sessions } from './screens/Sessions'
import { Projects } from './screens/Projects'
import { SubProject } from './screens/SubProject'
import { Today } from './screens/Today'

const THEME_KEY = 'ui.theme'

/** Top-level destinations. Everything below them is reached through the hierarchy (SPEC §3). */
const NAV = [
  { to: '/', label: 'Today' },
  { to: '/projects', label: 'Projects' },
  { to: '/sessions', label: 'Chat' },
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
  // The only thing the chrome says about the event path is whether it has spoken at all. The
  // session and pending indicators that live here belong to M2, and a running log of event names
  // is a developer's view, not the product's.
  const [ready, setReady] = useState(false)
  const [palette, setPalette] = useState(false)
  const [keys, setKeys] = useState(false)
  const navigate = useNavigate()

  // The smoke run drives the app through the router rather than through `location.hash`: a hash
  // that differs only in its query string does not reliably fire `hashchange`, so the screen would
  // not change under the screenshot. Harmless in a normal run; nothing in the UI calls it.
  useEffect(() => {
    ;(window as unknown as { __atlasNavigate?: (to: string) => void }).__atlasNavigate = (to) =>
      navigate(to)
  }, [navigate])

  /*
   * A clicked notification opens the session it was about.
   *
   * In the shell rather than on a screen: the notification is very often clicked while atlas is on
   * some other screen entirely, or in the background, which is the whole point of it. Main sends the
   * session id and nothing else, so the route is computed here, from the same `sessionRoute` the
   * sidebar uses.
   */
  useAtlasEvents((event) => {
    setReady(true)
    if (event.type !== 'notify.activate') return
    void invoke('sessions.all', undefined)
      .then((sessions) => {
        const place = sessions.find((session) => session.id === event.sessionId)
        if (place) navigate(sessionRoute(place))
      })
      .catch(() => {
        /* the window is focused either way; a failed lookup just leaves you where you were */
      })
  })
  useLiveInvalidation()
  // Mounted once, in the shell: a transcript must keep arriving while you are on another screen,
  // or coming back to a running session would show a hole where the turn was.
  useSessionEvents()

  /*
   * The global keys (SPEC §3 visual language). Three of them, and each one is also a control you
   * can click: `⌘[` back, `⌘K` palette, `⌘/` the map.
   *
   * Registered on the window rather than on a focused element, because all three have to work from
   * inside a textarea — which is where you are when you want them.
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey) return
      if (e.key === '[') {
        e.preventDefault()
        navigate(-1)
      } else if (e.key === 'k') {
        e.preventDefault()
        // Toggle: ⌘K with the palette open closes it, which is what every other palette does.
        setPalette((open) => !open)
      } else if (e.key === '/') {
        e.preventDefault()
        setKeys((open) => !open)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [navigate])

  /*
   * Swallow every file dropped anywhere that is not asking for one.
   *
   * A browser's default for a dropped file is to navigate to it, and in a desktop app that means an
   * aim one inch wide of the composer replaces the entire window with a PNG — with no back button,
   * because the app is gone. The composer calls `preventDefault` on its own drops; this is the
   * floor under everywhere else, and it does nothing but refuse.
   */
  useEffect(() => {
    const stop = (event: DragEvent): void => {
      if (event.dataTransfer && [...event.dataTransfer.types].includes('Files')) {
        event.preventDefault()
      }
    }
    window.addEventListener('dragover', stop)
    window.addEventListener('drop', stop)
    return () => {
      window.removeEventListener('dragover', stop)
      window.removeEventListener('drop', stop)
    }
  }, [])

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

        {!ready && (
          <span className="muted" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span className="dot idle" />
            connecting…
          </span>
        )}
        {/* Only once a build is actually on disk and waiting. Nothing is said while it downloads. */}
        <UpdateReady />
        <button className="btn sm" onClick={() => setPalette(true)} title="Command palette  ⌘K">
          ⌘K
        </button>
        <button className="btn sm" onClick={() => setKeys(true)} title="Keyboard  ⌘/">
          ?
        </button>
        <button className="btn sm" onClick={toggleTheme}>
          {theme === 'dark' ? 'Light' : 'Dark'}
        </button>
      </div>

      <div className="body">
        <Outlet />
      </div>

      {palette && <Palette onClose={() => setPalette(false)} />}
      {keys && <KeyboardMap onClose={() => setKeys(false)} />}
    </div>
  )
}

/**
 * The one piece of update UI anybody sees without going looking: a chip in the top bar, once a new
 * version is downloaded and waiting.
 *
 * Silent until then. A progress bar for a download nobody asked for is noise, and the whole promise
 * of this feature is that it happens without attention.
 *
 * Clicking goes to Diagnostics rather than restarting on the spot — the restart has a condition
 * (no live session), and a chip is not the place to explain a refusal.
 */
function UpdateReady(): JSX.Element | null {
  const { status } = useUpdateStatus()
  const navigate = useNavigate()
  if (status?.state !== 'ready') return null
  return (
    <button
      className="btn sm"
      onClick={() => navigate('/health')}
      title={`Version ${status.availableVersion} is downloaded and waiting`}
    >
      Update ready
    </button>
  )
}

const router = createHashRouter([
  {
    path: '/',
    element: <Shell />,
    children: [
      { index: true, element: <Today /> },
      { path: 'projects', element: <Projects /> },
      { path: 'p/:projectId', element: <Project /> },
      { path: 'p/:projectId/s/:subId', element: <SubProject /> },
      { path: 'p/:projectId/s/:subId/t/:ticketId', element: <Chat /> },
      // A one-off ticket has no sub-project, and a project session has no ticket at all. Same
      // screen, fewer path segments — the chat does not care how you reached it.
      { path: 'p/:projectId/t/:ticketId', element: <Chat /> },
      { path: 'p/:projectId/sessions', element: <Chat /> },
      { path: 'sessions', element: <Sessions /> },
      { path: 'prs', element: <Prs /> },
      { path: 'skills', element: <Skills /> },
      { path: 'p/:projectId/doc/:docId', element: <Doc /> },
      { path: 'health', element: <Diagnostics /> },
    ],
  },
])

export function App(): JSX.Element {
  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
}
