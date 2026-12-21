import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PullRequestRecord } from '../src/shared/types'
import type { RawPullRequest } from '../src/main/gh'

/**
 * M4.5's definition of done, minus the network: which group a pull request lands in, what the two
 * numbers count, and what the review chooser offers.
 *
 * Nothing here calls `gh` or a model. The bucketing is pure by design — it is the part worth
 * testing exhaustively, and the part a network call would have made untestable.
 */

const home = mkdtempSync(join(tmpdir(), 'atlas-home-prs-'))
process.env.ATLAS_HOME = home

const { bucketOf, countMine, groupPullRequests, toRecord } = await import(
  '../src/main/review-queue'
)
const { addProject } = await import('../src/main/project-service')
const { listPullRequests, replacePullRequests } = await import('../src/main/store/pull-requests')
const { reviewChoices, findingsRelPath } = await import('../src/main/pr-review-service')
const { listSkills } = await import('../src/main/agent/skills')
const { readConfig, writeConfig } = await import('../src/main/project-config')
const { closeDb } = await import('../src/main/db')

const FETCHED = '2026-12-21T12:00:00.000Z'

/** A raw `gh pr list` row, with only the fields a case cares about spelled out. */
function raw(overrides: Partial<RawPullRequest> & { number: number }): RawPullRequest {
  return {
    url: `https://github.com/acme/app/pull/${overrides.number}`,
    title: `PR #${overrides.number}`,
    state: 'OPEN',
    isDraft: false,
    author: { login: 'someone-else' },
    baseRefName: 'develop',
    headRefName: `feature/pr-${overrides.number}`,
    reviewDecision: '',
    reviewRequests: [],
    reviews: [],
    createdAt: '2026-12-20T09:00:00.000Z',
    updatedAt: '2026-12-20T09:00:00.000Z',
    mergedAt: null,
    ...overrides,
  }
}

function record(overrides: Partial<RawPullRequest> & { number: number }): PullRequestRecord {
  return toRecord('project-1', raw(overrides), 'me', FETCHED)
}

let root = ''
let projectId = ''

beforeAll(async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'atlas-prs-')))
  root = join(workspace, 'checkout')
  mkdirSync(root, { recursive: true })
  execFileSync('git', ['init', '--initial-branch=develop', root])
  writeFileSync(join(root, 'README.md'), '# fixture\n')
  execFileSync('git', ['add', '-A'], { cwd: root })
  execFileSync('git', ['-c', 'user.email=t@a.local', '-c', 'user.name=t', 'commit', '-m', 'init'], {
    cwd: root,
  })

  // Two skills on disk, so the chooser has something real to read.
  for (const name of ['code-review', 'house-style']) {
    mkdirSync(join(root, '.claude', 'skills', name), { recursive: true })
    writeFileSync(
      join(root, '.claude', 'skills', name, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name} does a thing\n---\n\nBody.\n`,
    )
  }

  projectId = (await addProject({ root })).id
})

afterAll(() => closeDb())

describe('reading gh output', () => {
  it('resolves "mine" and "requested from me" against the login, not the renderer', () => {
    const mine = record({ number: 1, author: { login: 'me' } })
    expect(mine.mine).toBe(true)
    expect(mine.reviewRequestedFromMe).toBe(false)

    const asked = record({ number: 2, reviewRequests: [{ login: 'me' }] })
    expect(asked.mine).toBe(false)
    expect(asked.reviewRequestedFromMe).toBe(true)
  })

  it('does not treat a team request as a request on you', () => {
    // Being one of forty people on `@acme/mobile` is not the same as being asked by name.
    const team = record({ number: 3, reviewRequests: [{ slug: 'mobile', name: 'Mobile' }] })
    expect(team.reviewRequestedFromMe).toBe(false)
    expect(bucketOf(team)).toBe('other')
  })

  it('keeps an unknown state out of the queue rather than guessing OPEN', () => {
    expect(record({ number: 4, state: 'MERGED' }).state).toBe('MERGED')
    expect(record({ number: 5, state: 'CLOSED' }).state).toBe('CLOSED')
  })
})

describe('buckets', () => {
  it('puts a review requested from you first, above every other state', () => {
    const pr = record({
      number: 10,
      reviewRequests: [{ login: 'me' }],
      reviewDecision: 'CHANGES_REQUESTED',
    })
    expect(bucketOf(pr)).toBe('review_requested')
  })

  it('drops it once you have reviewed it', () => {
    const pr = record({
      number: 11,
      reviewRequests: [{ login: 'me' }],
      reviews: [{ author: { login: 'me' } }],
    })
    expect(bucketOf(pr)).toBe('other')
  })

  it('separates your own open PRs by what they are waiting for', () => {
    const author = { login: 'me' }
    expect(bucketOf(record({ number: 20, author }))).toBe('yours_unreviewed')
    expect(bucketOf(record({ number: 21, author, reviewDecision: 'CHANGES_REQUESTED' }))).toBe(
      'changes_requested',
    )
    expect(bucketOf(record({ number: 22, author, reviewDecision: 'APPROVED' }))).toBe('approved')
    expect(bucketOf(record({ number: 23, author, isDraft: true }))).toBe('draft')
  })

  it('leaves a merged PR out of every group', () => {
    const merged = record({ number: 30, author: { login: 'me' }, state: 'MERGED' })
    expect(bucketOf(merged)).toBe('other')
    expect(groupPullRequests([merged])).toEqual([])
  })

  it('groups in the SPEC’s order, newest first inside a group, and drops empty groups', () => {
    const author = { login: 'me' }
    const groups = groupPullRequests([
      record({ number: 40, author, reviewDecision: 'APPROVED' }),
      record({ number: 41, author, updatedAt: '2026-12-01T00:00:00.000Z' }),
      record({ number: 42, author, updatedAt: '2026-12-19T00:00:00.000Z' }),
      record({ number: 43, reviewRequests: [{ login: 'me' }] }),
    ])

    expect(groups.map((group) => group.bucket)).toEqual([
      'review_requested',
      'approved',
      'yours_unreviewed',
    ])
    expect(groups[2]?.prs.map((pr) => pr.number)).toEqual([42, 41])
    expect(groups[0]?.glyph).toBe('◉')
  })

  it('keeps other people’s PRs out of your queue unless asked for', () => {
    const theirs = record({ number: 50 })
    expect(groupPullRequests([theirs])).toEqual([])
    expect(groupPullRequests([theirs], { includeOther: true })).toHaveLength(1)
  })
})

describe('the two numbers', () => {
  const now = new Date('2026-12-21T12:00:00.000Z')
  const author = { login: 'me' }

  it('counts only mine, only inside the window', () => {
    const counts = countMine(
      'project-1',
      [
        record({ number: 60, author, createdAt: '2026-12-18T00:00:00.000Z' }),
        record({ number: 61, author, createdAt: '2026-11-01T00:00:00.000Z' }),
        record({ number: 62, createdAt: '2026-12-18T00:00:00.000Z' }),
        record({
          number: 63,
          author,
          state: 'MERGED',
          createdAt: '2026-12-01T00:00:00.000Z',
          mergedAt: '2026-12-19T00:00:00.000Z',
        }),
        record({
          number: 64,
          author,
          state: 'MERGED',
          createdAt: '2026-10-01T00:00:00.000Z',
          mergedAt: '2026-10-02T00:00:00.000Z',
        }),
      ],
      { now, available: true },
    )

    expect(counts.opened).toBe(1)
    expect(counts.merged).toBe(1)
    expect(counts.windowDays).toBe(7)
  })

  it('says unavailable rather than zero when gh cannot answer', () => {
    // `0 opened` is a claim about the week. An absent CLI makes no claim at all.
    const counts = countMine('project-1', [], { now, available: false })
    expect(counts.opened).toBeNull()
    expect(counts.merged).toBeNull()
    expect(counts.available).toBe(false)
  })
})

describe('the cache', () => {
  it('drops an open PR the poll no longer mentions, and keeps merged ones', () => {
    const author = { login: 'me' }
    replacePullRequests(projectId, [
      { ...record({ number: 70, author }), projectId },
      { ...record({ number: 71, author, state: 'MERGED', mergedAt: FETCHED }), projectId },
    ])
    expect(listPullRequests(projectId).map((pr) => pr.number)).toEqual([71, 70])

    // #70 was merged or closed between polls: it must not stay in the queue as a row that no
    // longer exists.
    replacePullRequests(projectId, [{ ...record({ number: 72, author }), projectId }])
    expect(listPullRequests(projectId).map((pr) => pr.number)).toEqual([72, 71])
  })
})

describe('the review chooser', () => {
  it('offers every skill on disk, project favourites first and preselected', () => {
    const config = readConfig(root)
    if (!config) throw new Error('no config')
    writeConfig(root, { ...config, reviewSkills: ['house-style'] })

    const choices = reviewChoices(projectId)
    const names = choices.map((choice) => choice.name)
    expect(names[0]).toBe('house-style')
    expect(names).toContain('code-review')
    expect(choices[0]?.isDefault).toBe(true)
  })

  it('gives no cost estimate for a skill that has never run here', () => {
    // An estimate invented from nothing is worse than admitting there is none.
    for (const choice of reviewChoices(projectId)) {
      expect(choice.estimateUsd).toBeNull()
      expect(choice.runs).toBe(0)
    }
  })

  it('reads skills from the project, by directory name', () => {
    const skills = listSkills(root).filter((skill) => skill.source === 'project')
    expect(skills.map((skill) => skill.name).sort()).toEqual(['code-review', 'house-style'])
  })

  it('writes findings to the path the SPEC names', () => {
    expect(findingsRelPath(412)).toBe('.plans/pr-412-review.md')
  })
})
