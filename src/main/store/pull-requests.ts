import type { PrReview, PullRequestRecord } from '@shared/types'
import { openDb } from '../db'
import { bool, newId, now } from './rows'

/**
 * The pull-request cache and the review log (SPEC §9).
 *
 * `pull_requests` is derived from GitHub and disposable. `pr_reviews` is not: it is the record of
 * what atlas actually ran, and the history the chooser's cost estimate is read from.
 */

interface PrRow {
  project_id: string
  number: number
  url: string
  title: string
  state: string
  is_draft: number
  author: string
  base_ref: string
  head_ref: string
  review_decision: string
  requested_me: number
  mine: number
  reviewed_by_me: number
  created_at: string
  updated_at: string
  merged_at: string | null
  fetched_at: string
}

function toRecord(row: PrRow): PullRequestRecord {
  return {
    projectId: row.project_id,
    number: row.number,
    url: row.url,
    title: row.title,
    state: row.state as PullRequestRecord['state'],
    isDraft: bool(row.is_draft),
    author: row.author,
    baseRefName: row.base_ref,
    headRefName: row.head_ref,
    reviewDecision: row.review_decision,
    reviewRequestedFromMe: bool(row.requested_me),
    mine: bool(row.mine),
    reviewedByMe: bool(row.reviewed_by_me),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    mergedAt: row.merged_at,
    fetchedAt: row.fetched_at,
  }
}

/**
 * Replaces a project's open pull requests with what the poll found, keeping merged ones.
 *
 * A PR that has vanished from the open list has been merged or closed, and leaving it in the queue
 * would show a row that no longer exists — the single most annoying thing a cached queue does. The
 * merged rows are kept because they are what the 7-day count is counted from.
 */
export function replacePullRequests(projectId: string, prs: PullRequestRecord[]): void {
  const db = openDb()
  const upsert = db.prepare(
    `INSERT INTO pull_requests
       (project_id, number, url, title, state, is_draft, author, base_ref, head_ref,
        review_decision, requested_me, mine, reviewed_by_me, created_at, updated_at, merged_at,
        fetched_at)
     VALUES (@projectId, @number, @url, @title, @state, @isDraft, @author, @baseRef, @headRef,
             @reviewDecision, @requestedMe, @mine, @reviewedByMe, @createdAt, @updatedAt,
             @mergedAt, @fetchedAt)
     ON CONFLICT (project_id, number) DO UPDATE SET
       url = excluded.url, title = excluded.title, state = excluded.state,
       is_draft = excluded.is_draft, author = excluded.author, base_ref = excluded.base_ref,
       head_ref = excluded.head_ref, review_decision = excluded.review_decision,
       requested_me = excluded.requested_me, mine = excluded.mine,
       reviewed_by_me = excluded.reviewed_by_me, created_at = excluded.created_at,
       updated_at = excluded.updated_at, merged_at = excluded.merged_at,
       fetched_at = excluded.fetched_at`,
  )

  const run = db.transaction(() => {
    const seen = prs.map((pr) => pr.number)
    for (const pr of prs) {
      upsert.run({
        projectId: pr.projectId,
        number: pr.number,
        url: pr.url,
        title: pr.title,
        state: pr.state,
        isDraft: pr.isDraft ? 1 : 0,
        author: pr.author,
        baseRef: pr.baseRefName,
        headRef: pr.headRefName,
        reviewDecision: pr.reviewDecision,
        requestedMe: pr.reviewRequestedFromMe ? 1 : 0,
        mine: pr.mine ? 1 : 0,
        reviewedByMe: pr.reviewedByMe ? 1 : 0,
        createdAt: pr.createdAt,
        updatedAt: pr.updatedAt,
        mergedAt: pr.mergedAt,
        fetchedAt: pr.fetchedAt,
      })
    }
    // Open rows the poll did not mention are gone from GitHub's open list. `number` values are
    // integers from `gh`, interpolated here only because SQLite cannot parameterise a list.
    const kept = seen.length > 0 ? `AND number NOT IN (${seen.map(Number).join(',')})` : ''
    db.prepare(
      `DELETE FROM pull_requests WHERE project_id = ? AND state = 'OPEN' ${kept}`,
    ).run(projectId)
  })
  run()
}

export function listPullRequests(projectId: string): PullRequestRecord[] {
  return (
    openDb()
      .prepare('SELECT * FROM pull_requests WHERE project_id = ? ORDER BY number DESC')
      .all(projectId) as PrRow[]
  ).map(toRecord)
}

export function getPullRequest(projectId: string, number: number): PullRequestRecord | null {
  const row = openDb()
    .prepare('SELECT * FROM pull_requests WHERE project_id = ? AND number = ?')
    .get(projectId, number) as PrRow | undefined
  return row ? toRecord(row) : null
}

/** Open pull requests whose head is this branch — how a merged PR is noticed for `Mark done`. */
export function pullRequestsForBranch(projectId: string, branch: string): PullRequestRecord[] {
  return listPullRequests(projectId).filter((pr) => pr.headRefName === branch)
}

/* ------------------------------------------------------------- pr_reviews */

interface ReviewRow {
  id: string
  project_id: string
  number: number
  mode: 'skill' | 'interactive'
  skill: string | null
  session_id: string | null
  worktree_path: string
  findings_path: string
  state: 'running' | 'done' | 'failed'
  error: string | null
  started_at: string
  finished_at: string | null
}

function toReview(row: ReviewRow): PrReview {
  return {
    id: row.id,
    projectId: row.project_id,
    number: row.number,
    mode: row.mode,
    skill: row.skill,
    sessionId: row.session_id,
    worktreePath: row.worktree_path,
    findingsPath: row.findings_path,
    state: row.state,
    error: row.error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }
}

export function insertReview(input: {
  projectId: string
  number: number
  mode: 'skill' | 'interactive'
  skill: string | null
  sessionId: string | null
  worktreePath: string
  findingsPath: string
}): PrReview {
  const id = newId()
  openDb()
    .prepare(
      `INSERT INTO pr_reviews
         (id, project_id, number, mode, skill, session_id, worktree_path, findings_path,
          state, started_at)
       VALUES (@id, @projectId, @number, @mode, @skill, @sessionId, @worktreePath,
               @findingsPath, 'running', @startedAt)`,
    )
    .run({ ...input, id, startedAt: now() })
  return requireReview(id)
}

export function updateReview(
  id: string,
  patch: {
    sessionId?: string | null
    state?: PrReview['state']
    error?: string | null
    finishedAt?: string | null
  },
): PrReview {
  const sets: string[] = []
  if (patch.sessionId !== undefined) sets.push('session_id = @sessionId')
  if (patch.state !== undefined) sets.push('state = @state')
  if (patch.error !== undefined) sets.push('error = @error')
  if (patch.finishedAt !== undefined) sets.push('finished_at = @finishedAt')
  if (sets.length > 0) {
    openDb()
      .prepare(`UPDATE pr_reviews SET ${sets.join(', ')} WHERE id = @id`)
      .run({ ...patch, id })
  }
  return requireReview(id)
}

export function getReview(id: string): PrReview | null {
  const row = openDb().prepare('SELECT * FROM pr_reviews WHERE id = ?').get(id) as
    | ReviewRow
    | undefined
  return row ? toReview(row) : null
}

export function requireReview(id: string): PrReview {
  const review = getReview(id)
  if (!review) throw new Error(`no review ${id}`)
  return review
}

export function listReviews(projectId: string, number?: number): PrReview[] {
  const rows = (
    number === undefined
      ? openDb()
          .prepare('SELECT * FROM pr_reviews WHERE project_id = ? ORDER BY started_at DESC')
          .all(projectId)
      : openDb()
          .prepare(
            'SELECT * FROM pr_reviews WHERE project_id = ? AND number = ? ORDER BY started_at DESC',
          )
          .all(projectId, number)
  ) as ReviewRow[]
  return rows.map(toReview)
}

/**
 * What a skill's past review runs cost here, for the chooser's estimate.
 *
 * Read from `session_usage`, which is already accumulated from `result` messages (SPEC §10) — the
 * estimate is measured, not modelled, and a skill that has never run gets no number rather than a
 * made-up one.
 */
export function skillCostHistory(projectId: string): Map<string, { runs: number; meanUsd: number }> {
  const rows = openDb()
    .prepare(
      `SELECT r.skill AS skill, COUNT(*) AS runs, AVG(u.total_cost_usd) AS mean
         FROM pr_reviews r
         JOIN session_usage u ON u.session_id = r.session_id
        WHERE r.project_id = ? AND r.skill IS NOT NULL AND u.total_cost_usd > 0
        GROUP BY r.skill`,
    )
    .all(projectId) as { skill: string; runs: number; mean: number }[]

  const out = new Map<string, { runs: number; meanUsd: number }>()
  for (const row of rows) out.set(row.skill, { runs: row.runs, meanUsd: row.mean })
  return out
}
