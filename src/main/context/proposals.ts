import type { ContextProposal, ContextScope } from '@shared/types'
import { openDb } from '../db'
import { newId, now } from '../store/rows'
import { appendToDoc, readDoc } from './docs'
import { reindexDoc } from './index-sync'

/**
 * Proposals: writes to `project` or `topic` scope, waiting for a human (SPEC §8).
 *
 * Held as text and applied on acceptance — never applied and then rolled back. A document a session
 * changed without permission is already wrong, and "undo" does not help the sibling session that
 * read it in the meantime.
 */

interface Row {
  id: string
  project_id: string
  session_id: string | null
  scope: 'project' | 'topic'
  doc_key: string
  title: string
  body: string
  reason: string
  state: 'pending' | 'accepted' | 'rejected'
  proposed_at: string
  decided_at: string | null
}

function toProposal(row: Row, root?: string): ContextProposal {
  const existing = root ? readDoc(root, row.scope, row.doc_key) : null
  return {
    id: row.id,
    projectId: row.project_id,
    sessionId: row.session_id ?? '',
    scope: row.scope,
    key: row.doc_key,
    title: row.title,
    body: row.body,
    reason: row.reason,
    proposedAt: row.proposed_at,
    ...(existing ? { existingBody: existing.body } : {}),
  }
}

export function createProposal(input: {
  projectId: string
  sessionId: string
  scope: 'project' | 'topic'
  key: string
  title: string
  body: string
  reason: string
}): ContextProposal {
  const row = { ...input, id: newId(), proposedAt: now() }
  openDb()
    .prepare(
      `INSERT INTO context_proposals
         (id, project_id, session_id, scope, doc_key, title, body, reason, proposed_at)
       VALUES (@id, @projectId, @sessionId, @scope, @key, @title, @body, @reason, @proposedAt)`,
    )
    .run(row)
  return requireProposal(row.id)
}

export function getProposal(id: string): ContextProposal | null {
  const row = openDb().prepare('SELECT * FROM context_proposals WHERE id = ?').get(id) as
    | Row
    | undefined
  return row ? toProposal(row) : null
}

function requireProposal(id: string): ContextProposal {
  const proposal = getProposal(id)
  if (!proposal) throw new Error(`no proposal ${id}`)
  return proposal
}

export function listPendingProposals(projectId?: string): ContextProposal[] {
  const rows = projectId
    ? (openDb()
        .prepare(
          "SELECT * FROM context_proposals WHERE project_id = ? AND state = 'pending' ORDER BY proposed_at",
        )
        .all(projectId) as Row[])
    : (openDb()
        .prepare("SELECT * FROM context_proposals WHERE state = 'pending' ORDER BY proposed_at")
        .all() as Row[])
  return rows.map((row) => toProposal(row))
}

/** Accepting is the only path that writes a `project` or `topic` document. */
export function acceptProposal(id: string, root: string, by: string): ContextProposal {
  const proposal = requireProposal(id)
  const doc = appendToDoc(root, proposal.scope as ContextScope, proposal.key, {
    title: proposal.title,
    body: proposal.body,
    // Attributed to the session that wrote it, not to the engineer who accepted it: the text is the
    // model's, and whose words these are matters when someone reads it back in six weeks.
    by: `${by} (accepted)`,
  })
  reindexDoc(proposal.projectId, doc)

  openDb()
    .prepare("UPDATE context_proposals SET state = 'accepted', decided_at = ? WHERE id = ?")
    .run(now(), id)
  return proposal
}

export function rejectProposal(id: string): void {
  openDb()
    .prepare("UPDATE context_proposals SET state = 'rejected', decided_at = ? WHERE id = ?")
    .run(now(), id)
}

export function pendingProposalCount(projectId: string): number {
  const row = openDb()
    .prepare(
      "SELECT COUNT(*) AS n FROM context_proposals WHERE project_id = ? AND state = 'pending'",
    )
    .get(projectId) as { n: number }
  return row.n
}
