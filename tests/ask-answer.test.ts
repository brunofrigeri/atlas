import { describe, expect, it } from 'vitest'
import { composeAnswer, nextSelection } from '../src/shared/ask-answer'

/**
 * What the `AskUserQuestion` card hands back to the model. The card itself is a screenshot in the
 * UI smoke; these are the decisions behind it.
 */
describe('nextSelection', () => {
  it('replaces the choice on a single-answer question', () => {
    expect(nextSelection(['In the store'], 'In the adapter', false)).toEqual(['In the adapter'])
  })

  it('clicking the chosen option again unsets it, so nothing is answered by accident', () => {
    expect(nextSelection(['In the adapter'], 'In the adapter', false)).toEqual([])
  })

  it('adds and removes on a multi-select question, keeping the order they were ticked in', () => {
    const one = nextSelection([], 'Unit tests', true)
    const two = nextSelection(one, 'Standards', true)
    expect(two).toEqual(['Unit tests', 'Standards'])
    expect(nextSelection(two, 'Unit tests', true)).toEqual(['Standards'])
  })
})

describe('composeAnswer', () => {
  it('is empty until something is chosen or typed — the card has no default', () => {
    expect(composeAnswer([], '')).toBe('')
    expect(composeAnswer([], '   ')).toBe('')
  })

  it('sends typed text as the answer, so a person is never limited to the listed options', () => {
    expect(composeAnswer([], '  neither — put it in the feed adapter  ')).toBe(
      'neither — put it in the feed adapter',
    )
  })

  it('joins every ticked option, because two ticks mean both', () => {
    expect(composeAnswer(['Unit tests', 'Standards'], '')).toBe('Unit tests, Standards')
  })

  it('keeps both the options and the extra words on a multi-select question', () => {
    expect(composeAnswer(['Unit tests'], 'and a device check')).toBe(
      'Unit tests, and a device check',
    )
  })
})
