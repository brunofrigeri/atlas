import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { sessionRoute } from '@shared/session-route'
import { readPermissionMode, SETTING_KEYS } from '@shared/settings'
import type { AuthKind, PermissionMode, SessionPlace, SessionSummary } from '@shared/types'
import { invoke } from '../bridge'
import { ApprovalCard } from '../components/ApprovalCard'
import { Composer } from '../components/Composer'
import { SessionTitle } from '../components/SessionTitle'
import { Transcript } from '../components/Transcript'
import { errorMessage, useCommandQuery } from '../data'
import { ago, billedTokens, TICKET_STATUS, tokens, usageSummary, usd } from '../format'
import { RefreshStatuses } from '../components/RefreshStatuses'
import { groupSessions, type ProjectGroup } from '@shared/session-groups'
import { useSessionStream, useStreamStore } from '../session-stream'
import { useCollapse } from '../collapse'
import { RunPicker } from '../components/RunPicker'

/**
 * How close to the bottom still counts as following the tail. A few lines' worth: a reader who has
 * nudged the wheel one notch is still reading the end, and a sub-pixel scroll height from a zoomed
 * display should not count as having scrolled away.
 */
const STICK_WITHIN_PX = 80

/**
 * The credential chip's text. Short enough for a header that already carries a title, a path and
 * the run picker — the full sentence from `describeAuth` is the chip's tooltip.
 *
 * `Personal` rather than `Inherited`: the question someone is actually asking when they glance at
 * this is whose account is being spent, not which branch of a precedence table was taken.
 */
const AUTH_SHORT: Record<AuthKind, string> = {
  bedrock: 'Bedrock',
  vertex: 'Vertex',
  foundry: 'Foundry',
  'auth-token': 'Auth token',
  'api-key': 'API key',
  'oauth-token': 'OAuth token',
  profile: 'Profile',
  inherited: 'Personal',
}

/**
 * One sub-ticket (or one project) and its sessions: the sidebar of sessions, the conversation, the
 * composer, and whatever is waiting on an answer.
 *
 * The transcript is seeded once from `sessions.get` and then grows from events. Re-querying it on
 * every delta would refetch the whole conversation several times a second.
 */
export function Chat(): JSX.Element {
  const { projectId = '', ticketId } = useParams()
  const [params, setParams] = useSearchParams()
  const navigate = useNavigate()
  const selected = params.get('session') ?? ''

  /*
   * Every session, not just this ticket's.
   *
   * The sidebar used to query `sessions.list` for the open session's own project and ticket, which
   * — once sessions were attached to their tickets — listed exactly one row and left no way to
   * reach any other session without going back out to the Chat screen. A ticket holds several
   * sessions and a project holds several tickets, so the sidebar is that whole tree.
   */
  const all = useCommandQuery('sessions.all', undefined)
  const groups = useMemo(() => groupSessions(all.data ?? []), [all.data])

  /**
   * Opening a session means going to *its* route, not just swapping the query string: another
   * ticket's session lives under another path, and leaving the path behind would leave the screen
   * claiming to be somewhere it is not — and `New` would then create its session there.
   */
  const open = useCallback(
    (session: SessionPlace) => {
      if (session.projectId === projectId && (session.ticketId ?? null) === (ticketId ?? null)) {
        // Set the one param, keeping the rest: assigning a whole object replaces the query string,
        // which is harmless only for as long as `session` is the only thing in it.
        setParams((previous) => {
          const next = new URLSearchParams(previous)
          next.set('session', session.id)
          return next
        })
        return
      }
      navigate(sessionRoute(session))
    },
    [navigate, projectId, setParams, ticketId],
  )

  // Pick the most recent session of the ticket this screen is on when it opens with none chosen.
  // Starting one instead would spend money for walking past a screen.
  useEffect(() => {
    if (selected) return
    const first = (all.data ?? []).find(
      (session) =>
        session.projectId === projectId && (session.ticketId ?? null) === (ticketId ?? null),
    )
    // `replace` because landing on a screen is not a navigation someone should have to press back
    // through. The functional form for the same reason as `open`: keep whatever else is in the query.
    if (first) {
      setParams(
        (previous) => {
          const next = new URLSearchParams(previous)
          next.set('session', first.id)
          return next
        },
        { replace: true },
      )
    }
  }, [all.data, projectId, selected, setParams, ticketId])

  // ⌘1…⌘9 lives in `SessionList`: the keys count the rows the sidebar actually draws, and which
  // rows those are is the fold state, which that component owns.

  return (
    <div className="chat">
      <aside className="sessions">
        <SessionList
          projectId={projectId}
          ticketId={ticketId ?? null}
          groups={groups}
          selected={selected}
          onOpen={open}
        />
      </aside>
      {selected ? (
        <Conversation sessionId={selected} />
      ) : (
        <div className="page">
          <div className="empty">
            No session yet. Start one — it costs nothing until you send something.
          </div>
        </div>
      )}
    </div>
  )
}

function SessionList({
  projectId,
  ticketId,
  groups,
  selected,
  onOpen,
}: {
  projectId: string
  ticketId: string | null
  groups: ProjectGroup[]
  selected: string
  onOpen: (session: SessionPlace) => void
}): JSX.Element {
  const client = useQueryClient()
  const [, setParams] = useSearchParams()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const roles = useCommandQuery('sessions.roles', { projectId })
  const { isOpen, toggle, set, seed } = useCollapse('chat-tree')

  /*
   * The tree, in the order it is drawn: the project you are in first, whatever its last activity
   * says. Sorted once and used for both the render below and the ⌘-number shortcuts, so the keys
   * cannot disagree with the screen.
   */
  const tree = useMemo(
    () =>
      [...groups].sort(
        (a, b) => Number(b.projectId === projectId) - Number(a.projectId === projectId),
      ),
    [groups, projectId],
  )

  /*
   * Settle every project heading's fold while what it is showing is still on screen.
   *
   * The default below is "open if it is the project you are in", which is right on arrival and
   * wrong a moment later: navigate into another project and the section you came from — never
   * clicked, so nothing stored about it — folded itself behind you. Writing the state down the
   * first time a heading is drawn means a default can depend on where you are without that
   * dependency outliving the visit.
   */
  useEffect(() => {
    seed(tree.map((project) => [project.projectId, project.projectId === projectId]))
  }, [tree, projectId, seed])

  /*
   * Arriving in a different project opens its section.
   *
   * Only on an actual move, not on mount: a section you folded while working in that project is a
   * choice, and re-opening it every time the screen mounts would overrule it. But following a
   * session into a folded project has to show you where you landed — a selected row inside a
   * collapsed heading is a screen that cannot say where you are.
   */
  const cameFrom = useRef<string | null>(null)
  useEffect(() => {
    if (cameFrom.current !== null && cameFrom.current !== projectId) set(projectId, true)
    cameFrom.current = projectId
  }, [projectId, set])

  /*
   * Exactly the session rows on screen, top to bottom — a folded project or ticket contributes
   * none.
   *
   * This used to be `flatten(groups)` filtered to the project, which is the full list in storage
   * order: with anything folded, or with another project's sessions above, the Nth key opened
   * something other than the Nth visible row.
   */
  const visible = useMemo(() => {
    const rows: SessionPlace[] = []
    for (const project of tree) {
      if (!isOpen(project.projectId, project.projectId === projectId)) continue
      for (const ticket of project.tickets) {
        if (!isOpen(`${project.projectId}/${ticket.ticketId || 'none'}`, true)) continue
        rows.push(...ticket.sessions)
      }
    }
    return rows
  }, [tree, isOpen, projectId])

  // ⌘1…⌘9 open the first nine of them.
  useEffect(() => {
    // `KeyboardEvent` here is React's — the DOM one has to be named explicitly.
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!event.metaKey || event.key < '1' || event.key > '9') return
      const target = visible[Number(event.key) - 1]
      if (!target) return
      event.preventDefault()
      onOpen(target)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [visible, onOpen])

  const [role, setRole] = useState('')
  /*
   * The mode every *new* session starts in, stored rather than per-session: someone who works in
   * bypass should pick it once. Empty until the setting has been read, so the picker never flashes
   * a default that is not the stored one and then writes it back.
   */
  const [mode, setMode] = useState<PermissionMode | ''>('')
  /** How many existing sessions the last change reached, so the picker can say what it did. */
  const [applied, setApplied] = useState<number | null>(null)
  useEffect(() => {
    invoke('settings.get', { key: SETTING_KEYS.defaultMode })
      .then((stored) => setMode(readPermissionMode(stored) ?? ''))
      .catch(() => setMode(''))
  }, [])

  /**
   * Tick a ticket off from the sidebar.
   *
   * `tickets.markDone` is the same call the boards make, worktree removal and all (SPEC §7.4) — the
   * sidebar is a second doorway to it, not a second meaning of done.
   */
  async function markDone(id: string): Promise<void> {
    setError('')
    try {
      await invoke('tickets.markDone', { id })
      await client.invalidateQueries({ queryKey: ['sessions.all'] })
    } catch (caught) {
      setError(errorMessage(caught))
    }
  }

  async function start(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      const created = await invoke('sessions.create', {
        projectId,
        ticketId,
        ...(role ? { role } : {}),
        // Not passed when unset: main owns the fallback, so every other path that creates a session
        // lands on the same default as this one.
        ...(mode ? { permissionMode: mode } : {}),
      })
      await client.invalidateQueries({ queryKey: ['sessions.list'] })
      await client.invalidateQueries({ queryKey: ['sessions.all'] })
      // Created here, so it belongs to this screen's project and ticket — no navigation needed.
      setParams({ session: created.id })
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="sessions-head">
        <h2>Sessions</h2>
        {ticketId === null && <span className="tag">No ticket</span>}
        <RefreshStatuses projectId={projectId} />
        <button className="btn sm" disabled={busy} onClick={() => void start()}>
          New
        </button>
      </div>

      {/*
        * Defaults for the *next* session, folded away. They were two dropdowns sitting above the
        * list of sessions, permanently, for a choice that is made once and then left alone — which
        * is most of what made this sidebar noisy.
        */}
      <details className="newopts">
        <summary>
          New session defaults
          {applied !== null && <span className="muted"> · {applied} updated</span>}
        </summary>

        <label className="field role">
          <span>Mode</span>
          <select
            value={mode}
            onChange={(e) => {
              const next = readPermissionMode(e.target.value)
              setMode(next ?? '')
              setApplied(null)
              /*
               * Stored *and* applied to every session that is already open. Storing it for new
               * sessions only is not what picking a default means: every session you had kept the
               * mode it was created in, so the setting changed nothing you could see.
               */
              void invoke('sessions.setDefaultMode', { mode: next ?? '' })
                .then(setApplied)
                .catch(() => setApplied(null))
            }}
          >
            <option value="">atlas default</option>
            <option value="default">ask</option>
            <option value="acceptEdits">accept edits</option>
            <option value="plan">plan</option>
            <option value="bypassPermissions">bypass</option>
          </select>
        </label>

        <label className="field role">
          <span>Role</span>
          <select value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="">Claude Code (default)</option>
            {(roles.data ?? []).map((choice) => (
              <option key={choice.name} value={choice.name}>
                {choice.name}
                {choice.source === 'project' ? ' · project' : ''}
              </option>
            ))}
          </select>
        </label>
      </details>

      {error && <div className="errbox">{error}</div>}

      {/*
        * The whole tree: every project, every ticket under it, every session on that ticket. The
        * project you are in comes first whatever its last activity says — you are looking at it.
        */}
      <div className="session-rows">
        {tree
          .map((project) => {
            // The project you are in starts open; the others start folded. A tree that opens with
            // every project expanded is a scroll, not an overview.
            const here = project.projectId === projectId
            const projectOpen = isOpen(project.projectId, here)
            return (
              <section key={project.projectId} className="tree-project">
                <button
                  className="tree-head"
                  onClick={() => toggle(project.projectId, here)}
                  aria-expanded={projectOpen}
                >
                  <span className="twist">{projectOpen ? '▾' : '▸'}</span>
                  <span className="nm">{project.projectName}</span>
                  <span className="muted">{project.flat.length}</span>
                </button>
                {projectOpen &&
                  project.tickets.map((ticket) => {
                    const key = `${project.projectId}/${ticket.ticketId || 'none'}`
                    const ticketOpen = isOpen(key, true)
                    return (
                      <div key={key} className="tree-ticket">
                        <button
                          className="tree-sub"
                          onClick={() => toggle(key, true)}
                          aria-expanded={ticketOpen}
                        >
                          <span className="twist">{ticketOpen ? '▾' : '▸'}</span>
                          {/* Where the work has got to, in the same glyph the boards use. Without
                              it the sidebar was the one place you work from all day that could not
                              tell you whether the thing you are working on is still open. */}
                          {ticket.status && (
                            <span
                              className={`si ${TICKET_STATUS[ticket.status].className}`}
                              title={TICKET_STATUS[ticket.status].label}
                            >
                              {TICKET_STATUS[ticket.status].glyph}
                            </span>
                          )}
                          <span
                            className={ticket.status === 'done' ? 'nm muted' : 'nm'}
                            title={ticket.status ? TICKET_STATUS[ticket.status].label : undefined}
                          >
                            {ticket.label}
                          </span>
                          <span className="muted">{ticket.sessions.length}</span>
                        </button>
                        {/* Mark it done from here: this is where you are when you finish, and
                            walking back out to the board to tick a box is the step people skip —
                            which is how a board goes stale. Hidden once it *is* done. */}
                        {ticket.ticketId && ticket.status !== 'done' && (
                          <button
                            className="tree-done"
                            title="Mark done — the worktree is removed if nothing would be lost"
                            onClick={() => void markDone(ticket.ticketId)}
                          >
                            ✓
                          </button>
                        )}
                        {ticketOpen &&
                          ticket.sessions.map((session) => (
                            <div
                              key={session.id}
                              className={session.id === selected ? 'session-row on' : 'session-row'}
                              onClick={() => onOpen(session)}
                              onKeyDown={(e) => e.key === 'Enter' && onOpen(session)}
                              role="button"
                              tabIndex={0}
                            >
                              <span className={stateDot(session)} />
                              <span className="nm">
                                <SessionTitle sessionId={session.id} title={session.title} />
                              </span>
                              {/* One meta line, not three: in a 260px sidebar the when and the cost
                                  belong together, and a two-line row can say both without wrapping. */}
                              <span className="muted mono">
                                {ago(session.lastActivityAt)} · {usageSummary(session.usage)}
                              </span>
                            </div>
                          ))}
                      </div>
                    )
                  })}
              </section>
            )
          })}
        {groups.length === 0 && <div className="muted">none yet</div>}
      </div>
    </>
  )
}

function stateDot(session: SessionSummary): string {
  switch (session.state) {
    case 'running':
      return 'dot run'
    case 'awaiting_permission':
      return 'dot info'
    case 'error':
      return 'dot err'
    case 'interrupted':
      return 'dot gone'
    case 'closed':
      return 'dot idle'
    default:
      return 'dot ok'
  }
}

function Conversation({ sessionId }: { sessionId: string }): JSX.Element {
  const client = useQueryClient()
  const detail = useCommandQuery('sessions.get', { id: sessionId })
  const stream = useSessionStream(sessionId)
  const seed = useStreamStore((state) => state.seed)
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const bottom = useRef<HTMLDivElement>(null)
  const seeded = useRef('')
  const restore = useRef<((prompt: string) => void) | null>(null)

  /*
   * Seed from the fetched transcript when it is *ahead of* what the store holds.
   *
   * "Seed once per session id" was wrong, and wrong in a way that showed an empty conversation over
   * a full one: if the first fetch landed while the session had no rows — a cached answer from an
   * earlier visit, a session whose rows arrived from anywhere but this window's event stream — the
   * screen pinned itself to that empty answer and a later refetch could not correct it.
   *
   * Comparing the tail `seq` keeps what that guard was actually protecting: a refetch that is
   * *behind* the live stream still cannot wipe entries that arrived by event in the meantime.
   */
  const fetchedTail = detail.data?.transcript.at(-1)?.seq ?? 0
  const storeTail = stream.entries.at(-1)?.seq ?? 0
  useEffect(() => {
    if (!detail.data) return
    // Never seed *behind* the store. Entries can already be there on first mount — they arrive by
    // event from the moment main writes them, whether or not this screen was open — and a fetch
    // that resolves to a staler answer must not replace them.
    const ahead = fetchedTail > storeTail
    const firstLook = seeded.current !== sessionId && storeTail === 0
    if (!ahead && !firstLook) return
    seeded.current = sessionId
    seed(sessionId, detail.data.transcript, detail.data.pending)
  }, [detail.data, sessionId, seed, fetchedTail, storeTail])

  /*
   * Land at the bottom, and stay there.
   *
   * `sessionId` is in the deps because switching sessions is exactly when it was failing: the effect
   * keyed only on the entry count, so moving to a session that happened to have the same number of
   * entries never re-ran it and the screen kept the previous conversation's scroll position.
   *
   * In a frame, not synchronously: the rows for a freshly seeded session are not in the DOM yet when
   * this runs, so scrolling now would scroll to where the bottom used to be.
   */
  /*
   * Tell main which conversation is on screen, so it does not notify about this one (`notify.ts`).
   * Cleared on unmount: leaving the chat means nothing is being watched, and a stale id here would
   * silence the very session someone navigated away from.
   */
  useEffect(() => {
    void invoke('app.watching', { sessionId }).catch(() => {
      /* a missed suppression hint is one extra notification, never a broken screen */
    })
    return () => {
      void invoke('app.watching', { sessionId: null }).catch(() => undefined)
    }
  }, [sessionId])

  /*
   * Whether the view is following the tail. Tracked from the scroll event rather than measured when
   * a delta arrives: by the time this effect runs React has already committed the new row, so
   * `scrollHeight` has grown and someone who *was* at the bottom now measures as far from it. The
   * only honest moment to read the distance is when the user themselves last moved.
   */
  const stuck = useRef(true)
  useEffect(() => {
    const body = bottom.current?.parentElement
    if (!body) return
    const onScroll = () => {
      stuck.current = body.scrollHeight - body.scrollTop - body.clientHeight <= STICK_WITHIN_PX
    }
    body.addEventListener('scroll', onScroll, { passive: true })
    return () => body.removeEventListener('scroll', onScroll)
  }, [])

  const arrived = useRef('')
  useEffect(() => {
    // Arriving at a session always lands at the bottom; a delta only follows the tail if the reader
    // is already on it. Scrolling up is how you read what just went past, and the next token of a
    // streaming reply used to yank it straight back down.
    if (arrived.current !== sessionId) {
      arrived.current = sessionId
      stuck.current = true
    } else if (!stuck.current) {
      return
    }
    const frame = requestAnimationFrame(() => bottom.current?.scrollIntoView({ block: 'end' }))
    return () => cancelAnimationFrame(frame)
  }, [sessionId, stream.entries.length, stream.partial, stream.pending.length])

  const session = detail.data?.session
  const running = session?.state === 'running'

  /*
   * `Esc Esc` interrupts, and `A` / `D` answer an approval.
   *
   * Esc twice because one Esc is what you press to dismiss something — killing a turn that has been
   * running for two minutes on a stray keystroke is unforgivable. The two presses must be within a
   * second of each other, so an Esc now and an Esc in a minute are not a pair.
   *
   * `A`/`D` only when the composer does not have focus: the letter `a` belongs to whatever you are
   * typing, always.
   */
  const lastEscape = useRef(0)
  const answer = useCallback(
    async (approvalId: string, decision: 'allow' | 'deny') => {
      await invoke('sessions.answer', {
        approvalId,
        decision,
        ...(decision === 'deny' ? { message: 'denied in atlas' } : {}),
      })
      useStreamStore.getState().clearApproval(approvalId)
    },
    [],
  )
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const typing =
        target?.tagName === 'TEXTAREA' || target?.tagName === 'INPUT' || target?.isContentEditable

      if (event.key === 'Escape' && running) {
        const now = Date.now()
        if (now - lastEscape.current < 1000) {
          lastEscape.current = 0
          void invoke('sessions.interrupt', { id: sessionId })
        } else {
          lastEscape.current = now
        }
        return
      }
      if (typing || event.metaKey || event.ctrlKey) return

      const approval = (useStreamStore.getState().sessions[sessionId]?.pending ?? [])[0]
      if (!approval) return
      // An `AskUserQuestion` has choices to make; allowing it blind sends an empty answer, which
      // the model reads as "dismissed". So the shortcut deliberately skips those.
      if (approval.questions && approval.questions.length > 0) return

      if (event.key === 'a' || event.key === 'A') {
        event.preventDefault()
        void answer(approval.id, 'allow')
      } else if (event.key === 'd' || event.key === 'D') {
        event.preventDefault()
        void answer(approval.id, 'deny')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [sessionId, running, answer])

  /**
   * The draft lives in the editor, not here: a prompt is a document now, and keeping a second copy
   * of it in React state is how the two drift apart. On failure the message goes back in the box.
   */
  async function send(prompt: string): Promise<void> {
    setError('')
    try {
      await invoke('sessions.send', { id: sessionId, text: prompt })
      await client.invalidateQueries({ queryKey: ['sessions.list'] })
    } catch (caught) {
      setError(errorMessage(caught))
      restore.current?.(prompt)
    }
  }

  return (
    <div className="convo">
      <header className="convo-head">
        <span className={session ? stateDot(session) : 'dot idle'} />
        <span className="nm">{session?.title ?? 'Session'}</span>
        <span className="muted mono">{session?.cwd}</span>
        <span className="spacer" />
        {/* Model, effort and permission mode, behind one chip (`RunPicker`). */}
        {session && <RunPicker session={session} />}
        {/* Which credential this session uses, by name. Never the value. */}
        {detail.data && (
          <span
            className={
              detail.data.authKind === 'inherited' ? 'chip cred personal' : 'chip cred'
            }
            // The chip is the short form; the full sentence — which names the profile or the
            // gateway — is what `describeAuth` wrote, and it does not fit in a header.
            title={detail.data.authLabel}
          >
            {AUTH_SHORT[detail.data.authKind]}
          </span>
        )}
      </header>

      <ContextInspector sessionId={sessionId} projectId={session?.projectId ?? ''} />

      <div className="convo-body">
        <Transcript sessionId={sessionId} entries={stream.entries} partial={stream.partial} />
        {stream.pending.map((approval) => (
          <ApprovalCard key={approval.id} approval={approval} />
        ))}
        <div ref={bottom} />
      </div>

      {error && <div className="errbox">{error}</div>}

      <Composer
        sessionId={sessionId}
        running={running}
        costLabel={usd(session?.usage.totalCostUsd ?? 0)}
        onSend={(prompt) => void send(prompt)}
        onInterrupt={() => void invoke('sessions.interrupt', { id: sessionId })}
        restoreRef={restore}
      />
    </div>
  )
}

/** `91 chars`, `1.4k chars`. Rounding a short document to "0k" reads as "nothing", which is worse
 *  than the number it was hiding. */
function charCount(chars: number): string {
  return chars < 1000 ? `${chars} chars` : `${(chars / 1000).toFixed(1)}k chars`
}

/**
 * What this session's next turn carries (SPEC §8).
 *
 * Collapsed by default and showing the total first: the useful question nine times out of ten is
 * "how much of my window is this", and only when the answer surprises you do you want the list.
 */
function ContextInspector({
  sessionId,
  projectId,
}: {
  sessionId: string
  projectId: string
}): JSX.Element | null {
  const { data } = useCommandQuery('context.forSession', { sessionId })
  if (!data || data.sources.length === 0) return null

  return (
    <details className="ctx-inspector">
      <summary>
        Context: {data.sources.length} {data.sources.length === 1 ? 'document' : 'documents'} ·{' '}
        {charCount(data.totalChars)}
      </summary>
      {data.sources.map((source) => (
        <Link
          key={source.id}
          className="ctx-source"
          to={`/p/${projectId}/doc/${encodeURIComponent(source.id)}`}
        >
          <span className={`chip ${source.scope}`}>{source.scope}</span>
          <span className="nm">{source.title}</span>
          <span className="spacer" />
          <span className="muted mono">{charCount(source.size)}</span>
        </Link>
      ))}
    </details>
  )
}
