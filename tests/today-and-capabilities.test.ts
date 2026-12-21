import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PullRequestRecord } from '../src/shared/types'

/**
 * M5's two data screens, against a real repository and a real database.
 *
 * What is worth testing here is what the screens *claim*: that Today only reports changes against a
 * recorded "last seen", that a project with nothing happening is quiet rather than absent, that the
 * resume row carries the last assistant message, and that a capability's run count comes from the
 * event stream rather than a counter someone has to maintain.
 */

const home = mkdtempSync(join(tmpdir(), 'atlas-home-m5-'))
process.env.ATLAS_HOME = home

const { addProject, createTicket } = await import('../src/main/project-service')
const { todayOverview, readLastSeen, writeLastSeen } = await import('../src/main/today-service')
const { listCapabilities, capabilityDetail, bodyOf, writeCapability } = await import(
  '../src/main/capabilities'
)
const { filterItems, subsequenceScore } = await import('../src/shared/palette-filter')
const { insertSession, appendTranscript, updateSession } = await import(
  '../src/main/store/sessions'
)
const { closeDb } = await import('../src/main/db')
const { replacePullRequests } = await import('../src/main/store/pull-requests')
const { getTicket } = await import('../src/main/store/tickets')
const { refreshTicketStatuses, setProjectConfig } = await import('../src/main/project-service')
const { projectConfig } = await import('../src/main/worktree-service')
const { requireProject } = await import('../src/main/store/projects')

let root = ''
let projectId = ''
let ticketId = ''
let branch = ''

beforeAll(async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'atlas-m5-')))
  const remote = join(workspace, 'remote.git')
  root = join(workspace, 'checkout')

  execFileSync('git', ['init', '--bare', '--initial-branch=develop', remote])
  execFileSync('git', ['clone', remote, root])
  for (const [key, value] of [
    ['user.email', 'test@atlas.local'],
    ['user.name', 'atlas test'],
    ['commit.gpgsign', 'false'],
  ]) {
    execFileSync('git', ['config', key as string, value as string], { cwd: root })
  }

  // An agent and a skill in the repo, plus a tracked agent we then modify — the override callout
  // is about exactly that case.
  mkdirSync(join(root, '.claude', 'agents'), { recursive: true })
  writeFileSync(
    join(root, '.claude', 'agents', 'planner.md'),
    '---\nname: planner\ndescription: Plans the work\nmodel: opus\n---\n\nPlan carefully.\n',
  )
  mkdirSync(join(root, '.claude', 'skills', 'house-style'), { recursive: true })
  writeFileSync(
    join(root, '.claude', 'skills', 'house-style', 'SKILL.md'),
    '---\nname: house-style\ndescription: Applies the house style\n---\n\nBody.\n',
  )
  writeFileSync(join(root, 'README.md'), '# fixture\n')
  execFileSync('git', ['add', '-A'], { cwd: root })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root })
  execFileSync('git', ['push', '-u', 'origin', 'develop'], { cwd: root })

  projectId = (await addProject({ root })).id
  const ticket = await createTicket({
    projectId,
    subProjectId: null,
    key: 'SCHED-1',
    title: 'Feed client',
    baseType: 'branch',
    createWorktree: false,
  })
  ticketId = ticket.id
  branch = ticket.branch
})

afterAll(() => closeDb())

describe('Today', () => {
  it('reports no changes at all before anything has been seen', async () => {
    // A first run: everything is new, and "47 things changed" on first launch is noise.
    const overview = await todayOverview()
    expect(overview.lastSeenAt).toBeNull()
    expect(overview.daysSince).toBeNull()
    expect(overview.blocks.every((block) => block.changed.length === 0)).toBe(true)
  })

  it('treats a project with nothing happening as quiet, not as absent', async () => {
    const overview = await todayOverview()
    const block = overview.blocks.find((entry) => entry.projectId === projectId)
    expect(block).toBeDefined()
    expect(block?.quiet).toBe(true)
  })

  it('carries the last assistant message and how the session stopped', async () => {
    const session = insertSession({
      projectId,
      ticketId: null,
      targetKind: 'project',
      cwd: root,
      title: 'reading the repo',
      permissionMode: 'plan',
    })
    appendTranscript(session.id, { kind: 'user', text: 'what does the feed client do?' })
    appendTranscript(session.id, { kind: 'assistant', text: 'It pages the manifest, then the bodies.' })
    appendTranscript(session.id, { kind: 'assistant', text: 'I stopped before the adapter.' })
    updateSession(session.id, { state: 'interrupted' })

    const overview = await todayOverview()
    const block = overview.blocks.find((entry) => entry.projectId === projectId)
    const point = block?.resume.find((entry) => entry.sessionId === session.id)

    // The *last* assistant message, not the first: that is what restores context.
    expect(point?.lastMessage).toBe('I stopped before the adapter.')
    expect(point?.stop).toBe('interrupted')
    // A project session has no worktree of its own, so "nothing lost" is unanswerable rather than
    // a reassuring true.
    expect(point?.worktreeClean).toBeNull()
    expect(point?.to).toContain(`session=${session.id}`)
    expect(block?.quiet).toBe(false)
  })

  it('measures "changed while you were away" from the recorded last-seen', async () => {
    writeLastSeen('2020-01-01T00:00:00.000Z')
    expect(readLastSeen()).toBe('2020-01-01T00:00:00.000Z')

    const overview = await todayOverview()
    expect(overview.daysSince).toBeGreaterThan(1000)

    // Nothing has been written to the context index in this fixture, so there is still nothing to
    // report — the window is open, the list is honestly empty.
    const block = overview.blocks.find((entry) => entry.projectId === projectId)
    expect(block?.changed).toEqual([])
  })
})

describe('agents & skills', () => {
  it('lists what is on disk, with the project as the source', () => {
    const capabilities = listCapabilities(projectId)
    const planner = capabilities.find((entry) => entry.name === 'planner')
    expect(planner?.kind).toBe('agent')
    expect(planner?.source).toBe('project')
    expect(planner?.description).toBe('Plans the work')
    expect(planner?.model).toBe('opus')
    // Unused stays listed (SPEC §11), with the numbers that say so.
    expect(planner?.runs).toBe(0)
    expect(planner?.lastUsedAt).toBeNull()
  })

  it('counts an agent run from the session that chose it', async () => {
    const session = insertSession({
      projectId,
      ticketId: null,
      targetKind: 'project',
      cwd: root,
      title: 'planning',
      role: 'planner',
      permissionMode: 'plan',
    })
    expect(session.role).toBe('planner')

    const planner = listCapabilities(projectId).find((entry) => entry.name === 'planner')
    expect(planner?.runs).toBe(1)
    expect(planner?.runsThisWeek).toBe(1)

    const detail = await capabilityDetail(projectId, 'agent', 'planner')
    expect(detail?.recentRuns[0]?.title).toBe('planning')
  })

  it('counts a skill run from the Skill tool call in the transcript', async () => {
    const session = insertSession({
      projectId,
      ticketId: null,
      targetKind: 'project',
      cwd: root,
      permissionMode: 'plan',
    })
    appendTranscript(session.id, {
      kind: 'tool',
      toolUseId: 'tool-1',
      name: 'Skill',
      summary: 'house-style',
      input: { skill: 'house-style' },
      state: 'ok',
    })

    // Read out of the transcript, which is already the record of what happened — a counter kept
    // alongside it is a counter that can disagree with it.
    const skill = listCapabilities(projectId).find((entry) => entry.name === 'house-style')
    expect(skill?.runs).toBe(1)
    expect(skill?.lastUsedAt).not.toBeNull()
  })

  it('separates the frontmatter from the body', () => {
    expect(bodyOf('---\nname: x\n---\n\nThe body.\n')).toBe('The body.\n')
    // No frontmatter at all is still a file with a body.
    expect(bodyOf('Just text.')).toBe('Just text.')
  })

  it('calls out a tracked file that has been modified locally', async () => {
    writeFileSync(
      join(root, '.claude', 'agents', 'planner.md'),
      '---\nname: planner\ndescription: Plans the work\nmodel: opus\n---\n\nPlan very carefully.\n',
    )
    const detail = await capabilityDetail(projectId, 'agent', 'planner')
    expect(detail?.override.gitState).toBe('modified')
    expect(detail?.override.diff).toContain('Plan very carefully')
  })

  it('refuses a save whose frontmatter would make the file unresolvable', async () => {
    await expect(
      writeCapability(projectId, 'agent', 'planner', 'no frontmatter here'),
    ).rejects.toThrow(/frontmatter/)
    await expect(
      writeCapability(projectId, 'agent', 'planner', '---\nname: planner\n---\n\nBody.\n'),
    ).rejects.toThrow(/description/)
  })
})

describe('the command palette', () => {
  const items = [
    { id: '1', label: 'Agenda grid geometry', detail: 'chronos · interrupted', group: 'Resume' },
    { id: '2', label: 'Projects', detail: '/projects', group: 'Go to' },
    { id: '3', label: 'Refresh pull requests — chronos', detail: 'asks gh now', group: 'Commands' },
  ]

  it('matches a subsequence, not just a substring', () => {
    // `agd` is how someone types "Agenda grid" in a hurry.
    expect(filterItems(items, 'agd').map((item) => item.id)).toEqual(['1'])
    expect(subsequenceScore('agenda grid', 'agd')).not.toBeNull()
    expect(subsequenceScore('agenda grid', 'zz')).toBeNull()
  })

  it('searches the detail line too, and ranks the tight match first', () => {
    // `gh` appears adjacently in "asks gh now" and scattered across "aGenda grid … cHronos". Both
    // are subsequence matches; only one is what the typist meant.
    expect(filterItems(items, 'gh')[0]?.id).toBe('3')
  })

  it('keeps the build order when the query is empty', () => {
    expect(filterItems(items, '  ').map((item) => item.id)).toEqual(['1', '2', '3'])
  })

  it('prefers the tighter match', () => {
    const tie = [
      { id: 'far', label: 'p r o j e c t s', detail: '', group: '' },
      { id: 'near', label: 'projects', detail: '', group: '' },
    ]
    expect(filterItems(tie, 'projects')[0]?.id).toBe('near')
  })
})

describe('sub-ticket status from the PR cache', () => {
  // The facts the poller caches have to reach the derivation, or three of SPEC §4's six states are
  // unreachable no matter what GitHub says.
  function pr(overrides: Partial<PullRequestRecord>): PullRequestRecord {
    return prFor(projectId, branch, overrides)
  }

  it('reads in_review off an open PR on the ticket branch', async () => {
    replacePullRequests(projectId, [pr({})])
    await refreshTicketStatuses(projectId)
    expect(getTicket(ticketId)?.status).toBe('in_review')
  })

  it('reads blocked off a changes-requested PR', async () => {
    replacePullRequests(projectId, [pr({ reviewDecision: 'CHANGES_REQUESTED' })])
    await refreshTicketStatuses(projectId)
    expect(getTicket(ticketId)?.status).toBe('blocked')
  })

  it('lets the current open PR win over an older merged one on the same branch', async () => {
    // A branch reused after a merge: the stale row must not drag the ticket back to done.
    replacePullRequests(projectId, [
      pr({ number: 1, state: 'MERGED', updatedAt: '2026-01-01T00:00:00.000Z', mergedAt: '2026-01-01T00:00:00.000Z' }),
      pr({ number: 2, state: 'OPEN', updatedAt: '2026-06-01T00:00:00.000Z' }),
    ])
    await refreshTicketStatuses(projectId)
    expect(getTicket(ticketId)?.status).toBe('in_review')
  })
})

describe('the facts that cost a subprocess', () => {
  it('reads qa off a branch that has reached the QA branch', async () => {
    // The fixture repo has no `staging`, so the project was configured without one: the check must
    // not fire at all, and a merged-to-staging branch still reads in_review.
    const config = projectConfig(requireProject(projectId).root)
    expect(config.qaBranch).toBe('')

    // The ticket was created without a worktree, so its branch does not exist yet: give it a
    // commit, then merge that into a fresh `staging`.
    execFileSync('git', ['checkout', '-b', branch], { cwd: root })
    writeFileSync(join(root, 'feed.ts'), 'export const feed = 1\n')
    execFileSync('git', ['add', '-A'], { cwd: root })
    execFileSync('git', ['commit', '-m', 'feed client'], { cwd: root })
    execFileSync('git', ['checkout', 'develop'], { cwd: root })
    execFileSync('git', ['checkout', '-b', 'staging'], { cwd: root })
    execFileSync('git', ['merge', '--no-ff', '--no-edit', branch], { cwd: root })
    execFileSync('git', ['push', '-u', 'origin', 'staging'], { cwd: root })
    execFileSync('git', ['checkout', 'develop'], { cwd: root })

    replacePullRequests(projectId, [prFor(projectId, branch, {})])
    await refreshTicketStatuses(projectId)
    expect(getTicket(ticketId)?.status).toBe('in_review')

    // Now the repo says it has one. `qa` outranks an open PR: the branch is past review.
    setProjectConfig(projectId, { ...config, qaBranch: 'staging' })
    await refreshTicketStatuses(projectId)
    expect(getTicket(ticketId)?.status).toBe('qa')
  })

  it('keeps done ahead of qa once the PR has merged', async () => {
    replacePullRequests(projectId, [
      prFor(projectId, branch, { state: 'MERGED', mergedAt: new Date().toISOString() }),
    ])
    await refreshTicketStatuses(projectId)
    expect(getTicket(ticketId)?.status).toBe('done')
  })
})

function prFor(
  projectId: string,
  branch: string,
  overrides: Partial<PullRequestRecord>,
): PullRequestRecord {
  const now = new Date().toISOString()
  return {
    projectId,
    number: 1,
    url: 'https://github.com/x/y/pull/1',
    title: 'Feed client',
    state: 'OPEN',
    isDraft: false,
    author: 'someone',
    baseRefName: 'develop',
    headRefName: branch,
    reviewDecision: '',
    reviewRequestedFromMe: false,
    mine: true,
    reviewedByMe: false,
    createdAt: now,
    updatedAt: now,
    mergedAt: null,
    fetchedAt: now,
    ...overrides,
  }
}
