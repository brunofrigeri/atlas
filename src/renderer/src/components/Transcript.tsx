import { useEffect, useState, type JSX } from 'react'
import type { TranscriptEntry } from '@shared/types'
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
  entries,
  partial,
}: {
  entries: TranscriptEntry[]
  partial: string
}): JSX.Element {
  const [shown, setShown] = useState(WINDOW)
  // Reset when the conversation changes underneath — a different session must not inherit however
  // far back the last one had been unrolled.
  useEffect(() => {
    setShown(WINDOW)
  }, [entries[0]?.seq])

  const hidden = Math.max(0, entries.length - shown)
  const visible = hidden > 0 ? entries.slice(hidden) : entries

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
      {hidden > 0 && (
        <button className="linkish reveal" onClick={() => setShown((n) => n + WINDOW)}>
          Show {Math.min(hidden, WINDOW)} earlier {hidden === 1 ? 'entry' : 'entries'} ({hidden}{' '}
          above)
        </button>
      )}
      {visible.map((entry) => (
        <Entry key={entry.seq} entry={entry} />
      ))}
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
      // The person's own message is a bubble, aligned right (orca's NativeChatUserBubble). What
      // *they* said is the landmark you scroll looking for, and a bubble is findable at a glance in
      // a way a label above a paragraph is not.
      return (
        <div className="msg user">
          <div className="bubble text">{entry.text}</div>
        </div>
      )

    case 'assistant':
      // The model's answer is not in a bubble and carries no name: it is the body text of the
      // screen, full width, and in a two-party conversation the unbubbled side is Claude. Orca
      // does the same — only the human gets a bubble.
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

    default:
      return null
  }
}

function ToolRow({ entry }: { entry: Extract<TranscriptEntry, { kind: 'tool' }> }): JSX.Element {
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
