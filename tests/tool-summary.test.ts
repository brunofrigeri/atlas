import { describe, expect, it } from 'vitest'
import { clipResult, questionsOf, relativise, summariseTool } from '../src/main/agent/tool-summary'

describe('summariseTool', () => {
  const cwd = '/Users/me/Projects/atlas'

  it('shows the command for Bash, not the JSON', () => {
    expect(summariseTool('Bash', { command: 'pnpm test', description: 'Run tests' })).toBe(
      'pnpm test',
    )
  })

  it('shows file tools relative to the session cwd', () => {
    expect(summariseTool('Edit', { file_path: `${cwd}/src/main/db.ts` }, cwd)).toBe('src/main/db.ts')
  })

  it('leaves a path outside the worktree absolute — that is the interesting part', () => {
    expect(summariseTool('Read', { file_path: '/etc/hosts' }, cwd)).toBe('/etc/hosts')
  })

  it('says where a Grep ran', () => {
    expect(summariseTool('Grep', { pattern: 'TODO', path: `${cwd}/src` }, cwd)).toBe(
      'TODO · in src',
    )
  })

  it('collapses whitespace and clips a long command to one line', () => {
    const summary = summariseTool('Bash', { command: `echo one\n  echo two${'x'.repeat(200)}` })
    expect(summary).not.toContain('\n')
    expect(summary.length).toBeLessThanOrEqual(120)
    expect(summary.endsWith('…')).toBe(true)
  })

  it('falls back to the one string field an unknown MCP tool has', () => {
    expect(summariseTool('mcp__jira__getIssue', { issueKey: 'SCHED-5266', fields: 12 })).toBe(
      'SCHED-5266',
    )
  })

  it('returns nothing rather than JSON when an unknown tool has no string field', () => {
    expect(summariseTool('mcp__thing__do', { count: 3, deep: { a: 1 } })).toBe('')
  })

  it('counts TodoWrite items', () => {
    expect(summariseTool('TodoWrite', { todos: [{}, {}, {}] })).toBe('3 items')
  })
})

describe('questionsOf', () => {
  it('reads AskUserQuestion’s own shape', () => {
    const questions = questionsOf({
      questions: [
        {
          header: 'Auth',
          question: 'Which credential?',
          multiSelect: false,
          options: [
            { label: 'Bedrock', description: 'the per-engineer token' },
            { label: 'Sign-in', description: 'this machine' },
          ],
        },
      ],
    })
    expect(questions).toHaveLength(1)
    expect(questions[0]?.options.map((o) => o.label)).toEqual(['Bedrock', 'Sign-in'])
  })

  it('drops a question with no usable options instead of drawing an empty picker', () => {
    expect(questionsOf({ questions: [{ question: 'eh?', options: [{ description: 'no label' }] }] }))
      .toEqual([])
  })

  it('survives a shape it has never seen', () => {
    expect(questionsOf({ questions: 'nope' })).toEqual([])
    expect(questionsOf({})).toEqual([])
  })
})

describe('clipResult', () => {
  it('keeps a short result whole', () => {
    expect(clipResult('done')).toBe('done')
  })

  it('says how much it cut', () => {
    const clipped = clipResult('x'.repeat(2500))
    expect(clipped).toContain('… 500 more characters')
  })

  it('stringifies a structured result', () => {
    expect(clipResult([{ type: 'text', text: 'hi' }])).toContain('"text":"hi"')
  })
})

describe('relativise', () => {
  it('only strips a real prefix', () => {
    expect(relativise('/a/b/c.ts', '/a/b')).toBe('c.ts')
    expect(relativise('/a/bc/d.ts', '/a/b')).toBe('/a/bc/d.ts')
  })
})
