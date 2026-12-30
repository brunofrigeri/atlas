import type { SessionState } from './types'

/**
 * Why a session wants you. The decision alone, with no idea that desktop notifications exist —
 * `main/notify.ts` owns the showing, this owns the *rule*, and the rule is the part that is easy to
 * get subtly wrong.
 */
export type AttentionReason = 'blocked' | 'finished' | 'failed'

/**
 * Whether a state transition is worth interrupting someone for.
 *
 * `before` is the last state seen, or null when this session has not been seen before — which is
 * every session at startup, and is deliberately never worth notifying about: a cold start that
 * announced each live session it found would be a burst of news about things that happened while
 * atlas was closed.
 *
 * Three rules, and the exclusions matter more than the inclusions:
 *
 * - **finished** only from `running`. A session that was already idle never ran a turn, and one
 *   that was `interrupted` stopped because someone pressed Esc — they know.
 * - **failed** on arriving at `error`, from anywhere.
 * - **blocked** is not here at all: it comes from `session.approval`, an event rather than a state,
 *   because the question is what matters and a session can be asked several in one turn.
 *
 * A repeat of the same state is never news. `session.changed` also fires for a new title, a model
 * change and a usage total, each with the state untouched.
 */
export function attentionFor(
  before: SessionState | null,
  after: SessionState,
): AttentionReason | null {
  if (before === after) return null
  if (before === null) return null
  if (after === 'error') return 'failed'
  if (after === 'idle' && before === 'running') return 'finished'
  return null
}
