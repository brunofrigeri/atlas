import { useState, type JSX } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { BaseStatus, PrState, RebaseResult } from '@shared/types'
import { invoke } from '../bridge'
import { errorMessage } from '../data'

/**
 * What a sub-ticket's base is doing, and the one button that acts on it (SPEC §7).
 *
 * The badge says the relationship first and the arithmetic second: "on SCHED-5203 · 2 behind" is
 * the sentence someone needs, and "2 behind" on its own prompts "behind what?".
 *
 * A refusal is shown as the reason, not as a disabled button: a greyed-out control with no
 * explanation is indistinguishable from a broken one.
 */
export function BaseBadge({ status }: { status: BaseStatus }): JSX.Element | null {
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<RebaseResult | null>(null)

  const dependent = status.kind === 'ticket'
  const label = dependent
    ? `on ${status.baseTicketKey ?? 'another sub-ticket'}`
    : (status.baseRef ?? 'no base')

  // Nothing to say about a branch-based ticket that is level with its base — which is most of them,
  // most of the time. The stack is the exception and only the exception earns a badge.
  if (!dependent && status.behind === 0 && !status.refusal) return null

  async function act(command: 'tickets.rebase' | 'tickets.retarget' | 'tickets.undoRebase'): Promise<void> {
    setBusy(true)
    setError('')
    try {
      const outcome = await invoke(command, { id: status.ticketId })
      setResult(outcome)
      await client.invalidateQueries({ queryKey: ['projects.baseStatuses'] })
      await client.invalidateQueries({ queryKey: ['projects.get'] })
      await client.invalidateQueries({ queryKey: ['subProjects.get'] })
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="base">
      <div className="base-h">
        {/* A dependent's base is a sub-ticket, so it gets the scope chip's treatment. A branch base
            is a ref, and a ref shouted in small caps stops looking like something you could type. */}
        {dependent ? (
          <span className="chip ticket">{label}</span>
        ) : (
          <span className="mono muted">{label}</span>
        )}

        {status.baseMergedIntoDefault ? (
          <span className="ok">base merged — ready to retarget</span>
        ) : status.behind > 0 ? (
          <span className="muted">
            {status.behind} behind{status.ahead > 0 ? `, ${status.ahead} ahead` : ''}
          </span>
        ) : (
          <span className="muted">up to date{status.ahead > 0 ? `, ${status.ahead} ahead` : ''}</span>
        )}

        <span className="spacer" />

        {/* The refusal is the control's replacement, not its tooltip. */}
        {status.refusal ? (
          <span className="err">{status.refusal}</span>
        ) : status.baseMergedIntoDefault ? (
          <button className="btn sm" disabled={busy} onClick={() => void act('tickets.retarget')}>
            {busy ? 'Retargeting…' : 'Retarget onto develop'}
          </button>
        ) : status.behind > 0 ? (
          <button className="btn sm" disabled={busy} onClick={() => void act('tickets.rebase')}>
            {busy ? 'Rebasing…' : 'Catch up'}
          </button>
        ) : null}
      </div>

      {error && <div className="errbox">{error}</div>}
      {result && <Outcome result={result} onUndo={() => void act('tickets.undoRebase')} busy={busy} />}
      <PrLine ticketId={status.ticketId} baseMerged={status.baseMergedIntoDefault} />
    </div>
  )
}

/**
 * The pull request line (SPEC §7): a stacked draft PR against the base branch, retargeted when the
 * base lands.
 *
 * Fetched only when this line is expanded, because it shells out to `gh` — which means the network,
 * and a row that waits on the network to render is a row that feels broken.
 */
function PrLine({ ticketId, baseMerged }: { ticketId: string; baseMerged: boolean }): JSX.Element {
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<PrState | null>(null)
  const [busy, setBusy] = useState(false)

  async function load(): Promise<void> {
    setBusy(true)
    try {
      setState(await invoke('tickets.prState', { id: ticketId }))
    } finally {
      setBusy(false)
    }
  }

  async function act(command: 'tickets.openDraftPr' | 'tickets.retargetPr'): Promise<void> {
    setBusy(true)
    try {
      setState(await invoke(command, { id: ticketId }))
    } finally {
      setBusy(false)
    }
  }

  if (!open) {
    return (
      <button
        className="linkish"
        onClick={() => {
          setOpen(true)
          void load()
        }}
      >
        Pull request…
      </button>
    )
  }

  if (busy && !state) return <div className="muted">Asking gh…</div>

  return (
    <div className="base-h">
      {state?.pr ? (
        <>
          <a className="mono" href={state.pr.url} target="_blank" rel="noreferrer">
            #{state.pr.number}
          </a>
          <span className="muted">
            {state.pr.isDraft ? 'draft' : 'ready'} → {state.pr.baseRefName}
          </span>
          <span className="spacer" />
          {/* Retargeting the branch and retargeting its PR are the same moment, but separate acts:
              one rewrites history, the other changes what a reviewer is asked to look at. */}
          {baseMerged && state.pr.baseRefName !== state.intendedBase && (
            <button className="btn sm" disabled={busy} onClick={() => void act('tickets.retargetPr')}>
              Point PR at {state.intendedBase}
            </button>
          )}
        </>
      ) : (
        <>
          <span className="muted">
            no pull request{state?.pushed ? '' : ' — the branch is not pushed yet'}
          </span>
          <span className="spacer" />
          {state?.available && (
            <button className="btn sm" disabled={busy} onClick={() => void act('tickets.openDraftPr')}>
              {busy ? 'Opening…' : `Push & open draft PR → ${state.intendedBase}`}
            </button>
          )}
        </>
      )}
      {state?.error && <span className="err">{state.error}</span>}
    </div>
  )
}

function Outcome({
  result,
  onUndo,
  busy,
}: {
  result: RebaseResult
  onUndo: () => void
  busy: boolean
}): JSX.Element | null {
  if (result.outcome === 'up-to-date') return <div className="muted">Already up to date.</div>
  if (result.outcome === 'refused') return <div className="err">{result.message}</div>

  if (result.outcome === 'conflicted') {
    return (
      <div className="held">
        <div className="why">Rebase stopped on a conflict</div>
        <div className="muted">
          The rebase is still in progress — nothing was aborted.{' '}
          {result.sessionId
            ? 'A session has been started in this worktree with the conflicted files and instructions.'
            : 'Resolve it in the worktree, or start a session here.'}
        </div>
        {result.conflicted.length > 0 && (
          <ul className="conflicts mono">
            {result.conflicted.map((file) => (
              <li key={file}>{file}</li>
            ))}
          </ul>
        )}
      </div>
    )
  }

  return (
    <div className="base-done">
      <span className="ok">
        {result.message?.startsWith('retargeted')
          ? 'Retargeted onto develop.'
          : `Caught up — ${result.behindBefore} commit${result.behindBefore === 1 ? '' : 's'} replayed.`}
      </span>
      <span className="spacer" />
      {/* Undo is offered next to the result rather than hidden in a menu: the ten minutes it lasts
          are exactly the minutes someone spends realising it was the wrong branch. */}
      <button className="btn sm" disabled={busy} onClick={onUndo}>
        Undo
      </button>
    </div>
  )
}
