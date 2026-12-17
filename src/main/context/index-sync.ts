import type { ContextDoc, ContextDocSummary, ContextScope } from '@shared/types'
import { openDb } from '../db'
import { readAllDocs } from './docs'

/**
 * The index over the context documents (SPEC §8).
 *
 * Rebuilt **from** disk — on startup, and whenever a file changes. Never the other way round: the
 * moment the index could write back to a file, two copies of the truth would exist and the one an
 * engineer edited in their editor would be the one that loses.
 *
 * Rebuilding a whole project is cheap (tens of files, not tens of thousands), so there is no
 * incremental path to get wrong.
 */

export function rebuildProjectIndex(projectId: string, root: string): number {
  const docs = readAllDocs(root)
  const db = openDb()

  const run = db.transaction(() => {
    db.prepare('DELETE FROM context_docs WHERE project_id = ?').run(projectId)
    db.prepare('DELETE FROM context_docs_fts WHERE project_id = ?').run(projectId)

    const insert = db.prepare(
      `INSERT INTO context_docs
         (id, project_id, scope, title, tags, applies_to, updated_at, updated_by, size)
       VALUES (@id, @projectId, @scope, @title, @tags, @appliesTo, @updatedAt, @updatedBy, @size)`,
    )
    const insertFts = db.prepare(
      `INSERT INTO context_docs_fts (doc_id, project_id, title, tags, body)
       VALUES (?, ?, ?, ?, ?)`,
    )

    for (const doc of docs) {
      insert.run({
        id: doc.id,
        projectId,
        scope: doc.scope,
        title: doc.title,
        tags: doc.tags.join(' '),
        appliesTo: doc.appliesTo.join(' '),
        updatedAt: doc.updatedAt,
        updatedBy: doc.updatedBy,
        size: doc.body.length,
      })
      insertFts.run(doc.id, projectId, doc.title, doc.tags.join(' '), doc.body)
    }
  })

  run()
  return docs.length
}

export function listContextDocs(projectId: string, scope?: ContextScope): ContextDocSummary[] {
  const rows = scope
    ? (openDb()
        .prepare(
          'SELECT * FROM context_docs WHERE project_id = ? AND scope = ? ORDER BY updated_at DESC, id',
        )
        .all(projectId, scope) as Row[])
    : (openDb()
        .prepare('SELECT * FROM context_docs WHERE project_id = ? ORDER BY scope, id')
        .all(projectId) as Row[])
  return rows.map(toSummary)
}

interface Row {
  id: string
  project_id: string
  scope: ContextScope
  title: string
  tags: string
  applies_to: string
  updated_at: string
  updated_by: string
  size: number
}

function toSummary(row: Row): ContextDocSummary {
  return {
    id: row.id,
    projectId: row.project_id,
    scope: row.scope,
    title: row.title,
    tags: row.tags ? row.tags.split(' ').filter(Boolean) : [],
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    size: row.size,
  }
}

/**
 * Full-text search over one project's documents, title and tags weighted above the body.
 *
 * The query is sanitised rather than escaped: FTS5 treats `"`, `*`, `-`, `(`, `NEAR` and friends as
 * syntax, so a user's words would either error or mean something else. Stripping to words and
 * OR-ing them is the behaviour people expect from a search box.
 */
export function searchContextDocs(projectId: string, query: string, limit = 20): ContextDocSummary[] {
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length > 1)
  if (terms.length === 0) return []

  const match = terms.map((term) => `${term}*`).join(' OR ')
  const rows = openDb()
    .prepare(
      `SELECT d.*, snippet(context_docs_fts, 4, '', '', '…', 12) AS excerpt
       FROM context_docs_fts f
       JOIN context_docs d ON d.id = f.doc_id AND d.project_id = f.project_id
       WHERE context_docs_fts MATCH ? AND f.project_id = ?
       ORDER BY bm25(context_docs_fts, 0.0, 0.0, 8.0, 4.0, 1.0)
       LIMIT ?`,
      // bm25 weights are positional over every column, the UNINDEXED ones included — the two zeros
      // are doc_id and project_id, which carry no meaning to rank by.
    )
    .all(match, projectId, limit) as (Row & { excerpt: string })[]

  return rows.map((row) => ({ ...toSummary(row), excerpt: row.excerpt }))
}

export function docSummary(projectId: string, id: string): ContextDocSummary | null {
  const row = openDb()
    .prepare('SELECT * FROM context_docs WHERE project_id = ? AND id = ?')
    .get(projectId, id) as Row | undefined
  return row ? toSummary(row) : null
}

/** Updates one document's row in place, after a session appended to it. */
export function reindexDoc(projectId: string, doc: ContextDoc): void {
  const db = openDb()
  const run = db.transaction(() => {
    db.prepare('DELETE FROM context_docs WHERE project_id = ? AND id = ?').run(projectId, doc.id)
    db.prepare('DELETE FROM context_docs_fts WHERE project_id = ? AND doc_id = ?').run(
      projectId,
      doc.id,
    )
    db.prepare(
      `INSERT INTO context_docs
         (id, project_id, scope, title, tags, applies_to, updated_at, updated_by, size)
       VALUES (@id, @projectId, @scope, @title, @tags, @appliesTo, @updatedAt, @updatedBy, @size)`,
    ).run({
      id: doc.id,
      projectId,
      scope: doc.scope,
      title: doc.title,
      tags: doc.tags.join(' '),
      appliesTo: doc.appliesTo.join(' '),
      updatedAt: doc.updatedAt,
      updatedBy: doc.updatedBy,
      size: doc.body.length,
    })
    db.prepare(
      `INSERT INTO context_docs_fts (doc_id, project_id, title, tags, body) VALUES (?, ?, ?, ?, ?)`,
    ).run(doc.id, projectId, doc.title, doc.tags.join(' '), doc.body)
  })
  run()
}
