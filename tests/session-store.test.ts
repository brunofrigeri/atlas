import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * The session layer against the real schema: usage accumulation (where the context-window figure is
 * the one number that must *not* add up), the transcript's in-place tool rows, and the boot sweep
 * that stops the database claiming a session is live after the process that ran it died.
 *
 * No model is called here. Starting a subprocess is proven by the `--session-smoke` run, which
 * spends real tokens; everything that can be checked without spending is checked here.
 */

const home = mkdtempSync(join(tmpdir(), 'atlas-home-'))
process.env.ATLAS_HOME = home

const store = await import('../src/main/store/sessions')
const { addProject } = await import('../src/main/project-service')
const { createSession, listSessions } = await import('../src/main/session-service')
const { closeDb } = await import('../src/main/db')

let projectId = ''

beforeAll(async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atlas-sess-')))
  execFileSync('git', ['init', '--initial-branch=main', root])
  writeFileSync(join(root, 'README.md'), '# fixture\n')
  execFileSync('git', ['add', '.'], { cwd: root })
  execFileSync('git', ['-c', 'user.email=t@a.local', '-c', 'user.name=t', 'commit', '-m', 'init'], {
    cwd: root,
  })
  projectId = (await addProject({ root })).id
})

afterAll(() => closeDb())

describe('project sessions', () => {
  it('needs no worktree and defaults to plan mode', () => {
    const session = createSession({ projectId, title: 'look around' })
    expect(session.targetKind).toBe('project')
    expect(session.ticketId).toBeNull()
    expect(session.permissionMode).toBe('plan')
    expect(session.state).toBe('idle')
    expect(session.usage.totalCostUsd).toBe(0)
  })

  it('lists a project session under its project', () => {
    createSession({ projectId, title: 'second' })
    const sessions = listSessions(projectId, null)
    expect(sessions.length).toBeGreaterThanOrEqual(2)
    expect(sessions.every((s) => s.ticketId === null)).toBe(true)
  })
})

describe('usage accumulation', () => {
  it('adds the billing totals and replaces the context figure', () => {
    const session = createSession({ projectId, title: 'usage' })

    store.addTurnUsage(session.id, {
      inputTokens: 100,
      outputTokens: 50,
      cacheWriteTokens: 10,
      cacheReadTokens: 900,
      costUsd: 0.02,
    })
    const after = store.addTurnUsage(session.id, {
      inputTokens: 120,
      outputTokens: 60,
      cacheWriteTokens: 0,
      cacheReadTokens: 1800,
      costUsd: 0.03,
    })

    // Billing sums over every turn...
    expect(after.inputTokens).toBe(220)
    expect(after.outputTokens).toBe(110)
    expect(after.totalCostUsd).toBeCloseTo(0.05, 10)
    expect(after.numTurns).toBe(2)

    // ...but the window is the latest turn only: 120 + 1800, not 220 + 2700. Summing it would
    // report a context four times the size of the one the model actually saw (SPEC §10).
    expect(after.lastContextTokens).toBe(1920)
  })
})

describe('transcript', () => {
  it('numbers entries per session and reads them back in order', () => {
    const a = createSession({ projectId, title: 'a' })
    const b = createSession({ projectId, title: 'b' })

    store.appendTranscript(a.id, { kind: 'user', text: 'first' })
    store.appendTranscript(b.id, { kind: 'user', text: 'other session' })
    store.appendTranscript(a.id, { kind: 'assistant', text: 'second' })

    const transcript = store.readTranscript(a.id)
    expect(transcript.map((e) => e.seq)).toEqual([1, 2])
    expect(store.readTranscript(b.id).map((e) => e.seq)).toEqual([1])
  })

  it('completes a tool row in place rather than appending a second one', () => {
    const session = createSession({ projectId, title: 'tools' })
    store.appendTranscript(session.id, {
      kind: 'tool',
      toolUseId: 'toolu_1',
      name: 'Bash',
      summary: 'pnpm test',
      input: { command: 'pnpm test' },
      state: 'pending',
    })

    const found = store.findToolEntry(session.id, 'toolu_1')
    expect(found?.state).toBe('pending')
    if (!found) throw new Error('tool row missing')

    store.replaceTranscript(session.id, { ...found, state: 'ok', result: '47 passed' })

    const transcript = store.readTranscript(session.id)
    expect(transcript).toHaveLength(1)
    expect(transcript[0]).toMatchObject({ kind: 'tool', state: 'ok', result: '47 passed' })
  })

  it('does not confuse two sessions that used the same tool id', () => {
    const a = createSession({ projectId, title: 'x' })
    const b = createSession({ projectId, title: 'y' })
    store.appendTranscript(a.id, {
      kind: 'tool',
      toolUseId: 'toolu_same',
      name: 'Read',
      summary: 'a.ts',
      input: {},
      state: 'pending',
    })
    expect(store.findToolEntry(b.id, 'toolu_same')).toBeNull()
  })
})

describe('boot sweep', () => {
  it('turns every session the database still calls live into interrupted', () => {
    const running = createSession({ projectId, title: 'running' })
    const waiting = createSession({ projectId, title: 'waiting' })
    const idle = createSession({ projectId, title: 'idle' })
    store.updateSession(running.id, { state: 'running' })
    store.updateSession(waiting.id, { state: 'awaiting_permission' })

    expect(store.listLiveSessions()).toHaveLength(2)
    expect(store.sweepLiveSessions()).toBe(2)

    expect(store.requireSession(running.id).state).toBe('interrupted')
    expect(store.requireSession(waiting.id).state).toBe('interrupted')
    // An idle session was never a lie, so the sweep leaves it alone.
    expect(store.requireSession(idle.id).state).toBe('idle')
    expect(store.listLiveSessions()).toHaveLength(0)
  })
})
