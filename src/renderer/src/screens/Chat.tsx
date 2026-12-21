import { useCallback, useEffect, useRef, useState, type JSX, type KeyboardEvent } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import type { PermissionMode, SessionSummary } from '@shared/types'
import { invoke } from '../bridge'
import { ApprovalCard } from '../components/ApprovalCard'
import { Transcript } from '../components/Transcript'
import { errorMessage, useCommandQuery } from '../data'
import { ago, billedTokens, tokens, usd } from '../format'
import { useSessionStream, useStreamStore } from '../session-stream'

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
  const selected = params.get('session') ?? ''

  const sessions = useCommandQuery('sessions.list', {
    projectId,
    ticketId: ticketId ?? null,
  })

  // Pick the most recent session when the screen opens with none chosen. Starting one instead would
  // spend money for walking past a screen.
  useEffect(() => {
    const first = sessions.data?.[0]
    if (!selected && first) setParams({ session: first.id }, { replace: true })
  }, [sessions.data, selected, setParams])

  // ⌘1…⌘9 switch between this screen's sessions, in the order the sidebar lists them. Nine is not
  // a limit anyone will reach — `MAX_LIVE_SESSIONS` is eight.
  useEffect(() => {
    // `KeyboardEvent` here is React's — the DOM one has to be named explicitly.
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!event.metaKey || event.key < '1' || event.key > '9') return
      const target = sessions.data?.[Number(event.key) - 1]
      if (!target) return
      event.preventDefault()
      setParams({ session: target.id })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [sessions.data, setParams])

  return (
    <div className="chat">
      <aside className="sessions">
        <SessionList
          projectId={projectId}
          ticketId={ticketId ?? null}
          sessions={sessions.data ?? []}
          selected={selected}
          onSelect={(id) => setParams({ session: id })}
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
  sessions,
  selected,
  onSelect,
}: {
  projectId: string
  ticketId: string | null
  sessions: SessionSummary[]
  selected: string
  onSelect: (id: string) => void
}): JSX.Element {
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const roles = useCommandQuery('sessions.roles', { projectId })
  const [role, setRole] = useState('')

  async function start(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      const created = await invoke('sessions.create', {
        projectId,
        ticketId,
        ...(role ? { role } : {}),
      })
      await client.invalidateQueries({ queryKey: ['sessions.list'] })
      onSelect(created.id)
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
        <button className="btn sm" disabled={busy} onClick={() => void start()}>
          New
        </button>
      </div>

      {/* The role picker is a property of the session being started, so it lives next to New. */}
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

      {error && <div className="errbox">{error}</div>}

      <div className="session-rows">
        {sessions.map((session) => (
          <button
            key={session.id}
            className={session.id === selected ? 'session-row on' : 'session-row'}
            onClick={() => onSelect(session.id)}
          >
            <span className={stateDot(session)} />
            <span className="nm">
              {session.title ?? 'Session'}
              {session.ticketId === null && <span className="tag"> No ticket</span>}
            </span>
            {/* One meta line, not three: in a 260px sidebar the when and the cost belong together,
                and a row that is two lines tall can say both without wrapping. */}
            <span className="muted mono">
              {ago(session.lastActivityAt)} · {tokens(billedTokens(session.usage))} ·{' '}
              {usd(session.usage.totalCostUsd)}
            </span>
          </button>
        ))}
        {sessions.length === 0 && <div className="muted">none yet</div>}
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

  // Seed once per session id. A later refetch must not replace entries that arrived by event in
  // the meantime, which is exactly what re-seeding on every `detail` change would do.
  useEffect(() => {
    if (detail.data && seeded.current !== sessionId) {
      seeded.current = sessionId
      seed(sessionId, detail.data.transcript, detail.data.pending)
    }
  }, [detail.data, sessionId, seed])

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' })
  }, [stream.entries.length, stream.partial])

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

  async function send(): Promise<void> {
    const value = text.trim()
    if (!value) return
    setBusy(true)
    setError('')
    setText('')
    try {
      await invoke('sessions.send', { id: sessionId, text: value })
      await client.invalidateQueries({ queryKey: ['sessions.list'] })
    } catch (caught) {
      setError(errorMessage(caught))
      setText(value)
    } finally {
      setBusy(false)
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    // Enter sends, Shift+Enter is a newline: this is a chat, and a prompt is usually one line.
    // ⌘Enter sends too, for fingers that learned it elsewhere.
    if (event.key === 'Enter' && (event.metaKey || !event.shiftKey)) {
      event.preventDefault()
      void send()
    }
  }

  async function setMode(mode: PermissionMode): Promise<void> {
    await invoke('sessions.setPermissionMode', { id: sessionId, mode })
    await client.invalidateQueries({ queryKey: ['sessions.get'] })
  }

  return (
    <div className="convo">
      <header className="convo-head">
        <span className={session ? stateDot(session) : 'dot idle'} />
        <span className="nm">{session?.title ?? 'Session'}</span>
        <span className="muted mono">{session?.cwd}</span>
        <span className="spacer" />
        {session && (
          <select
            className="mode"
            value={session.permissionMode}
            onChange={(e) => void setMode(e.target.value as PermissionMode)}
          >
            <option value="default">ask</option>
            <option value="acceptEdits">accept edits</option>
            <option value="plan">plan</option>
            <option value="bypassPermissions">bypass</option>
          </select>
        )}
        {/* Which credential this session uses, by name. Never the value. */}
        {detail.data && <span className="muted">{detail.data.authLabel}</span>}
      </header>

      <ContextInspector sessionId={sessionId} projectId={session?.projectId ?? ''} />

      <div className="convo-body">
        <Transcript entries={stream.entries} partial={stream.partial} />
        {stream.pending.map((approval) => (
          <ApprovalCard key={approval.id} approval={approval} />
        ))}
        <div ref={bottom} />
      </div>

      {error && <div className="errbox">{error}</div>}

      <footer className="composer">
        <textarea
          value={text}
          rows={2}
          placeholder={running ? 'Claude is working — your message queues' : 'Message Claude…'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="composer-side">
          {/* Cost in USD only above the composer (SPEC §10): the token breakdown lives in the
              inspector, and a number nobody can act on does not belong next to the send button. */}
          <span className="muted mono">{usd(session?.usage.totalCostUsd ?? 0)}</span>
          {running ? (
            <button className="btn" onClick={() => void invoke('sessions.interrupt', { id: sessionId })}>
              Stop
            </button>
          ) : (
            <button className="btn primary" disabled={busy || !text.trim()} onClick={() => void send()}>
              Send
            </button>
          )}
        </div>
      </footer>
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
