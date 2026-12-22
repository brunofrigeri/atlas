import { useRef, useState, type JSX } from 'react'
import { composeAnswer, nextSelection } from '@shared/ask-answer'
import type { ApprovalAnswer, ApprovalQuestion, PendingApproval } from '@shared/types'
import { invoke } from '../bridge'
import { errorMessage } from '../data'
import { useStreamStore } from '../session-stream'

/**
 * An approval waiting on a human. It has no timer and no default: the session is parked on this
 * promise, and quietly answering for the user is the one thing a permission prompt must never do.
 *
 * `AskUserQuestion` is drawn as the question it is, not as a tool to allow — allowing it unchanged
 * would hand the model an empty answer.
 */
export function ApprovalCard({ approval }: { approval: PendingApproval }): JSX.Element {
  const clearApproval = useStreamStore((state) => state.clearApproval)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // Keyed by the question *text*, not the header: that is the key `AskUserQuestion` reads its
  // answers under. Keyed by header, the tool sees no answer at all and the model is told the
  // question was dismissed — which is what the first real session reported.
  const [picked, setPicked] = useState<Record<string, string[]>>({})
  const [typed, setTyped] = useState<Record<string, string>>({})

  const questions = approval.questions ?? []
  const isQuestion = questions.length > 0

  /** What this question will send: the chosen labels, plus whatever was typed into Other. */
  const answerFor = (q: ApprovalQuestion): string =>
    composeAnswer(picked[q.question] ?? [], typed[q.question] ?? '')

  const answered = questions.every((q) => answerFor(q) !== '')

  function choose(q: ApprovalQuestion, label: string): void {
    // A second click takes an option back off, because a choice you cannot undo is a choice you
    // have to answer the whole question again to change.
    setPicked((prev) => ({
      ...prev,
      [q.question]: nextSelection(prev[q.question] ?? [], label, q.multiSelect),
    }))
    // Picking a listed option clears a half-typed Other on a single-answer question: sending both
    // would be two answers to a question that takes one.
    if (!q.multiSelect) setTyped((prev) => ({ ...prev, [q.question]: '' }))
  }

  async function answer(decision: 'allow' | 'deny'): Promise<void> {
    setBusy(true)
    setError('')
    const answers = Object.fromEntries(questions.map((q) => [q.question, answerFor(q)]))
    const payload: ApprovalAnswer = {
      approvalId: approval.id,
      decision,
      ...(isQuestion && decision === 'allow' ? { answers } : {}),
      ...(decision === 'deny' ? { message: 'denied in atlas' } : {}),
    }
    try {
      await invoke('sessions.answer', payload)
      clearApproval(approval.id)
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="approval">
      {isQuestion ? (
        <>
          {questions.map((q) => (
            <Question
              key={q.question}
              question={q}
              picked={picked[q.question] ?? []}
              typed={typed[q.question] ?? ''}
              onPick={(label) => choose(q, label)}
              onType={(text) => {
                setTyped((prev) => ({ ...prev, [q.question]: text }))
                // Typing an answer of your own replaces the listed one you had highlighted, for the
                // same reason picking an option clears the text.
                if (!q.multiSelect && text !== '')
                  setPicked((prev) => ({ ...prev, [q.question]: [] }))
              }}
            />
          ))}
          <div className="acts">
            <button
              className="btn primary"
              disabled={busy || !answered}
              onClick={() => void answer('allow')}
            >
              Answer
            </button>
            <button className="btn" disabled={busy} onClick={() => void answer('deny')}>
              Skip
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="q">
            <span className="nm">{approval.toolName}</span> wants to run
          </div>
          <pre className="mono">{approval.summary || JSON.stringify(approval.input, null, 2)}</pre>
          <div className="acts">
            <button className="btn primary" disabled={busy} onClick={() => void answer('allow')}>
              Allow
            </button>
            <button className="btn danger" disabled={busy} onClick={() => void answer('deny')}>
              Deny
            </button>
          </div>
        </>
      )}
      {error && <div className="errbox">{error}</div>}
    </div>
  )
}

/**
 * One question: its options, and — always — a field for an answer of your own.
 *
 * The free-text field is not optional and is not conditional on the model having thought to offer
 * it. `AskUserQuestion` guarantees the person can always answer in their own words; a card that
 * draws only the listed options turns a question into a multiple-choice exam, and the real answer
 * ("none of these — here is what I actually want") becomes unsayable without cancelling the turn.
 */
function Question({
  question,
  picked,
  typed,
  onPick,
  onType,
}: {
  question: ApprovalQuestion
  picked: string[]
  typed: string
  onPick: (label: string) => void
  onType: (text: string) => void
}): JSX.Element {
  const field = useRef<HTMLInputElement>(null)

  return (
    <div className="ask">
      <div className="q">
        {question.header && <span className="tag">{question.header}</span>}
        {question.question}
      </div>
      {question.multiSelect && <div className="muted hint">Pick as many as apply.</div>}
      <div className="opts">
        {question.options.map((option) => (
          <button
            key={option.label}
            className={picked.includes(option.label) ? 'opt on' : 'opt'}
            onClick={() => onPick(option.label)}
          >
            {/* A square for "as many as apply", a circle for "one of these" — the shape says which
                kind of question this is before you click anything. */}
            <span className={question.multiSelect ? 'box' : 'pip'} />
            <span className="nm">{option.label}</span>
            <span className="muted">{option.description}</span>
          </button>
        ))}

        {/* Last, where Other sits in every list of choices. Clicking the row focuses the field
            rather than selecting a row you would then have to click again to fill in. */}
        <div
          className={typed.trim() !== '' ? 'opt other on' : 'opt other'}
          onClick={() => field.current?.focus()}
        >
          <span className={question.multiSelect ? 'box' : 'pip'} />
          <span className="nm">Other</span>
          <input
            ref={field}
            className="other-input"
            value={typed}
            placeholder="Answer in your own words…"
            onChange={(e) => onType(e.target.value)}
          />
        </div>
      </div>
    </div>
  )
}
