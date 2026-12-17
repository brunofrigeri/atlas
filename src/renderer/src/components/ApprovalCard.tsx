import { useState, type JSX } from 'react'
import type { ApprovalAnswer, PendingApproval } from '@shared/types'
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
  const [choices, setChoices] = useState<Record<string, string>>({})

  const questions = approval.questions ?? []
  const isQuestion = questions.length > 0
  // Keyed by the question *text*, not the header: that is the key `AskUserQuestion` reads its
  // answers under. Keyed by header, the tool sees no answer at all and the model is told the
  // question was dismissed — which is what the first real session reported.
  const answered = questions.every((q) => choices[q.question] !== undefined)

  async function answer(decision: 'allow' | 'deny'): Promise<void> {
    setBusy(true)
    setError('')
    const payload: ApprovalAnswer = {
      approvalId: approval.id,
      decision,
      ...(isQuestion && decision === 'allow' ? { answers: choices } : {}),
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
            <div key={q.question} className="ask">
              <div className="q">{q.question}</div>
              <div className="opts">
                {q.options.map((option) => (
                  <button
                    key={option.label}
                    className={choices[q.question] === option.label ? 'opt on' : 'opt'}
                    onClick={() => setChoices((prev) => ({ ...prev, [q.question]: option.label }))}
                  >
                    <span className="nm">{option.label}</span>
                    <span className="muted">{option.description}</span>
                  </button>
                ))}
              </div>
            </div>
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
