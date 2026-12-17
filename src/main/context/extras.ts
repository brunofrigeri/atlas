import type { ContextExtra } from '@shared/types'
import { openDb } from '../db'
import { now } from '../store/rows'
import type { ExtraSource } from './injection'
import { resolveExtras } from './injection'

/**
 * The picker's choices (SPEC §8): documents a sub-project's sessions get on top of their scopes.
 *
 * Stored per sub-project, not per session. A session is a conversation that ends; the decision "this
 * work needs the other app's auth notes" is about the work, and re-ticking it for every new session
 * is the kind of chore that makes a feature go unused.
 */

interface Row {
  sub_project_id: string
  source_project_id: string
  doc_id: string
  added_at: string
}

export function listExtras(subProjectId: string): ContextExtra[] {
  const rows = openDb()
    .prepare(
      `SELECT e.*, p.name AS source_project_name, p.root AS source_root
       FROM context_extras e
       JOIN projects p ON p.id = e.source_project_id
       WHERE e.sub_project_id = ?
       ORDER BY p.name, e.doc_id`,
    )
    .all(subProjectId) as (Row & { source_project_name: string; source_root: string })[]

  return rows.map((row) => ({
    subProjectId: row.sub_project_id,
    sourceProjectId: row.source_project_id,
    sourceProjectName: row.source_project_name,
    docId: row.doc_id,
    addedAt: row.added_at,
  }))
}

/** Replaces the whole set — the picker is a list of checkboxes, saved as one. */
export function setExtras(
  subProjectId: string,
  picks: { sourceProjectId: string; docId: string }[],
): void {
  const db = openDb()
  const run = db.transaction(() => {
    db.prepare('DELETE FROM context_extras WHERE sub_project_id = ?').run(subProjectId)
    const insert = db.prepare(
      `INSERT INTO context_extras (sub_project_id, source_project_id, doc_id, added_at)
       VALUES (?, ?, ?, ?)`,
    )
    for (const pick of picks) insert.run(subProjectId, pick.sourceProjectId, pick.docId, now())
  })
  run()
}

/** The extras as injectable sources, each labelled with the project it came from. */
export function extraSources(subProjectId: string): ExtraSource[] {
  const extras = listExtras(subProjectId)
  if (extras.length === 0) return []

  const roots = new Map(
    (
      openDb().prepare('SELECT id, root FROM projects').all() as { id: string; root: string }[]
    ).map((project) => [project.id, project.root]),
  )

  return resolveExtras(
    extras.flatMap((extra) => {
      const root = roots.get(extra.sourceProjectId)
      // A project removed since the pick was made leaves the row behind (the cascade only fires on
      // delete), so a missing root is skipped rather than guessed at.
      if (!root) return []
      return [
        {
          projectId: extra.sourceProjectId,
          projectName: extra.sourceProjectName,
          root,
          docId: extra.docId,
        },
      ]
    }),
  )
}
