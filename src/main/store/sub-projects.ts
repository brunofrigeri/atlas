import type { SubProject, SubProjectStatus, SubProjectSummary } from '@shared/types'
import { openDb } from '../db'
import { LIVE_SESSION_STATES, newId, now, usage, type UsageRow } from './rows'

interface SubProjectRow {
  id: string
  project_id: string
  key: string | null
  title: string
  slug: string
  status: SubProjectStatus
  created_at: string
  updated_at: string
}

function toSubProject(row: SubProjectRow): SubProject {
  return {
    id: row.id,
    projectId: row.project_id,
    key: row.key,
    title: row.title,
    slug: row.slug,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/** 2–4 kebab words, which is what the branch template expects and what reads well in a path. */
export function slugify(title: string, words = 4): string {
  const slug = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .split(/[\s-]+/)
    .filter(Boolean)
    .slice(0, words)
    .join('-')
  return slug || 'untitled'
}

/** Appends `-2`, `-3`… until the slug is free within the project. */
function uniqueSlug(projectId: string, base: string): string {
  const taken = openDb()
    .prepare('SELECT slug FROM sub_projects WHERE project_id = ?')
    .all(projectId) as Array<{ slug: string }>
  const used = new Set(taken.map((row) => row.slug))
  if (!used.has(base)) return base
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`
    if (!used.has(candidate)) return candidate
  }
}

export function getSubProject(id: string): SubProject | null {
  const row = openDb().prepare('SELECT * FROM sub_projects WHERE id = ?').get(id) as
    | SubProjectRow
    | undefined
  return row ? toSubProject(row) : null
}

export function requireSubProject(id: string): SubProject {
  const subProject = getSubProject(id)
  if (!subProject) throw new Error(`no sub-project ${id}`)
  return subProject
}

export function insertSubProject(input: {
  projectId: string
  title: string
  key?: string | null
}): SubProject {
  const timestamp = now()
  const subProject: SubProject = {
    id: newId(),
    projectId: input.projectId,
    key: input.key?.trim() || null,
    title: input.title.trim(),
    slug: uniqueSlug(input.projectId, slugify(input.key?.trim() || input.title)),
    status: 'not_started',
    createdAt: timestamp,
    updatedAt: timestamp,
  }

  openDb()
    .prepare(
      `INSERT INTO sub_projects (id, project_id, key, title, slug, status, created_at, updated_at)
       VALUES (@id, @projectId, @key, @title, @slug, @status, @createdAt, @updatedAt)`,
    )
    .run(subProject)

  return subProject
}

export function updateSubProject(
  id: string,
  patch: { title?: string; status?: SubProjectStatus; key?: string | null },
): SubProject {
  const sets: string[] = []
  if (patch.title !== undefined) sets.push('title = @title')
  if (patch.status !== undefined) sets.push('status = @status')
  if (patch.key !== undefined) sets.push('key = @key')
  if (sets.length > 0) {
    openDb()
      .prepare(`UPDATE sub_projects SET ${sets.join(', ')}, updated_at = @updatedAt WHERE id = @id`)
      .run({ ...patch, id, updatedAt: now() })
  }
  return requireSubProject(id)
}

export function deleteSubProject(id: string): void {
  // Tickets survive: `sub_project_id` is ON DELETE SET NULL, so they become one-off tickets rather
  // than disappearing with their worktrees still on disk.
  openDb().prepare('DELETE FROM sub_projects WHERE id = ?').run(id)
}

type SummaryRow = SubProjectRow &
  UsageRow & {
    ticket_count: number
    done_ticket_count: number
    live_session_count: number
    held_worktree_count: number
    base_branches: string | null
    base_ticket_count: number
  }

export function listSubProjectSummaries(projectId: string): SubProjectSummary[] {
  const rows = openDb()
    .prepare(
      `SELECT sp.*,
         (SELECT COUNT(*) FROM tickets t WHERE t.sub_project_id = sp.id)            AS ticket_count,
         (SELECT COUNT(*) FROM tickets t WHERE t.sub_project_id = sp.id
            AND t.status = 'done')                                                 AS done_ticket_count,
         (SELECT COUNT(*) FROM sessions s JOIN tickets t ON t.id = s.ticket_id
            WHERE t.sub_project_id = sp.id AND s.state IN ${LIVE_SESSION_STATES})   AS live_session_count,
         (SELECT COUNT(*) FROM worktrees w JOIN tickets t ON t.id = w.ticket_id
            WHERE t.sub_project_id = sp.id AND w.state = 'held')                   AS held_worktree_count,
         (SELECT GROUP_CONCAT(DISTINCT t.base_branch) FROM tickets t
            WHERE t.sub_project_id = sp.id AND t.base_type = 'branch')              AS base_branches,
         (SELECT COUNT(*) FROM tickets t WHERE t.sub_project_id = sp.id
            AND t.base_type = 'ticket')                                            AS base_ticket_count,
         (SELECT COALESCE(SUM(u.input_tokens), 0) FROM sessions s
            JOIN tickets t ON t.id = s.ticket_id JOIN session_usage u ON u.session_id = s.id
            WHERE t.sub_project_id = sp.id)                                        AS input_tokens,
         (SELECT COALESCE(SUM(u.output_tokens), 0) FROM sessions s
            JOIN tickets t ON t.id = s.ticket_id JOIN session_usage u ON u.session_id = s.id
            WHERE t.sub_project_id = sp.id)                                        AS output_tokens,
         (SELECT COALESCE(SUM(u.cache_write_tokens), 0) FROM sessions s
            JOIN tickets t ON t.id = s.ticket_id JOIN session_usage u ON u.session_id = s.id
            WHERE t.sub_project_id = sp.id)                                        AS cache_write_tokens,
         (SELECT COALESCE(SUM(u.cache_read_tokens), 0) FROM sessions s
            JOIN tickets t ON t.id = s.ticket_id JOIN session_usage u ON u.session_id = s.id
            WHERE t.sub_project_id = sp.id)                                        AS cache_read_tokens,
         (SELECT COALESCE(SUM(u.total_cost_usd), 0) FROM sessions s
            JOIN tickets t ON t.id = s.ticket_id JOIN session_usage u ON u.session_id = s.id
            WHERE t.sub_project_id = sp.id)                                        AS total_cost_usd,
         (SELECT COUNT(*) FROM sessions s JOIN tickets t ON t.id = s.ticket_id
            WHERE t.sub_project_id = sp.id)                                        AS session_count
       FROM sub_projects sp
       WHERE sp.project_id = ?
       ORDER BY sp.created_at DESC`,
    )
    .all(projectId) as SummaryRow[]

  return rows.map((row) => ({
    ...toSubProject(row),
    ticketCount: row.ticket_count,
    doneTicketCount: row.done_ticket_count,
    liveSessionCount: row.live_session_count,
    heldWorktreeCount: row.held_worktree_count,
    usage: usage(row),
    baseLabel: baseLabel(row),
  }))
}

/** "3 branches off develop", "5 branches off a base ticket", "no branches yet". */
function baseLabel(row: SummaryRow): string | null {
  if (row.ticket_count === 0) return null
  if (row.base_ticket_count > 0) return `${row.ticket_count} branches, stacked`
  const branches = (row.base_branches ?? '').split(',').filter(Boolean)
  if (branches.length === 1) return `${row.ticket_count} branches off ${branches[0]}`
  if (branches.length > 1) return `${row.ticket_count} branches off ${branches.length} bases`
  return `${row.ticket_count} branches`
}
