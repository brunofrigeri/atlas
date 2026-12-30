import { useEffect, useState, type JSX } from 'react'
import type { TranscriptEntry } from '@shared/types'
import { namesOf, runsOf, type ToolEntry } from '@shared/transcript-runs'
import { Markdown } from './Markdown'
import { usd } from '../format'

/**
 * How many entries are in the DOM at once. A long session reaches thousands, and every one of them
 * is a live React subtree with its own collapsible state.
 */
const WINDOW = 200

/**
 * The conversation. One component per entry kind, because they are genuinely different things: a
 * paragraph, a reasoning aside, a tool call with an outcome, and the end of a turn.
 *
 * Streaming text never animates (SPEC §3): text that fades in while more arrives is unreadable.
 *
 * **Virtualisation** is a tail window with a reveal control, not a measuring virtualiser. The
 * entries here have genuinely variable heights — a tool row changes height when it is expanded —
 * and a measured virtualiser fights both that and the scroll-to-bottom that has to happen on every
 * delta. Bounding the DOM is the part that actually matters, and this bounds it without putting a
 * height cache in the path of streaming text.
 */
export function Transcript({
  sessionId,
  entries,
  partial,
}: {
  /** Which conversation this is. Only used to reset the view when it changes — see below. */
  sessionId: string
  entries: TranscriptEntry[]
  partial: string
}): JSX.Element {
  const [shown, setShown] = useState(WINDOW)
  const [unfolded, setUnfolded] = useState(false)
  // Reset when the conversation changes underneath — a different session must not inherit however
  // far back the last one had been unrolled.
  //
  // On the session, not on `entries[0].seq`: seq restarts at the same number in every session, so
  // two conversations almost always share a first seq and the reset simply never fired.
  useEffect(() => {
    setShown(WINDOW)
    setUnfolded(false)
  }, [sessionId])

  /*
   * `/clear` draws a line: above it is a conversation the model can no longer see, so by default
   * neither can the screen. The rows are still there — the turns happened and were paid for — and
   * one click unfolds them.
   */
  const lastCleared = entries.findLastIndex((entry) => entry.kind === 'cleared')
  const folded = unfolded || lastCleared < 0 ? 0 : lastCleared + 1
  const live = folded > 0 ? entries.slice(folded) : entries

  const hidden = Math.max(0, live.length - shown)
  const visible = hidden > 0 ? live.slice(hidden) : live

  if (entries.length === 0 && !partial) {
    return (
      <div className="transcript">
        <div className="empty">
          Nothing sent yet. The subprocess starts with your first message, not before.
        </div>
      </div>
    )
  }

  return (
    <div className="transcript">
      {folded > 0 && (
        <button className="linkish reveal" onClick={() => setUnfolded(true)}>
          Show {folded} {folded === 1 ? 'entry' : 'entries'} from before /clear
        </button>
      )}
      {hidden > 0 && (
        <button className="linkish reveal" onClick={() => setShown((n) => n + WINDOW)}>
          Show {Math.min(hidden, WINDOW)} earlier {hidden === 1 ? 'entry' : 'entries'} ({hidden}{' '}
          above)
        </button>
      )}
      {/* Consecutive tool calls are one row that opens, not twelve rows in the prose. Only runs of
          tools are ever longer than one, so length is enough to tell the two apart. */}
      {runsOf(visible).map((run) =>
        run.length > 1 ? (
          <ToolGroup key={run[0].seq} entries={run as ToolEntry[]} />
        ) : (
          <Entry key={run[0].seq} entry={run[0]} />
        ),
      )}
      {partial && (
        <div className="msg assistant">
          <div className="text">
            {partial}
            <span className="caret" />
          </div>
        </div>
      )}
    </div>
  )
}

function Entry({ entry }: { entry: TranscriptEntry }): JSX.Element | null {
  switch (entry.kind) {
    case 'user':
      // The person's own message is a prompt line — the `❯` comes from the row itself (see
      // `.msg.user::before`), so what you typed looks the way it looked when you typed it.
      return (
        <div className="msg user">
          <div className="text">{entry.text}</div>
        </div>
      )

    case 'assistant':
      // The answer is marked in the gutter rather than named. A label on every turn is noise in a
      // long session, but *nothing* at all was worse: with both sides set in the same mono at the
      // same weight, a transcript read as one undifferentiated wall of text.
      return (
        <div className="msg assistant">
          {/* Sanitised, raw HTML off (SPEC §2). The user's own text stays plain: it is what they
              typed, and rendering it would eat the backticks they meant literally. */}
          <div className="text">
            <Markdown>{entry.text}</Markdown>
          </div>
        </div>
      )

    case 'thinking':
      return <Collapsed label="Thought" body={entry.text} />

    case 'tool':
      return <ToolRow entry={entry} />

    case 'result':
      // The end of a turn is a rule with the cost on it, not a message: it says the turn is over
      // and what it cost, and anything more would compete with the answer above it.
      return (
        <div className={entry.ok ? 'turn-end' : 'turn-end bad'}>
          <span>{entry.ok ? 'turn complete' : entry.text}</span>
          {entry.costUsd > 0 && <span className="mono">{usd(entry.costUsd)}</span>}
        </div>
      )

    case 'notice':
      return <div className={`notice ${entry.level}`}>{entry.text}</div>

    case 'cleared':
      // A rule, like the end of a turn — it is a boundary in the conversation, not a message in it.
      return (
        <div className="turn-end cleared">
          <span>context cleared</span>
        </div>
      )

    default:
      return null
  }
}

/**
 * A run of tool calls as one row: what was done, how it went, and nothing else until you ask.
 *
 * A turn that reads four files and runs three greps used to put seven rows in the middle of the
 * conversation, between the question and the answer — the part worth reading pushed off screen by
 * the bookkeeping of getting there. This is the bookkeeping, folded: the count, what kinds of
 * command they were, and anything that failed, because a failure is the one thing in here that
 * changes what you do next.
 *
 * Opening it gives back the individual rows, each of which still opens on its own.
 */
function ToolGroup({ entries }: { entries: ToolEntry[] }): JSX.Element {
  /** `null` until somebody has an opinion, and from then on it is the answer. */
  const [choice, setChoice] = useState<boolean | null>(null)

  const pending = entries.some((entry) => entry.state === 'pending')
  const failed = entries.filter((entry) => entry.state === 'error').length
  const denied = entries.filter((entry) => entry.state === 'denied').length

  /*
   * Open while it is happening, folded once it is done — and whatever you last said, forever after.
   *
   * Work in progress is the one time these rows are the most interesting thing on screen: a session
   * that has been silent for ten seconds should say what it is doing. When the run settles it folds
   * itself away, which is the state this exists to produce.
   */
  const open = choice ?? pending

  return (
    <div className="tool-group">
      <button className="tool-head" onClick={() => setChoice(!open)}>
        <span className={groupDot(pending, failed, denied)} />
        <span className="nm">
          {entries.length} {entries.length === 1 ? 'command' : 'commands'}
        </span>
        <span className="mono muted">{namesOf(entries)}</span>
        {failed > 0 && <span className="err">{failed} failed</span>}
        {denied > 0 && <span className="muted">{denied} denied</span>}
        <span className="spacer" />
        <span className="muted">{open ? '−' : '+'}</span>
      </button>
      {open && (
        <div className="tool-group-body">
          {entries.map((entry) => (
            <ToolRow key={entry.seq} entry={entry} />
          ))}
        </div>
      )}
    </div>
  )
}

/** The run's state, by what matters most: still going, then what went wrong, then fine. */
function groupDot(pending: boolean, failed: number, denied: number): string {
  if (pending) return 'dot run'
  if (failed > 0) return 'dot err'
  if (denied > 0) return 'dot idle'
  return 'dot ok'
}

function ToolRow({ entry }: { entry: ToolEntry }): JSX.Element {
  const [open, setOpen] = useState(false)
  const dot =
    entry.state === 'pending'
      ? 'dot run'
      : entry.state === 'ok'
        ? 'dot ok'
        : entry.state === 'denied'
          ? 'dot idle'
          : 'dot err'

  return (
    <div className="tool">
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <span className={dot} />
        <span className="nm">{entry.name}</span>
        <span className="mono muted">{entry.summary}</span>
        <span className="spacer" />
        <span className="muted">{open ? '−' : '+'}</span>
      </button>
      {open && (
        <div className="tool-body">
          <pre className="mono">{JSON.stringify(entry.input, null, 2)}</pre>
          {entry.result && <pre className="mono out">{entry.result}</pre>}
        </div>
      )}
    </div>
  )
}

function Collapsed({ label, body }: { label: string; body: string }): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div className="thought">
      <button className="tool-head" onClick={() => setOpen((v) => !v)}>
        <span className="dot pur" />
        <span className="muted">{label}</span>
        <span className="mono muted">{open ? '' : firstLine(body)}</span>
        <span className="spacer" />
        <span className="muted">{open ? '−' : '+'}</span>
      </button>
      {open && <div className="tool-body thinking-text">{body}</div>}
    </div>
  )
}

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim()) ?? ''
  return line.length > 90 ? `${line.slice(0, 89)}…` : line
}
