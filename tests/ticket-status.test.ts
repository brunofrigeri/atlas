import { describe, expect, it } from 'vitest'
import { deriveTicketStatus, effectiveStatus } from '../src/main/ticket-status'

describe('deriveTicketStatus', () => {
  it('is not started until a worktree exists', () => {
    expect(deriveTicketStatus({ worktreeState: null })).toBe('not_started')
    expect(deriveTicketStatus({ worktreeState: 'removed' })).toBe('not_started')
  })

  it('is in progress with a worktree and no PR', () => {
    expect(deriveTicketStatus({ worktreeState: 'ready' })).toBe('in_progress')
  })

  it('follows the PR once there is one', () => {
    expect(deriveTicketStatus({ worktreeState: 'ready', prState: 'OPEN' })).toBe('in_review')
    expect(deriveTicketStatus({ worktreeState: 'ready', prState: 'MERGED' })).toBe('done')
  })

  it('reports QA while the branch sits on staging', () => {
    expect(deriveTicketStatus({ worktreeState: 'ready', prState: 'OPEN', onStaging: true })).toBe(
      'qa',
    )
  })

  it('is blocked by a held worktree, an unfinished rebase, or changes requested', () => {
    expect(deriveTicketStatus({ worktreeState: 'held' })).toBe('blocked')
    expect(deriveTicketStatus({ worktreeState: 'ready', rebaseInProgress: true })).toBe('blocked')
    expect(
      deriveTicketStatus({
        worktreeState: 'ready',
        prState: 'OPEN',
        prReviewDecision: 'CHANGES_REQUESTED',
      }),
    ).toBe('blocked')
  })

  it('still reports done when the PR merged with the worktree held', () => {
    // A merged PR is a fact about the work; a held worktree is a fact about the disk. The row
    // shows the hold as runtime detail, but the status must not read `blocked` forever.
    expect(deriveTicketStatus({ worktreeState: 'held', prState: 'MERGED' })).toBe('done')
  })
})

describe('effectiveStatus', () => {
  it('passes the derived value through when nothing is overridden', () => {
    expect(effectiveStatus('in_progress', null)).toEqual({
      status: 'in_progress',
      clearOverride: false,
    })
  })

  it('keeps an override that is ahead of what we can observe', () => {
    expect(effectiveStatus('in_progress', 'qa')).toEqual({ status: 'qa', clearOverride: false })
  })

  it('releases the override once the derived status passes it', () => {
    expect(effectiveStatus('done', 'qa')).toEqual({ status: 'done', clearOverride: true })
  })

  it('does not treat blocked as progress past an override', () => {
    // Otherwise a transient hold would wipe a deliberate `qa` or `done` mark.
    expect(effectiveStatus('blocked', 'qa')).toEqual({ status: 'qa', clearOverride: false })
  })

  it('keeps an override equal to the derived value, rather than flapping', () => {
    expect(effectiveStatus('in_review', 'in_review')).toEqual({
      status: 'in_review',
      clearOverride: false,
    })
  })
})
