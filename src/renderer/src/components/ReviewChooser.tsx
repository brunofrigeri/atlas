import { useState, type JSX } from 'react'
import { useNavigate } from 'react-router-dom'
import type { PrReview, PullRequestRecord } from '@shared/types'
import { invoke } from '../bridge'
import { errorMessage, useCommandQuery } from '../data'
import { Modal } from './Modal'
import { usd } from '../format'

/**
 * The review chooser (SPEC §9): run a skill unattended, or open an interactive session.
 *
 * Both run in an ephemeral worktree in plan mode, and the dialog says so — someone about to spend
 * money on an unattended run deserves to know where it will run and that it cannot edit anything.
 *
 * The estimate is measured from this skill's own past runs here, and absent when there are none. A
 * number invented from a token guess would be read as a quote.
 */
export function ReviewChooser({
  projectId,
  pr,
  onClose,
}: {
  projectId: string
  pr: PullRequestRecord
  onClose: () => void
}): JSX.Element {
  const navigate = useNavigate()
  const { data: choices } = useCommandQuery('prs.reviewChoices', { projectId })
  const { data: past } = useCommandQuery('prs.reviews', { projectId, number: pr.number })
  const [skill, setSkill] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // The project's default is preselected; with none configured, the first listed skill is. A
  // dialog whose primary button starts disabled, with nothing said about why, reads as broken.
  const selected =
    skill ?? choices?.find((choice) => choice.isDefault)?.name ?? choices?.[0]?.name ?? null
  const chosen = choices?.find((choice) => choice.name === selected) ?? null

  async function start(mode: 'skill' | 'interactive'): Promise<void> {
    setBusy(true)
    setError('')
    try {
      const review: PrReview = await invoke('prs.startReview', {
        projectId,
        number: pr.number,
        mode,
        skill: mode === 'skill' ? selected : null,
      })
      if (review.state === 'failed') {
        setError(review.error ?? 'the review could not be started')
        setBusy(false)
        return
      }
      onClose()
      // An interactive review is a session you are about to be in, so go there. An unattended one
      // is left to run — the queue row follows it, and opening its chat would invite a second
      // reviewer into the same turn.
      if (mode === 'interactive' && review.sessionId) {
        navigate(`/p/${projectId}/sessions?session=${review.sessionId}`)
      }
    } catch (caught) {
      setError(errorMessage(caught))
      setBusy(false)
    }
  }

  return (
    <Modal
      title={`Review #${pr.number}`}
      subtitle={
        <>
          {pr.title} · <span className="mono">{pr.headRefName} → {pr.baseRefName}</span>
        </>
      }
      onClose={onClose}
      width={620}
      footer={
        <>
          <span className="spacer" />
          <button className="btn sm" onClick={onClose}>
            Cancel
          </button>
          <button className="btn sm" disabled={busy} onClick={() => void start('interactive')}>
            Open a session
          </button>
          <button
            className="btn primary sm"
            disabled={busy || !selected}
            onClick={() => void start('skill')}
          >
            {busy ? 'Starting…' : 'Run unattended'}
          </button>
        </>
      }
    >
      {error && <div className="errbox">{error}</div>}

      <div className="muted">
        Either way this runs in an <b>ephemeral worktree in plan mode</b>, checked out at exactly
        this pull request’s head. Findings go to{' '}
        <span className="mono">.plans/pr-{pr.number}-review.md</span>. Nothing is posted to GitHub.
      </div>

      <div className="choices">
        {(choices ?? []).map((choice) => (
          <label key={choice.name} className={choice.name === selected ? 'choice on' : 'choice'}>
            <input
              type="radio"
              name="review-skill"
              checked={choice.name === selected}
              onChange={() => setSkill(choice.name)}
            />
            <div>
              <div className="nm">
                /{choice.name}
                {choice.isDefault && <span className="chip"> default</span>}
                <span className="mono muted"> {choice.source}</span>
              </div>
              <div className="muted">{choice.description || 'no description'}</div>
            </div>
            <span className="spacer" />
            <div className="usage">
              {choice.estimateUsd === null ? (
                <span className="muted">no estimate</span>
              ) : (
                <>
                  <span>~{usd(choice.estimateUsd)}</span>
                  <span className="c">{choice.runs} run{choice.runs === 1 ? '' : 's'}</span>
                </>
              )}
            </div>
          </label>
        ))}
        {choices && choices.length === 0 && (
          <div className="empty">
            No skills on disk. atlas does not ship any — these are read from{' '}
            <span className="mono">.claude/skills</span> in the repo and in your home directory.
          </div>
        )}
      </div>

      {chosen?.estimateUsd === null && (
        <div className="hint">
          /{chosen.name} has not run here before, so there is nothing to estimate from. The first
          run is what produces the estimate for the next one.
        </div>
      )}

      {past && past.length > 0 && (
        <div className="hint">
          Already reviewed {past.length} time{past.length === 1 ? '' : 's'} — most recently{' '}
          {past[0]?.mode === 'skill' ? `by /${past[0]?.skill}` : 'in a session'}
          {past[0]?.state === 'running' ? ', still running' : ''}.
        </div>
      )}
    </Modal>
  )
}
