import type {
  EffortLevel,
  PermissionMode,
  Session,
  SessionPlace,
  SessionState,
  SessionSummary,
  SessionTargetKind,
  SessionUsage,
  TicketStatus,
  TranscriptDraft,
  TranscriptEntry,
} from '@shared/types'
import { EMPTY_SESSION_USAGE } from '@shared/types'
import { openDb } from '../db'
import { LIVE_SESSION_STATES, newId, now } from './rows'

/**
 * Sessions and their transcripts.
 *
 * The SDK's own `.jsonl` under `~/.claude/projects/` is the durable transcript; `session_events`
 * here is a render cache, so a lost row costs a scroll-back and nothing else. Usage, by contrast,
 * only exists here — it is accumulated from `result` messages as they arrive.
 */

interface SessionRow {
  id: string
  project_id: string
  ticket_id: string | null
  target_kind: SessionTargetKind
  title: string | null
  sdk_session_id: string | null
  cwd: string
  model: string | null
  effort: EffortLevel | null
  role: string | null
  permission_mode: PermissionMode
  state: SessionState
  last_error: string | null
  started_at: string
  last_activity_at: string
  ended_at: string | null
}

function toSession(row: SessionRow): Session {
  return {
    id: row.id,
    projectId: row.project_id,
    ticketId: row.ticket_id,
    targetKind: row.target_kind,
    title: row.title,
    sdkSessionId: row.sdk_session_id,
    cwd: row.cwd,
    model: row.model,
    effort: row.effort,
    role: row.role,
    permissionMode: row.permission_mode,
    state: row.state,
    lastError: row.last_error,
    startedAt: row.started_at,
    lastActivityAt: row.last_activity_at,
    endedAt: row.ended_at,
  }
}

export function getSession(id: string): Session | null {
  const row = openDb().prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
    | SessionRow
    | undefined
  return row ? toSession(row) : null
}

export function requireSession(id: string): Session {
  const session = getSession(id)
  if (!session) throw new Error(`no session ${id}`)
  return session
}

export function insertSession(input: {
  projectId: string
  ticketId: string | null
  targetKind: SessionTargetKind
  cwd: string
  title?: string | null
  model?: string | null
  effort?: EffortLevel | null
  role?: string | null
  permissionMode: PermissionMode
}): Session {
  const timestamp = now()
  const row = {
    id: newId(),
    projectId: input.projectId,
    ticketId: input.ticketId,
    targetKind: input.targetKind,
    title: input.title ?? null,
    cwd: input.cwd,
    model: input.model ?? null,
    effort: input.effort ?? null,
    role: input.role ?? null,
    permissionMode: input.permissionMode,
    startedAt: timestamp,
  }

  const db = openDb()
  db.prepare(
    `INSERT INTO sessions
       (id, project_id, ticket_id, target_kind, title, cwd, model, effort, role, permission_mode,
        state, started_at, last_activity_at)
     VALUES (@id, @projectId, @ticketId, @targetKind, @title, @cwd, @model, @effort, @role,
             @permissionMode, 'idle', @startedAt, @startedAt)`,
  ).run(row)
  db.prepare(
    'INSERT INTO session_usage (session_id, updated_at) VALUES (?, ?)',
  ).run(row.id, timestamp)

  return requireSession(row.id)
}

export function updateSession(
  id: string,
  patch: {
    title?: string | null
    /** Set when a session turns out to be about a ticket — see `linkSessionToTicket`. */
    ticketId?: string | null
    sdkSessionId?: string | null
    model?: string | null
    effort?: EffortLevel | null
    role?: string | null
    permissionMode?: PermissionMode
    state?: SessionState
    lastError?: string | null
    endedAt?: string | null
  },
): Session {
  const sets: string[] = []
  if (patch.title !== undefined) sets.push('title = @title')
  if (patch.ticketId !== undefined) sets.push('ticket_id = @ticketId')
  if (patch.sdkSessionId !== undefined) sets.push('sdk_session_id = @sdkSessionId')
  if (patch.model !== undefined) sets.push('model = @model')
  if (patch.effort !== undefined) sets.push('effort = @effort')
  if (patch.role !== undefined) sets.push('role = @role')
  if (patch.permissionMode !== undefined) sets.push('permission_mode = @permissionMode')
  if (patch.state !== undefined) sets.push('state = @state')
  if (patch.lastError !== undefined) sets.push('last_error = @lastError')
  if (patch.endedAt !== undefined) sets.push('ended_at = @endedAt')

  if (sets.length > 0) {
    openDb()
      .prepare(
        `UPDATE sessions SET ${sets.join(', ')}, last_activity_at = @activityAt WHERE id = @id`,
      )
      .run({ ...patch, id, activityAt: now() })
  }
  return requireSession(id)
}

export function getSessionUsage(sessionId: string): SessionUsage {
  const row = openDb()
    .prepare('SELECT * FROM session_usage WHERE session_id = ?')
    .get(sessionId) as
    | {
        input_tokens: number
        output_tokens: number
        cache_write_tokens: number
        cache_read_tokens: number
        total_cost_usd: number
        num_turns: number
        last_context_tokens: number
      }
    | undefined

  if (!row) return { ...EMPTY_SESSION_USAGE }
  return {
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    cacheReadTokens: row.cache_read_tokens,
    totalCostUsd: row.total_cost_usd,
    sessionCount: 1,
    numTurns: row.num_turns,
    lastContextTokens: row.last_context_tokens,
  }
}

/**
 * Accumulates one turn. The totals add up; `last_context_tokens` is *replaced*, because it answers
 * "how full is the window now", and adding it up would answer nothing at all (SPEC §10).
 */
/**
 * The context figure, mid-turn.
 *
 * Billing totals are only known when a turn ends, so a session on its first long turn — a
 * `/work`-style run can be twenty minutes and several approvals — showed nothing at all, and read as
 * a session that had cost nothing. This is the one number that *is* knowable while the turn is in
 * flight: every assistant message carries the window it was produced against.
 *
 * Deliberately not added to the billing columns. Those are the SDK's own figures at turn end, and
 * accumulating per-message usage as well would count the same tokens twice.
 */
export function setLiveContextTokens(sessionId: string, contextTokens: number): SessionUsage {
  openDb()
    .prepare(
      `UPDATE session_usage SET last_context_tokens = @contextTokens, updated_at = @updatedAt
        WHERE session_id = @sessionId`,
    )
    .run({ sessionId, contextTokens, updatedAt: now() })
  return getSessionUsage(sessionId)
}

export function addTurnUsage(
  sessionId: string,
  turn: {
    inputTokens: number
    outputTokens: number
    cacheWriteTokens: number
    cacheReadTokens: number
    costUsd: number
  },
): SessionUsage {
  openDb()
    .prepare(
      `UPDATE session_usage SET
         input_tokens        = input_tokens + @inputTokens,
         output_tokens       = output_tokens + @outputTokens,
         cache_write_tokens  = cache_write_tokens + @cacheWriteTokens,
         cache_read_tokens   = cache_read_tokens + @cacheReadTokens,
         total_cost_usd      = total_cost_usd + @costUsd,
         num_turns           = num_turns + 1,
         last_context_tokens = @contextTokens,
         updated_at          = @updatedAt
       WHERE session_id = @sessionId`,
    )
    .run({
      ...turn,
      sessionId,
      contextTokens: turn.inputTokens + turn.cacheReadTokens,
      updatedAt: now(),
    })
  return getSessionUsage(sessionId)
}

export function summarise(session: Session, pendingApprovals: number): SessionSummary {
  return { ...session, usage: getSessionUsage(session.id), pendingApprovals }
}

/**
 * Every session atlas knows about, newest activity first, with the names of the things it belongs
 * to joined in.
 *
 * One query with the joins rather than a list per project: the Chat tab is a flat list of what is
 * going on, and walking the tree from the renderer would mean a round trip per project and a
 * screen that fills in piecewise.
 */
export function listAllSessions(): SessionPlace[] {
  const rows = openDb()
    .prepare(
      `SELECT s.*,
              p.name  AS project_name,
              t.sub_project_id AS sub_project_id,
              sp.title AS sub_project_title,
              t.key   AS ticket_key,
              t.title AS ticket_title,
              t.status AS ticket_status
         FROM sessions s
         JOIN projects p ON p.id = s.project_id
         LEFT JOIN tickets t ON t.id = s.ticket_id
         LEFT JOIN sub_projects sp ON sp.id = t.sub_project_id
        ORDER BY s.last_activity_at DESC`,
    )
    .all() as (SessionRow & {
    project_name: string
    sub_project_id: string | null
    sub_project_title: string | null
    ticket_key: string | null
    ticket_title: string | null
    ticket_status: TicketStatus | null
  })[]

  return rows.map((row) => ({
    ...summarise(toSession(row), 0),
    projectName: row.project_name,
    subProjectId: row.sub_project_id,
    subProjectTitle: row.sub_project_title,
    ticketKey: row.ticket_key,
    ticketTitle: row.ticket_title,
    ticketStatus: row.ticket_status,
  }))
}

export function listSessionsForTicket(ticketId: string): Session[] {
  return (
    openDb()
      .prepare('SELECT * FROM sessions WHERE ticket_id = ? ORDER BY started_at DESC')
      .all(ticketId) as SessionRow[]
  ).map(toSession)
}

/** Project sessions: no ticket, cwd = the main checkout (SPEC §1). */
export function listProjectSessions(projectId: string): Session[] {
  return (
    openDb()
      .prepare(
        // The catch-up session is deliberately not in this list. It is a project session by shape,
        // but it is not somewhere work happens, and it would sit at the top of every list it
        // appeared in — it is the most recently active session almost by definition.
        `SELECT * FROM sessions
          WHERE project_id = ? AND ticket_id IS NULL AND target_kind != 'catchup'
          ORDER BY last_activity_at DESC`,
      )
      .all(projectId) as SessionRow[]
  ).map(toSession)
}

/** Every session, oldest activity last. Used where a setting has to reach all of them. */
export function listEverySession(): Session[] {
  return (
    openDb()
      .prepare('SELECT * FROM sessions ORDER BY last_activity_at DESC')
      .all() as SessionRow[]
  ).map(toSession)
}

/**
 * Sessions that belong to no ticket and could: the backfill's input.
 *
 * Catch-up sessions are excluded — they are about every ticket and so about none of them.
 */
export function listUnlinkedSessions(): Session[] {
  return (
    openDb()
      .prepare(
        `SELECT * FROM sessions
          WHERE ticket_id IS NULL AND target_kind != 'catchup'
          ORDER BY last_activity_at DESC`,
      )
      .all() as SessionRow[]
  ).map(toSession)
}

/** The project's catch-up session, if it has one. At most one exists (`catchUpSession`). */
export function getCatchUpSession(projectId: string): Session | null {
  const row = openDb()
    .prepare(
      `SELECT * FROM sessions WHERE project_id = ? AND target_kind = 'catchup'
        ORDER BY started_at ASC LIMIT 1`,
    )
    .get(projectId) as SessionRow | undefined
  return row ? toSession(row) : null
}

export function listLiveSessions(): Session[] {
  return (
    openDb()
      .prepare(`SELECT * FROM sessions WHERE state IN ${LIVE_SESSION_STATES}`)
      .all() as SessionRow[]
  ).map(toSession)
}

/**
 * On boot, every session the database still calls live is a lie — the process that ran it died with
 * the app. They become `interrupted`, and nothing auto-resumes (SPEC §5).
 */
export function sweepLiveSessions(): number {
  const result = openDb()
    .prepare(
      `UPDATE sessions SET state = 'interrupted', last_activity_at = ?
       WHERE state IN ${LIVE_SESSION_STATES}`,
    )
    .run(now())
  return result.changes
}

/* ------------------------------------------------------------- transcript */

export function appendTranscript(
  sessionId: string,
  entry: TranscriptDraft & { at?: string },
): TranscriptEntry {
  const db = openDb()
  const next = db
    .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM session_events WHERE session_id = ?')
    .get(sessionId) as { seq: number }

  const full = { ...entry, seq: next.seq, at: entry.at ?? now() } as TranscriptEntry
  db.prepare(
    `INSERT INTO session_events (session_id, seq, kind, payload, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(sessionId, full.seq, full.kind, JSON.stringify(full), full.at)
  return full
}

/**
 * Replaces an entry already written — a tool row, when its result comes back. Rewriting in place
 * keeps the tool call and its outcome as one row in the transcript rather than two.
 */
export function replaceTranscript(sessionId: string, entry: TranscriptEntry): void {
  openDb()
    .prepare('UPDATE session_events SET payload = ? WHERE session_id = ? AND seq = ?')
    .run(JSON.stringify(entry), sessionId, entry.seq)
}

export function findToolEntry(
  sessionId: string,
  toolUseId: string,
): Extract<TranscriptEntry, { kind: 'tool' }> | null {
  const rows = openDb()
    .prepare(
      `SELECT payload FROM session_events
       WHERE session_id = ? AND kind = 'tool' ORDER BY seq DESC LIMIT 50`,
    )
    .all(sessionId) as { payload: string }[]

  for (const row of rows) {
    const parsed = JSON.parse(row.payload) as TranscriptEntry
    if (parsed.kind === 'tool' && parsed.toolUseId === toolUseId) return parsed
  }
  return null
}

export function readTranscript(sessionId: string, limit = 500): TranscriptEntry[] {
  const rows = openDb()
    .prepare(
      `SELECT payload FROM (
         SELECT payload, seq FROM session_events WHERE session_id = ? ORDER BY seq DESC LIMIT ?
       ) ORDER BY seq ASC`,
    )
    .all(sessionId, limit) as { payload: string }[]
  return rows.map((row) => JSON.parse(row.payload) as TranscriptEntry)
}

/**
 * The last assistant message of a session, for Today's *Where you left off* (SPEC §12).
 *
 * The quoted message is what restores context — a row that says only "idle 3 hours ago" tells you
 * nothing you did not already know. Read from the newest rows backwards rather than by filtering
 * the whole transcript: a long session has thousands of rows and only the tail is wanted.
 */
export function lastAssistantText(sessionId: string): string | null {
  const rows = openDb()
    .prepare(
      `SELECT payload FROM session_events
       WHERE session_id = ? AND kind = 'assistant' ORDER BY seq DESC LIMIT 1`,
    )
    .all(sessionId) as { payload: string }[]

  const payload = rows[0]?.payload
  if (!payload) return null
  try {
    const parsed = JSON.parse(payload) as TranscriptEntry
    return parsed.kind === 'assistant' ? parsed.text : null
  } catch {
    return null
  }
}

/** The newest sessions in a project, whatever their state — Today reads from this. */
export function recentSessions(projectId: string, limit: number): Session[] {
  return (
    openDb()
      .prepare(
        `SELECT * FROM sessions WHERE project_id = ? AND state != 'closed'
         ORDER BY last_activity_at DESC LIMIT ?`,
      )
      .all(projectId, limit) as SessionRow[]
  ).map(toSession)
}

export function deleteSession(id: string): void {
  openDb().prepare('DELETE FROM sessions WHERE id = ?').run(id)
}
