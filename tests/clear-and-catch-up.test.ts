import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * Two commands that have to do what they say: `/clear` (the model's context *and* the screen) and
 * the catch-up session's briefing (links the renderer can actually open).
 *
 * No model is called: `/clear` is answered entirely in main, and the briefing is built from the
 * database, which is the whole reason it can be tested at all.
 */

const home = mkdtempSync(join(tmpdir(), 'atlas-home-'))
process.env.ATLAS_HOME = home

const store = await import('../src/main/store/sessions')
const { addProject } = await import('../src/main/project-service')
const { createSession, catchUpSession } = await import('../src/main/session-service')
const { isLocalCommand, runLocalCommand, LOCAL_COMMANDS } = await import(
  '../src/main/session-status'
)
const { catchUpBriefing } = await import('../src/main/catch-up')
const { sessionRoute } = await import('../src/shared/session-route')
const { closeDb } = await import('../src/main/db')

let projectId = ''

beforeAll(async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atlas-clear-')))
  execFileSync('git', ['init', '--initial-branch=main', root])
  writeFileSync(join(root, 'README.md'), '# fixture\n')
  execFileSync('git', ['add', '.'], { cwd: root })
  execFileSync('git', ['-c', 'user.email=t@a.local', '-c', 'user.name=t', 'commit', '-m', 'init'], {
    cwd: root,
  })
  projectId = (await addProject({ root })).id
})

afterAll(() => closeDb())

describe('/clear', () => {
  it('is a command atlas answers, not a prompt passed through', () => {
    expect(isLocalCommand('/clear')).toBe('clear')
    expect(LOCAL_COMMANDS.map((c) => c.name)).toContain('clear')
    // With an argument it is not ours — only a bare command is intercepted.
    expect(isLocalCommand('/clear the decks')).toBeNull()
  })

  it('forgets the SDK session, so the next turn cannot resume the context it just cleared', async () => {
    const session = createSession({ projectId, title: 'clearing' })
    store.updateSession(session.id, { sdkSessionId: 'sdk-abc', state: 'idle' })
    store.appendTranscript(session.id, { kind: 'user', text: 'first question' })
    store.appendTranscript(session.id, { kind: 'assistant', text: 'first answer' })

    await runLocalCommand(session.id, 'clear')

    expect(store.requireSession(session.id).sdkSessionId).toBeNull()
    const transcript = store.readTranscript(session.id)
    // The rows stay: the turns happened and were paid for. The screen folds them away; the clear is
    // a boundary in the conversation, not a delete.
    expect(transcript.map((e) => e.kind)).toEqual(['user', 'assistant', 'cleared'])
  })
})

describe('the catch-up session', () => {
  it('is create-or-return, so a project never has two', () => {
    const first = catchUpSession(projectId)
    const again = catchUpSession(projectId)
    expect(again.id).toBe(first.id)
    expect(first.targetKind).toBe('catchup')
    // Plan mode: catching up reads, it does not edit.
    expect(first.permissionMode).toBe('plan')
  })

  it('stays out of the project session list it exists to summarise', () => {
    const catchUp = catchUpSession(projectId)
    const listed = store.listProjectSessions(projectId).map((s) => s.id)
    expect(listed).not.toContain(catchUp.id)
  })

  it('briefs with a link per session, and never with itself', () => {
    const catchUp = catchUpSession(projectId)
    const worker = createSession({ projectId, title: 'the actual work' })

    const briefing = catchUpBriefing(projectId, catchUp.id)

    expect(briefing).toContain('the actual work')
    expect(briefing).toContain(`#${sessionRoute({ ...worker, subProjectId: null })}`)
    expect(briefing).not.toContain('Catch-up')
    expect(briefing).not.toContain(catchUp.id)
  })

  it('says so plainly when there is nothing to catch up on', async () => {
    const other = (await addProject({ root: freshRepo() })).id
    expect(catchUpBriefing(other, catchUpSession(other).id)).toContain('nothing to catch up on')
  })
})

function freshRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atlas-empty-')))
  execFileSync('git', ['init', '--initial-branch=main', root])
  writeFileSync(join(root, 'README.md'), '# fixture\n')
  execFileSync('git', ['add', '.'], { cwd: root })
  execFileSync('git', ['-c', 'user.email=t@a.local', '-c', 'user.name=t', 'commit', '-m', 'init'], {
    cwd: root,
  })
  return root
}
