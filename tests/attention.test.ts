import { describe, expect, it } from 'vitest'
import { attentionFor } from '../src/shared/attention'

/**
 * The rule behind desktop notifications (`main/notify.ts`). Tested here rather than through the
 * notifier because the notifier imports `electron`, and because what is worth getting right is the
 * set of transitions that stay *silent*.
 */
describe('attentionFor', () => {
  it('announces a finished turn, but only one that actually ran', () => {
    expect(attentionFor('running', 'idle')).toBe('finished')
    // Idle to idle is not a turn. `session.changed` fires for a retitle and a usage total too.
    expect(attentionFor('idle', 'idle')).toBe(null)
    // Esc Esc. They are holding the keyboard; telling them it stopped is noise.
    expect(attentionFor('running', 'interrupted')).toBe(null)
    expect(attentionFor('interrupted', 'idle')).toBe(null)
  })

  it('announces an error from wherever it came from', () => {
    expect(attentionFor('running', 'error')).toBe('failed')
    expect(attentionFor('awaiting_permission', 'error')).toBe('failed')
    expect(attentionFor('idle', 'error')).toBe('failed')
  })

  it('says nothing about a session it has never seen', () => {
    // Every session at startup. A cold start must not announce what happened while atlas was shut.
    expect(attentionFor(null, 'idle')).toBe(null)
    expect(attentionFor(null, 'error')).toBe(null)
    expect(attentionFor(null, 'awaiting_permission')).toBe(null)
  })

  it('stays quiet about the states someone caused themselves', () => {
    // Starting a turn, answering an approval, closing a session: all of them are a click away.
    expect(attentionFor('idle', 'running')).toBe(null)
    expect(attentionFor('awaiting_permission', 'running')).toBe(null)
    expect(attentionFor('running', 'awaiting_permission')).toBe(null)
    expect(attentionFor('idle', 'closed')).toBe(null)
    expect(attentionFor('error', 'error')).toBe(null)
  })
})
