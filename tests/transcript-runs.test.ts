import { describe, expect, it } from 'vitest'
import type { TranscriptEntry } from '../src/shared/types'
import { namesOf, runsOf, type ToolEntry } from '../src/shared/transcript-runs'

/**
 * Which rows the transcript folds together. Pure, so the rule can be checked without a window — the
 * bug it exists to prevent is a turn's seven greps pushing the answer off the screen.
 */

let seq = 0
const tool = (name: string, state: ToolEntry['state'] = 'ok'): ToolEntry => ({
  kind: 'tool',
  seq: (seq += 1),
  at: '2026-12-29T10:00:00.000Z',
  toolUseId: `t${seq}`,
  name,
  summary: '',
  input: {},
  state,
})
const says = (text: string): TranscriptEntry => ({
  kind: 'assistant',
  seq: (seq += 1),
  at: '2026-12-29T10:00:00.000Z',
  text,
})

describe('runsOf', () => {
  it('folds consecutive tool calls into one run', () => {
    const runs = runsOf([tool('Read'), tool('Read'), tool('Bash')])
    expect(runs).toHaveLength(1)
    expect(runs[0]).toHaveLength(3)
  })

  it('ends the run as soon as the model says something', () => {
    // The sentence is the point: what the model wrote stays at the top level of the page, with the
    // bookkeeping on either side of it folded separately.
    const runs = runsOf([tool('Read'), tool('Grep'), says('here is what I found'), tool('Edit')])
    expect(runs.map((run) => run.length)).toEqual([2, 1, 1])
    expect(runs[1]?.[0].kind).toBe('assistant')
  })

  it('leaves a lone tool call as a row of its own', () => {
    // One command is not a group, and drawing it as one would add a click to reach a single row.
    const runs = runsOf([says('one moment'), tool('Bash')])
    expect(runs.map((run) => run.length)).toEqual([1, 1])
  })

  it('has nothing to say about an empty transcript', () => {
    expect(runsOf([])).toEqual([])
  })
})

describe('namesOf', () => {
  it('counts repeats and puts the commonest first', () => {
    expect(namesOf([tool('Read'), tool('Bash'), tool('Read')])).toBe('Read ×2 · Bash')
  })

  it('counts what it had to leave out rather than dropping it', () => {
    // A row that lists three of nine kinds and says so is honest; one that just lists three is not.
    const entries = ['Read', 'Bash', 'Edit', 'Grep', 'Glob'].map((name) => tool(name))
    expect(namesOf(entries)).toBe('Bash · Edit · Glob · +2 more')
  })

  it('does not reshuffle between renders of the same run', () => {
    // Equal counts sort by name, so a re-render cannot hand back a different label for one run.
    const entries = [tool('Write'), tool('Bash')]
    expect(namesOf(entries)).toBe(namesOf([...entries].reverse()))
  })
})
