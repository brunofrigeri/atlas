import { describe, expect, it } from 'vitest'
import { applyCompletion, tokenAt } from '../src/shared/composer-complete'

/**
 * The composer's completions. Everything here is about *which token the caret is on* — the popup
 * itself is trivial, and every autocomplete bug anyone has ever hit is in this question.
 */

describe('tokenAt', () => {
  it('offers slash commands at the start and after whitespace, as orca does', () => {
    expect(tokenAt('/rev', 4)).toEqual({ kind: 'slash', query: 'rev', start: 0, end: 4 })
    expect(tokenAt('then /rev', 9)).toEqual({ kind: 'slash', query: 'rev', start: 5, end: 9 })
  })

  it('leaves a slash that follows a non-space as prose', () => {
    // These are paths and dates, not commands: `and/or`, `src/main`, `12/03`.
    expect(tokenAt('and/or', 6)).toBeNull()
    expect(tokenAt('look at src/main', 16)).toBeNull()
    expect(tokenAt('due 12/03', 9)).toBeNull()
  })

  it('stops offering commands once the message has moved on', () => {
    // `/review` followed by a space is a command that has been typed, not one being chosen.
    expect(tokenAt('/review the diff', 16)).toBeNull()
  })

  it('absorbs the rest of a name typed to the right of the caret', () => {
    // Typed `/revi`, caret moved back one, picked `review`: the stray `i` is part of the name, so
    // it is swallowed rather than left behind as `/reviewi`.
    const token = tokenAt('/revi', 4)
    if (!token) throw new Error('expected a token')
    expect(applyCompletion('/revi', token, 'review')).toEqual({ text: '/review ', caret: 8 })
  })

  it('keeps a different word that follows the caret', () => {
    const token = tokenAt('/rev', 4)
    if (!token) throw new Error('expected a token')
    expect(applyCompletion('/revdiff', token, 'review')).toEqual({
      text: '/review diff',
      caret: 8,
    })
  })

  it('offers the whole list for a bare trigger', () => {
    expect(tokenAt('/', 1)).toEqual({ kind: 'slash', query: '', start: 0, end: 1 })
    expect(tokenAt('read @', 6)).toEqual({ kind: 'file', query: '', start: 5, end: 6 })
  })

  it('completes a file anywhere in the message, up to whitespace', () => {
    expect(tokenAt('compare @src/main/db.ts with', 23)).toEqual({
      kind: 'file',
      query: 'src/main/db.ts',
      start: 8,
      end: 23,
    })
  })

  it('reads the token at the caret, not at the end of the text', () => {
    // Caret just after `@src`, with more text to its right.
    const text = 'look at @src and @tests'
    expect(tokenAt(text, 12)).toEqual({ kind: 'file', query: 'src', start: 8, end: 12 })
  })

  it('does not treat an email address as an open file menu', () => {
    // There is no `@`-run before the caret that is not already closed by one.
    expect(tokenAt('mail me@example.com now', 23)).toBeNull()
  })
})

describe('applyCompletion', () => {
  it('replaces the token and leaves the caret past a trailing space', () => {
    const token = tokenAt('/rev', 4)
    if (!token) throw new Error('expected a token')
    expect(applyCompletion('/rev', token, 'code-review')).toEqual({
      text: '/code-review ',
      caret: 13,
    })
  })

  it('keeps what follows the token intact, without doubling the space', () => {
    const text = 'compare @src/m with the other'
    const token = tokenAt(text, 14)
    if (!token) throw new Error('expected a token')
    expect(applyCompletion(text, token, 'src/main/db.ts')).toEqual({
      text: 'compare @src/main/db.ts with the other',
      // Past the space that was already there, not before it: either is defensible, but landing
      // before it means the next keystroke joins the word you just completed.
      caret: 24,
    })
  })
})

describe('local commands', () => {
  it('recognises only a bare atlas command, not a prompt that mentions one', async () => {
    const { isLocalCommand } = await import('../src/main/session-status')
    expect(isLocalCommand('/status')).toBe('status')
    expect(isLocalCommand('  /status  ')).toBe('status')
    // With an argument or a sentence around it, it is a prompt for the model, not a local command.
    expect(isLocalCommand('/status of the feed')).toBeNull()
    expect(isLocalCommand('what is /status')).toBeNull()
    // Claude Code's own commands are its own: atlas must not intercept them.
    expect(isLocalCommand('/usage')).toBeNull()
    expect(isLocalCommand('/compact')).toBeNull()
  })
})
