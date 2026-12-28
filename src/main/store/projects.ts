import { basename } from 'node:path'
import type { Project, ProjectSummary } from '@shared/types'
import { openDb } from '../db'
import { LIVE_SESSION_STATES, newId, now, usage, type UsageRow } from './rows'

interface ProjectRow {
  id: string
  name: string
  root: string
  default_branch: string
  remote: string
  worktree_dir: string
  branch_prefix: string
  created_at: string
  last_opened_at: string | null
}

function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    root: row.root,
    defaultBranch: row.default_branch,
    remote: row.remote,
    worktreeDir: row.worktree_dir,
    branchPrefix: row.branch_prefix,
    createdAt: row.created_at,
    lastOpenedAt: row.last_opened_at,
  }
}

export function getProject(id: string): Project | null {
  const row = openDb().prepare('SELECT * FROM projects WHERE id = ?').get(id) as
    | ProjectRow
    | undefined
  return row ? toProject(row) : null
}

export function getProjectByRoot(root: string): Project | null {
  const row = openDb().prepare('SELECT * FROM projects WHERE root = ?').get(root) as
    | ProjectRow
    | undefined
  return row ? toProject(row) : null
}

export function requireProject(id: string): Project {
  const project = getProject(id)
  if (!project) throw new Error(`no project ${id}`)
  return project
}

export function insertProject(input: {
  root: string
  name?: string
  defaultBranch: string
  remote: string
  worktreeDir: string
  branchPrefix: string
}): Project {
  const project: Project = {
    id: newId(),
    name: input.name ?? basename(input.root),
    root: input.root,
    defaultBranch: input.defaultBranch,
    remote: input.remote,
    worktreeDir: input.worktreeDir,
    branchPrefix: input.branchPrefix,
    createdAt: now(),
    lastOpenedAt: null,
  }

  openDb()
    .prepare(
      `INSERT INTO projects
         (id, name, root, default_branch, remote, worktree_dir, branch_prefix, created_at)
       VALUES (@id, @name, @root, @defaultBranch, @remote, @worktreeDir, @branchPrefix, @createdAt)`,
    )
    .run(project)

  return project
}

export function updateProject(
  id: string,
  patch: Partial<Pick<Project, 'name' | 'defaultBranch' | 'remote' | 'worktreeDir' | 'branchPrefix'>>,
): Project {
  const columns: Record<keyof typeof patch, string> = {
    name: 'name',
    defaultBranch: 'default_branch',
    remote: 'remote',
    worktreeDir: 'worktree_dir',
    branchPrefix: 'branch_prefix',
  }
  const sets = Object.keys(patch)
    .filter((key): key is keyof typeof patch => patch[key as keyof typeof patch] !== undefined)
    .map((key) => `${columns[key]} = @${key}`)

  if (sets.length > 0) {
    openDb()
      .prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = @id`)
      .run({ ...patch, id })
  }
  return requireProject(id)
}

export function touchProject(id: string): void {
  openDb().prepare('UPDATE projects SET last_opened_at = ? WHERE id = ?').run(now(), id)
}

/** Forgets the project. Never touches disk — the repo and its worktrees stay exactly as they are. */
export function deleteProject(id: string): void {
  openDb().prepare('DELETE FROM projects WHERE id = ?').run(id)
}

type SummaryRow = ProjectRow &
  UsageRow & {
    sub_project_count: number
    active_sub_project_count: number
    ticket_count: number
    live_session_count: number
    held_worktree_count: number
    last_activity_at: string | null
  }

/**
 * Just the ids and roots. The context index and the file watchers need nothing else, and the
 * summary query below is five correlated sub-selects they would pay for and throw away.
 */
export function listProjectRoots(): { id: string; root: string }[] {
  return openDb().prepare('SELECT id, root FROM projects ORDER BY created_at').all() as {
    id: string
    root: string
  }[]
}

/**
 * The Projects screen in one query. The counts are correlated sub-selects rather than joins: five
 * joins over one-to-many tables multiply each other's rows, and the usage sums come out wrong in a
 * way that looks plausible.
 */
export function listProjectSummaries(): ProjectSummary[] {
  const rows = openDb()
    .prepare(
      `SELECT p.*,
         (SELECT COUNT(*) FROM sub_projects sp WHERE sp.project_id = p.id)         AS sub_project_count,
         (SELECT COUNT(*) FROM sub_projects sp WHERE sp.project_id = p.id
            AND sp.status = 'wip')                                                AS active_sub_project_count,
         (SELECT COUNT(*) FROM tickets t WHERE t.project_id = p.id)                AS ticket_count,
         (SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.id
            AND s.state IN ${LIVE_SESSION_STATES})                                AS live_session_count,
         (SELECT COUNT(*) FROM worktrees w WHERE w.project_id = p.id
            AND w.state = 'held')                                                 AS held_worktree_count,
         (SELECT MAX(s.last_activity_at) FROM sessions s WHERE s.project_id = p.id) AS last_activity_at,
         (SELECT COALESCE(SUM(u.input_tokens), 0) FROM sessions s
            JOIN session_usage u ON u.session_id = s.id WHERE s.project_id = p.id)  AS input_tokens,
         (SELECT COALESCE(SUM(u.output_tokens), 0) FROM sessions s
            JOIN session_usage u ON u.session_id = s.id WHERE s.project_id = p.id)  AS output_tokens,
         (SELECT COALESCE(SUM(u.cache_write_tokens), 0) FROM sessions s
            JOIN session_usage u ON u.session_id = s.id WHERE s.project_id = p.id)  AS cache_write_tokens,
         (SELECT COALESCE(SUM(u.cache_read_tokens), 0) FROM sessions s
            JOIN session_usage u ON u.session_id = s.id WHERE s.project_id = p.id)  AS cache_read_tokens,
         (SELECT COALESCE(SUM(u.total_cost_usd), 0) FROM sessions s
            JOIN session_usage u ON u.session_id = s.id WHERE s.project_id = p.id)  AS total_cost_usd,
         (SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.id)                AS session_count
       FROM projects p
       ORDER BY p.name COLLATE NOCASE`,
    )
    .all() as SummaryRow[]

  return rows.map(toSummary)
}

/**
 * One project's summary, from the same query.
 *
 * The project screen used to add up its sub-projects and one-off tickets instead, which quietly
 * left out the project's own sessions: a project whose work happened in project sessions showed
 * `Tokens —  Spend —` while the Projects list, reading this, showed what it had really cost. Two
 * totals for the same thing, and the more detailed screen was the wrong one.
 */
export function getProjectSummary(id: string): ProjectSummary | null {
  return listProjectSummaries().find((project) => project.id === id) ?? null
}

function toSummary(row: SummaryRow): ProjectSummary {
  return {
    ...toProject(row),
    subProjectCount: row.sub_project_count,
    activeSubProjectCount: row.active_sub_project_count,
    ticketCount: row.ticket_count,
    liveSessionCount: row.live_session_count,
    heldWorktreeCount: row.held_worktree_count,
    usage: usage(row),
    lastActivityAt: row.last_activity_at,
  }
}
