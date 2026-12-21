import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * M4's definition of done: the five-ticket scenario, against real git in a scratch repo.
 *
 * A → B → C stacked on each other, D on develop, E on B. Then B moves, C catches up, a conflict is
 * left in progress rather than resolved, and B merges so C is retargeted onto develop.
 *
 * No model runs here. The conflict hand-off creates a session row and queues a prompt, which is
 * checked; whether a model then fixes the conflict is not this test's business.
 */

const home = mkdtempSync(join(tmpdir(), 'atlas-home-'))
process.env.ATLAS_HOME = home

const { addProject, createTicket } = await import('../src/main/project-service')
const { baseStatusOf } = await import('../src/main/base-status')
const { conflictPrompt, rebaseTicket, retargetTicket, undoRebase, undoableRebase } = await import(
  '../src/main/rebase-service'
)
const { projectConfig } = await import('../src/main/worktree-service')
const { autoRebaseProject } = await import('../src/main/auto-rebase')
const { prStateOf } = await import('../src/main/pr-service')
const { writeConfig } = await import('../src/main/project-config')
const { getWorktreeByTicket } = await import('../src/main/store/worktrees')
const { getTicket } = await import('../src/main/store/tickets')
const { closeDb } = await import('../src/main/db')

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

let root = ''
let projectId = ''
const tickets: Record<string, string> = {}

/** Commits a file in a worktree. The content is what later conflicts (or doesn't). */
function commit(path: string, file: string, text: string, message: string): void {
  writeFileSync(join(path, file), text)
  git(path, 'add', file)
  git(path, 'commit', '-m', message)
}

function pathOf(key: string): string {
  const worktree = getWorktreeByTicket(tickets[key] ?? '')
  if (!worktree) throw new Error(`no worktree for ${key}`)
  return worktree.path
}

async function statusOf(key: string) {
  const ticket = getTicket(tickets[key] ?? '')
  if (!ticket) throw new Error(`no ticket ${key}`)
  return baseStatusOf(ticket, root, projectConfig(root))
}

beforeAll(async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'atlas-dep-')))
  const remote = join(workspace, 'remote.git')
  root = join(workspace, 'checkout')

  execFileSync('git', ['init', '--bare', '--initial-branch=develop', remote])
  execFileSync('git', ['clone', remote, root])
  git(root, 'config', 'user.email', 'test@atlas.local')
  git(root, 'config', 'user.name', 'atlas test')
  git(root, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(root, 'README.md'), '# fixture\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-m', 'init')
  git(root, 'push', '-u', 'origin', 'develop')

  projectId = (await addProject({ root })).id

  // A on develop; B on A; C on B; D on develop; E on B.
  const make = async (key: string, title: string, base: { ticket?: string } = {}) => {
    const ticket = await createTicket({
      projectId,
      subProjectId: null,
      key,
      title,
      baseType: base.ticket ? 'ticket' : 'branch',
      baseTicketId: base.ticket ? (tickets[base.ticket] ?? null) : null,
      createWorktree: true,
    })
    tickets[key] = ticket.id
    // Every worktree gets its own config, so git identity exists for the commits below.
    git(getWorktreeByTicket(ticket.id)?.path ?? root, 'config', 'user.email', 'test@atlas.local')
    git(getWorktreeByTicket(ticket.id)?.path ?? root, 'config', 'user.name', 'atlas test')
  }

  await make('SCHED-1', 'Feed client')
  await make('SCHED-2', 'Feed adapter', { ticket: 'SCHED-1' })
  await make('SCHED-3', 'Schedule list', { ticket: 'SCHED-2' })
  await make('SCHED-4', 'Map tab')
  await make('SCHED-5', 'Venue detail', { ticket: 'SCHED-2' })
})

afterAll(() => closeDb())

describe('the stack', () => {
  it('branches each dependent from its base ticket’s local tip', () => {
    // B started from A's tip, C from B's, E from B's; D from origin/develop.
    expect(git(pathOf('SCHED-2'), 'merge-base', '--is-ancestor', 'feature/SCHED-1-feed-client', 'HEAD')).toBe('')
    expect(getTicket(tickets['SCHED-4'] ?? '')?.baseBranch).toBe('develop')
  })

  it('records the start point, not the new branch’s own tip', () => {
    const b = getTicket(tickets['SCHED-2'] ?? '')
    const aTip = git(root, 'rev-parse', 'feature/SCHED-1-feed-client')
    expect(b?.baseShaAtCreate).toBe(aTip)
  })

  it('reports behind and ahead against the right base', async () => {
    commit(pathOf('SCHED-1'), 'client.ts', 'export const v = 1\n', 'A: client')
    commit(pathOf('SCHED-2'), 'adapter.ts', 'export const a = 1\n', 'B: adapter')

    const b = await statusOf('SCHED-2')
    expect(b.kind).toBe('ticket')
    expect(b.baseTicketKey).toBe('SCHED-1')
    // A moved once since B branched; B has one commit of its own.
    expect(b).toMatchObject({ behind: 1, ahead: 1 })

    // D is on develop, which has not moved.
    expect(await statusOf('SCHED-4')).toMatchObject({ behind: 0, ahead: 0 })
  })
})

describe('rebase', () => {
  it('catches a dependent up with its base', async () => {
    const result = await rebaseTicket(tickets['SCHED-2'] ?? '')
    expect(result.outcome).toBe('rebased')

    const after = await statusOf('SCHED-2')
    expect(after.behind).toBe(0)
    expect(after.ahead).toBe(1)
    // A's commit is now in B's history, and B's own work survived it.
    expect(readFileSync(join(pathOf('SCHED-2'), 'client.ts'), 'utf8')).toContain('export const v = 1')
    expect(readFileSync(join(pathOf('SCHED-2'), 'adapter.ts'), 'utf8')).toContain('export const a = 1')
  })

  it('says so rather than working when there is nothing to do', async () => {
    const result = await rebaseTicket(tickets['SCHED-2'] ?? '')
    expect(result.outcome).toBe('up-to-date')
  })

  it('refuses while the tree is dirty, and names the count', async () => {
    writeFileSync(join(pathOf('SCHED-5'), 'scratch.ts'), 'wip\n')
    git(pathOf('SCHED-5'), 'add', 'scratch.ts')

    const status = await statusOf('SCHED-5')
    expect(status.canRebase).toBe(false)
    expect(status.refusal).toMatch(/1 uncommitted change/)

    const result = await rebaseTicket(tickets['SCHED-5'] ?? '')
    expect(result.outcome).toBe('refused')
    // Nothing moved: a refusal must not be a half-done rebase.
    expect(git(pathOf('SCHED-5'), 'status', '--porcelain')).toContain('scratch.ts')

    git(pathOf('SCHED-5'), 'reset', '--hard')
  })

  it('leaves a conflict in progress and hands it to the ticket’s own session', async () => {
    // B and C touch the same line in different ways: the conflict is the point.
    commit(pathOf('SCHED-2'), 'shared.ts', 'export const owner = "B"\n', 'B: shared')
    await rebaseTicket(tickets['SCHED-3'] ?? '') // C catches up to B's new tip first
    commit(pathOf('SCHED-3'), 'shared.ts', 'export const owner = "C"\n', 'C: shared')
    commit(pathOf('SCHED-2'), 'shared.ts', 'export const owner = "B2"\n', 'B: shared again')

    // `handOffConflict: false`: starting the session would spawn a real `claude` subprocess and
    // spend money. What it would be told is checked below, as the pure thing it is.
    const result = await rebaseTicket(tickets['SCHED-3'] ?? '', { handOffConflict: false })
    expect(result.outcome).toBe('conflicted')
    expect(result.conflicted).toContain('shared.ts')
    expect(result.sessionId).toBeUndefined()

    // Still in progress — not aborted behind the user's back.
    const status = await statusOf('SCHED-3')
    expect(status.refusal).toBe('a rebase is already in progress')

    const prompt = conflictPrompt('feature/SCHED-3-schedule-list', 'feature/SCHED-2-feed-adapter', result.conflicted)
    expect(prompt).toContain('- shared.ts')
    expect(prompt).toContain('git rebase --continue')
    expect(prompt).toContain('Do not push anything.')

    // Clean up for the tests that follow: resolving it is a session's job, not this test's.
    execFileSync('git', ['rebase', '--abort'], { cwd: pathOf('SCHED-3') })
  })

  it('undoes a rebase within the window, and nothing after it', async () => {
    commit(pathOf('SCHED-1'), 'client.ts', 'export const v = 2\n', 'A: client again')
    const before = git(pathOf('SCHED-5'), 'rev-parse', 'HEAD')

    const result = await rebaseTicket(tickets['SCHED-5'] ?? '')
    expect(result.outcome).toBe('rebased')
    expect(undoableRebase(tickets['SCHED-5'] ?? '')).not.toBeNull()

    await undoRebase(tickets['SCHED-5'] ?? '')
    expect(git(pathOf('SCHED-5'), 'rev-parse', 'HEAD')).toBe(before)
    // The window is spent: a second undo has nothing to go back to.
    expect(undoableRebase(tickets['SCHED-5'] ?? '')).toBeNull()
    expect((await undoRebase(tickets['SCHED-5'] ?? '')).message).toBe('nothing to undo')
  })
})

describe('the base merges', () => {
  it('retargets a dependent onto develop and keeps only its own commits', async () => {
    // B lands on develop the way a squash-free merge would: develop fast-forwards to B's tip.
    const bBranch = 'feature/SCHED-2-feed-adapter'
    git(root, 'push', 'origin', `${bBranch}:develop`)
    git(root, 'fetch', 'origin', 'develop')

    const before = await statusOf('SCHED-5')
    expect(before.baseMergedIntoDefault).toBe(true)

    const result = await retargetTicket(tickets['SCHED-5'] ?? '')
    expect(result.outcome).toBe('rebased')

    // The row now says develop, not a merged sibling.
    const e = getTicket(tickets['SCHED-5'] ?? '')
    expect(e).toMatchObject({ baseType: 'branch', baseBranch: 'develop', baseTicketId: null })

    // E stands on origin/develop and B's commits are not replayed a second time.
    const log = git(pathOf('SCHED-5'), 'log', '--oneline', 'origin/develop..HEAD')
    expect(log).not.toMatch(/B: adapter/)
    expect(await statusOf('SCHED-5')).toMatchObject({ behind: 0 })
  })

  it('routes a plain rebase to the retarget when the base has already landed', async () => {
    // A fresh dependent on the already-merged B. C would do, but C is sitting in the conflict the
    // previous test left on purpose, and a test that depends on another test's wreckage proves
    // nothing about routing.
    const f = await createTicket({
      projectId,
      subProjectId: null,
      key: 'SCHED-6',
      title: 'Agenda rows',
      baseType: 'ticket',
      baseTicketId: tickets['SCHED-2'] ?? null,
      createWorktree: true,
    })
    tickets['SCHED-6'] = f.id
    git(pathOf('SCHED-6'), 'config', 'user.email', 'test@atlas.local')
    git(pathOf('SCHED-6'), 'config', 'user.name', 'atlas test')
    commit(pathOf('SCHED-6'), 'rows.ts', 'export const rows = []\n', 'F: rows')

    // Develop moves on after B merged, so F is behind and "catch up" is the natural button. Done in
    // the main checkout, which is on develop: pushing another ticket's branch over it would not be
    // a fast-forward now that develop carries B.
    git(root, 'pull', '--ff-only', 'origin', 'develop')
    commit(root, 'notes.md', '# notes\n', 'develop: notes')
    git(root, 'push', 'origin', 'develop')
    git(root, 'fetch', 'origin', 'develop')

    const result = await rebaseTicket(tickets['SCHED-6'] ?? '', { handOffConflict: false })
    expect(result.outcome).toBe('rebased')
    expect(result.message).toMatch(/retargeted onto origin\/develop/)

    const updated = getTicket(tickets['SCHED-6'] ?? '')
    expect(updated?.baseTicketId).toBeNull()
    expect(updated?.baseBranch).toBe('develop')
    // Its own commit, and only its own, sits on top of develop.
    expect(git(pathOf('SCHED-6'), 'log', '--oneline', 'origin/develop..HEAD')).toMatch(/F: rows/)
    expect(git(pathOf('SCHED-6'), 'log', '--oneline', 'origin/develop..HEAD').split('\n')).toHaveLength(1)
  })
})

/**
 * Auto-rebase gets its own sub-tickets rather than reusing the stack above. An earlier version
 * shared them and left a conflicting file behind that broke a later test — these cases move branch
 * history, so they have to own the branches they move.
 */
describe('auto-rebase', () => {
  let clean = ''
  let fighter = ''

  beforeAll(async () => {
    const add = async (key: string, title: string) => {
      const ticket = await createTicket({
        projectId,
        subProjectId: null,
        key,
        title,
        baseType: 'ticket',
        baseTicketId: tickets['SCHED-1'] ?? null,
        createWorktree: true,
      })
      tickets[key] = ticket.id
      git(pathOf(key), 'config', 'user.email', 'test@atlas.local')
      git(pathOf(key), 'config', 'user.name', 'atlas test')
      return ticket.id
    }
    clean = await add('SCHED-10', 'Auto clean')
    fighter = await add('SCHED-11', 'Auto conflict')
  })

  it('does nothing at all until a project opts in', async () => {
    commit(pathOf('SCHED-1'), 'auto.ts', 'export const auto = 1\n', 'A: moves')
    const before = git(pathOf('SCHED-10'), 'rev-parse', 'HEAD')

    const run = await autoRebaseProject(projectId)
    expect(run).toMatchObject({ enabled: false, considered: 0, rebased: [] })
    expect(git(pathOf('SCHED-10'), 'rev-parse', 'HEAD')).toBe(before)
  })

  it('catches up a clean dependent once it is on, and leaves branch-based ones alone', async () => {
    writeConfig(root, { ...projectConfig(root), autoRebaseDependents: true })
    const dTip = git(pathOf('SCHED-4'), 'rev-parse', 'HEAD')

    const run = await autoRebaseProject(projectId)

    expect(run.enabled).toBe(true)
    expect(run.rebased.map((entry) => entry.key)).toContain('SCHED-10')
    // D is based on develop, so it is not even considered: when to take other people's work is a
    // judgement call, and its branch must not move.
    expect(run.skipped.map((entry) => entry.key)).not.toContain('SCHED-4')
    expect(git(pathOf('SCHED-4'), 'rev-parse', 'HEAD')).toBe(dTip)
    expect(undoableRebase(clean)).not.toBeNull()
  })

  it('skips a dirty dependent with the same sentence the badge shows', async () => {
    commit(pathOf('SCHED-1'), 'auto.ts', 'export const auto = 2\n', 'A: moves again')
    writeFileSync(join(pathOf('SCHED-10'), 'wip.ts'), 'wip\n')

    const run = await autoRebaseProject(projectId)
    expect(run.skipped.find((entry) => entry.key === 'SCHED-10')?.reason).toMatch(
      /uncommitted change/,
    )

    execFileSync('git', ['clean', '-fd'], { cwd: pathOf('SCHED-10') })
  })

  it('puts a conflicted dependent back instead of leaving a rebase in progress', async () => {
    commit(pathOf('SCHED-11'), 'fight.ts', 'export const who = "dependent"\n', 'F: fight')
    commit(pathOf('SCHED-1'), 'fight.ts', 'export const who = "base"\n', 'A: fight')
    const tip = git(pathOf('SCHED-11'), 'rev-parse', 'HEAD')

    const run = await autoRebaseProject(projectId)

    expect(run.aborted.map((entry) => entry.key)).toContain('SCHED-11')
    expect(run.aborted.find((entry) => entry.key === 'SCHED-11')?.conflicted).toContain('fight.ts')
    // Nobody asked for this rebase, so the branch is exactly where it was and nothing is half-done.
    expect(git(pathOf('SCHED-11'), 'rev-parse', 'HEAD')).toBe(tip)
    expect(await statusOf('SCHED-11')).toMatchObject({ refusal: null })
    expect(readFileSync(join(pathOf('SCHED-11'), 'fight.ts'), 'utf8')).toContain('"dependent"')
    expect(fighter).toBe(tickets['SCHED-11'])
  })
})

describe('stacked pull requests', () => {
  it('aims a dependent’s PR at its base branch, and a plain one at develop', async () => {
    // The intended base is computed without touching the network, which is the part worth pinning:
    // a stack whose PRs all point at develop shows every ancestor's commits in every review.
    const dependent = await prStateOf(tickets['SCHED-10'] ?? '')
    expect(dependent.intendedBase).toBe('feature/SCHED-1-feed-client')

    const plain = await prStateOf(tickets['SCHED-4'] ?? '')
    expect(plain.intendedBase).toBe('develop')
  })

  it('reports a missing or signed-out gh as a sentence, not a crash', async () => {
    // Whether `gh` is installed on the machine running the suite is not this test's business; what
    // matters is that both answers are survivable and neither throws.
    const state = await prStateOf(tickets['SCHED-10'] ?? '')
    expect(typeof state.available).toBe('boolean')
    if (!state.available) expect(state.error).toMatch(/gh/)
    expect(state.pushed).toBe(false)
  })
})
