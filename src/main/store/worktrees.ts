import type { Worktree, WorktreeState } from '@shared/types'
import { openDb } from '../db'
import { bool, jsonArray, newId, now } from './rows'

export interface WorktreeRow {
  id: string
  ticket_id: string
  project_id: string
  path: string
  branch: string
  state: WorktreeState
  held_reason: string | null
  ephemeral: number
  copied_files: string | null
  overlay_applied: number
  last_install_at: string | null
  error: string | null
  created_at: string
  updated_at: string
}

export function toWorktree(row: WorktreeRow): Worktree {
  return {
    id: row.id,
    ticketId: row.ticket_id,
    projectId: row.project_id,
    path: row.path,
    branch: row.branch,
    state: row.state,
    heldReason: row.held_reason,
    ephemeral: bool(row.ephemeral),
    copiedFiles: jsonArray(row.copied_files),
    overlayApplied: bool(row.overlay_applied),
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function getWorktree(id: string): Worktree | null {
  const row = openDb().prepare('SELECT * FROM worktrees WHERE id = ?').get(id) as
    | WorktreeRow
    | undefined
  return row ? toWorktree(row) : null
}

export function requireWorktree(id: string): Worktree {
  const worktree = getWorktree(id)
  if (!worktree) throw new Error(`no worktree ${id}`)
  return worktree
}

export function getWorktreeByTicket(ticketId: string): Worktree | null {
  const row = openDb().prepare('SELECT * FROM worktrees WHERE ticket_id = ?').get(ticketId) as
    | WorktreeRow
    | undefined
  return row ? toWorktree(row) : null
}

export function insertWorktree(input: {
  ticketId: string
  projectId: string
  path: string
  branch: string
  ephemeral?: boolean
}): Worktree {
  const timestamp = now()
  openDb()
    .prepare(
      `INSERT INTO worktrees (id, ticket_id, project_id, path, branch, state, ephemeral,
                              copied_files, created_at, updated_at)
       VALUES (@id, @ticketId, @projectId, @path, @branch, 'creating', @ephemeral, '[]',
               @createdAt, @updatedAt)`,
    )
    .run({
      id: newId(),
      ticketId: input.ticketId,
      projectId: input.projectId,
      path: input.path,
      branch: input.branch,
      ephemeral: input.ephemeral ? 1 : 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    })

  const created = getWorktreeByTicket(input.ticketId)
  if (!created) throw new Error('worktree row vanished immediately after insert')
  return created
}

export function updateWorktree(
  id: string,
  patch: {
    state?: WorktreeState
    heldReason?: string | null
    copiedFiles?: string[]
    overlayApplied?: boolean
    lastInstallAt?: string | null
    error?: string | null
    path?: string
  },
): Worktree {
  const sets: string[] = []
  const values: Record<string, unknown> = { id, updatedAt: now() }

  if (patch.state !== undefined) {
    sets.push('state = @state')
    values.state = patch.state
  }
  if (patch.heldReason !== undefined) {
    sets.push('held_reason = @heldReason')
    values.heldReason = patch.heldReason
  }
  if (patch.copiedFiles !== undefined) {
    sets.push('copied_files = @copiedFiles')
    values.copiedFiles = JSON.stringify(patch.copiedFiles)
  }
  if (patch.overlayApplied !== undefined) {
    sets.push('overlay_applied = @overlayApplied')
    values.overlayApplied = patch.overlayApplied ? 1 : 0
  }
  if (patch.lastInstallAt !== undefined) {
    sets.push('last_install_at = @lastInstallAt')
    values.lastInstallAt = patch.lastInstallAt
  }
  if (patch.error !== undefined) {
    sets.push('error = @error')
    values.error = patch.error
  }
  if (patch.path !== undefined) {
    sets.push('path = @path')
    values.path = patch.path
  }

  if (sets.length > 0) {
    openDb()
      .prepare(`UPDATE worktrees SET ${sets.join(', ')}, updated_at = @updatedAt WHERE id = @id`)
      .run(values)
  }
  return requireWorktree(id)
}

/**
 * The row is deleted, not kept as `removed`: the ticket keeps the history (its sessions and their
 * transcripts outlive the worktree), and a stale row would make the next create refuse.
 */
export function deleteWorktree(id: string): void {
  openDb().prepare('DELETE FROM worktrees WHERE id = ?').run(id)
}

export function listHeldWorktrees(projectId?: string): Worktree[] {
  const rows = projectId
    ? (openDb()
        .prepare("SELECT * FROM worktrees WHERE state = 'held' AND project_id = ?")
        .all(projectId) as WorktreeRow[])
    : (openDb().prepare("SELECT * FROM worktrees WHERE state = 'held'").all() as WorktreeRow[])
  return rows.map(toWorktree)
}

export function listProjectWorktrees(projectId: string): Worktree[] {
  const rows = openDb()
    .prepare('SELECT * FROM worktrees WHERE project_id = ? ORDER BY created_at')
    .all(projectId) as WorktreeRow[]
  return rows.map(toWorktree)
}
