import type { Ticket, TicketStatus, TicketSummary } from '@shared/types'
import { openDb } from '../db'
import { LIVE_SESSION_STATES, newId, now, usage, type UsageRow } from './rows'
import { getWorktreeByTicket } from './worktrees'

export interface TicketRow {
  id: string
  project_id: string
  sub_project_id: string | null
  key: string
  title: string
  slug: string
  branch: string
  base_type: 'branch' | 'ticket'
  base_branch: string | null
  base_ticket_id: string | null
  base_sha_at_create: string | null
  status: TicketStatus
  status_override: TicketStatus | null
  status_overridden_at: string | null
  created_at: string
  updated_at: string
}

export function toTicket(row: TicketRow): Ticket {
  return {
    id: row.id,
    projectId: row.project_id,
    subProjectId: row.sub_project_id,
    key: row.key,
    title: row.title,
    slug: row.slug,
    branch: row.branch,
    baseType: row.base_type,
    baseBranch: row.base_branch,
    baseTicketId: row.base_ticket_id,
    baseShaAtCreate: row.base_sha_at_create,
    status: row.status,
    statusOverride: row.status_override,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * The branch name, from the project's template. Computed once at create time and then stored:
 * recomputing it later would rename a branch that already exists on disk and on the remote.
 */
export function renderBranch(
  template: string,
  parts: { prefix: string; key: string; slug: string },
): string {
  return template
    .replaceAll('{prefix}', parts.prefix)
    .replaceAll('{key}', parts.key)
    .replaceAll('{slug}', parts.slug)
    .replace(/-+$/, '')
}

export function getTicket(id: string): Ticket | null {
  const row = openDb().prepare('SELECT * FROM tickets WHERE id = ?').get(id) as
    | TicketRow
    | undefined
  return row ? toTicket(row) : null
}

/** By key within a project. Keys are unique per project in practice, not by constraint. */
export function getTicketByKey(projectId: string, key: string): Ticket | null {
  const row = openDb()
    .prepare('SELECT * FROM tickets WHERE project_id = ? AND key = ? ORDER BY created_at ASC LIMIT 1')
    .get(projectId, key) as TicketRow | undefined
  return row ? toTicket(row) : null
}

export function requireTicket(id: string): Ticket {
  const ticket = getTicket(id)
  if (!ticket) throw new Error(`no sub-ticket ${id}`)
  return ticket
}

export function insertTicket(input: {
  projectId: string
  subProjectId: string | null
  key: string
  title: string
  slug: string
  branch: string
  baseType: 'branch' | 'ticket'
  baseBranch: string | null
  baseTicketId: string | null
}): Ticket {
  const timestamp = now()
  const row = {
    id: newId(),
    ...input,
    status: 'not_started' as TicketStatus,
    createdAt: timestamp,
    updatedAt: timestamp,
  }

  openDb()
    .prepare(
      `INSERT INTO tickets
         (id, project_id, sub_project_id, key, title, slug, branch,
          base_type, base_branch, base_ticket_id, status, created_at, updated_at)
       VALUES (@id, @projectId, @subProjectId, @key, @title, @slug, @branch,
               @baseType, @baseBranch, @baseTicketId, @status, @createdAt, @updatedAt)`,
    )
    .run(row)

  return requireTicket(row.id)
}

export function updateTicket(
  id: string,
  patch: {
    title?: string
    subProjectId?: string | null
    baseShaAtCreate?: string | null
    /** Retargeting a dependent whose base has merged rewrites all three (SPEC §7). */
    baseType?: 'branch' | 'ticket'
    baseBranch?: string | null
    baseTicketId?: string | null
    status?: TicketStatus
    statusOverride?: TicketStatus | null
  },
): Ticket {
  const sets: string[] = []
  if (patch.title !== undefined) sets.push('title = @title')
  if (patch.subProjectId !== undefined) sets.push('sub_project_id = @subProjectId')
  if (patch.baseShaAtCreate !== undefined) sets.push('base_sha_at_create = @baseShaAtCreate')
  if (patch.baseType !== undefined) sets.push('base_type = @baseType')
  if (patch.baseBranch !== undefined) sets.push('base_branch = @baseBranch')
  if (patch.baseTicketId !== undefined) sets.push('base_ticket_id = @baseTicketId')
  if (patch.status !== undefined) sets.push('status = @status')
  if (patch.statusOverride !== undefined) {
    sets.push('status_override = @statusOverride', 'status_overridden_at = @overriddenAt')
  }

  if (sets.length > 0) {
    openDb()
      .prepare(`UPDATE tickets SET ${sets.join(', ')}, updated_at = @updatedAt WHERE id = @id`)
      .run({
        ...patch,
        id,
        updatedAt: now(),
        overriddenAt: patch.statusOverride ? now() : null,
      })
  }
  return requireTicket(id)
}

export function deleteTicket(id: string): void {
  openDb().prepare('DELETE FROM tickets WHERE id = ?').run(id)
}

type SummaryRow = TicketRow &
  UsageRow & {
    live_session_count: number
  }

function summarise(rows: SummaryRow[]): TicketSummary[] {
  return rows.map((row) => ({
    ...toTicket(row),
    worktree: getWorktreeByTicket(row.id),
    liveSessionCount: row.live_session_count,
    usage: usage(row),
  }))
}

const SUMMARY_SELECT = `
  SELECT t.*,
    (SELECT COUNT(*) FROM sessions s WHERE s.ticket_id = t.id
       AND s.state IN ${LIVE_SESSION_STATES})                                   AS live_session_count,
    (SELECT COALESCE(SUM(u.input_tokens), 0) FROM sessions s
       JOIN session_usage u ON u.session_id = s.id WHERE s.ticket_id = t.id)     AS input_tokens,
    (SELECT COALESCE(SUM(u.output_tokens), 0) FROM sessions s
       JOIN session_usage u ON u.session_id = s.id WHERE s.ticket_id = t.id)     AS output_tokens,
    (SELECT COALESCE(SUM(u.cache_write_tokens), 0) FROM sessions s
       JOIN session_usage u ON u.session_id = s.id WHERE s.ticket_id = t.id)     AS cache_write_tokens,
    (SELECT COALESCE(SUM(u.cache_read_tokens), 0) FROM sessions s
       JOIN session_usage u ON u.session_id = s.id WHERE s.ticket_id = t.id)     AS cache_read_tokens,
    (SELECT COALESCE(SUM(u.total_cost_usd), 0) FROM sessions s
       JOIN session_usage u ON u.session_id = s.id WHERE s.ticket_id = t.id)     AS total_cost_usd,
    (SELECT COUNT(*) FROM sessions s WHERE s.ticket_id = t.id)                   AS session_count
  FROM tickets t
`

export function listSubProjectTickets(subProjectId: string): TicketSummary[] {
  return summarise(
    openDb()
      .prepare(`${SUMMARY_SELECT} WHERE t.sub_project_id = ? ORDER BY t.created_at`)
      .all(subProjectId) as SummaryRow[],
  )
}

/** One-off tickets: a branch and a worktree, but no sub-project (SPEC §1). */
export function listLooseTickets(projectId: string): TicketSummary[] {
  return summarise(
    openDb()
      .prepare(
        `${SUMMARY_SELECT} WHERE t.project_id = ? AND t.sub_project_id IS NULL
         ORDER BY t.created_at DESC`,
      )
      .all(projectId) as SummaryRow[],
  )
}

export function listProjectTickets(projectId: string): TicketSummary[] {
  return summarise(
    openDb()
      .prepare(`${SUMMARY_SELECT} WHERE t.project_id = ? ORDER BY t.created_at DESC`)
      .all(projectId) as SummaryRow[],
  )
}

/** Tickets whose worktree is in a given state — used to find held removals across a project. */
export function listTicketsWithWorktreeState(projectId: string, state: string): TicketSummary[] {
  const rows = openDb()
    .prepare(
      `${SUMMARY_SELECT}
       JOIN worktrees w ON w.ticket_id = t.id
       WHERE t.project_id = ? AND w.state = ?
       ORDER BY t.updated_at DESC`,
    )
    .all(projectId, state) as SummaryRow[]
  return summarise(rows)
}

export function liveSessionCount(ticketId: string): number {
  const row = openDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM sessions
       WHERE ticket_id = ? AND state IN ${LIVE_SESSION_STATES}`,
    )
    .get(ticketId) as { n: number }
  return row.n
}
