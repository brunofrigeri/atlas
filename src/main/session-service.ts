import type { SessionDetail, SessionSummary } from '@shared/types'
import { describeAuth, resolveSessionEnv } from './agent/credentials'
import { bus } from './bus'
import { catchUpBriefing } from './catch-up'
import { isLocalCommand, runLocalCommand } from './session-status'
import {
  allPendingApprovals,
  getRunner,
  pendingCount,
  startRunner,
  stopRunner,
} from './agent/session-runner'
import { readConfig } from './project-config'
import { requireProject } from './store/projects'
import {
  deleteSession as deleteSessionRow,
  getCatchUpSession,
  insertSession,
  listProjectSessions,
  listSessionsForTicket,
  readTranscript,
  requireSession,
  summarise,
  updateSession,
} from './store/sessions'
import { requireTicket } from './store/tickets'
import { getWorktreeByTicket } from './store/worktrees'

/**
 * The session use-cases, between the IPC handlers and the runner. Everything here is about *which*
 * session and *where* it runs; how a session talks to the model is `agent/session-runner.ts`.
 */

export function createSession(input: {
  projectId: string
  ticketId?: string | null
  title?: string
  model?: string
  role?: string
  permissionMode?: SessionSummary['permissionMode']
}): SessionSummary {
  const project = requireProject(input.projectId)
  const ticketId = input.ticketId ?? null

  let cwd = project.root
  if (ticketId) {
    const ticket = requireTicket(ticketId)
    const worktree = getWorktreeByTicket(ticket.id)
    if (!worktree || worktree.state === 'removed') {
      throw new Error(
        `${ticket.key} has no worktree yet — create it first, or start a project session instead`,
      )
    }
    cwd = worktree.path
  }

  const session = insertSession({
    projectId: project.id,
    ticketId,
    targetKind: ticketId ? 'worktree' : 'project',
    cwd,
    title: input.title ?? null,
    model: input.model ?? null,
    role: input.role ?? null,
    // A project session has no branch of its own, so it defaults to plan mode: nothing it does
    // lands anywhere a worktree would have caught (SPEC §5).
    permissionMode: input.permissionMode ?? (ticketId ? 'default' : 'plan'),
  })

  return summarise(session, 0)
}

/**
 * A session that runs somewhere other than the main checkout or a sub-ticket's worktree: the
 * ephemeral worktree a pull-request review reads in (SPEC §9).
 *
 * It is not exposed as an IPC command — the renderer cannot name a directory for a session to run
 * in. The only caller is the review service, which created the directory in the first place.
 */
export function createSessionAt(input: {
  projectId: string
  cwd: string
  title: string
  model?: string
  permissionMode?: SessionSummary['permissionMode']
}): SessionSummary {
  const project = requireProject(input.projectId)
  const session = insertSession({
    projectId: project.id,
    ticketId: null,
    targetKind: 'project',
    cwd: input.cwd,
    title: input.title,
    model: input.model ?? null,
    role: null,
    // Plan mode by default, for the same reason a project session gets it: there is no branch here
    // to catch anything the session writes.
    permissionMode: input.permissionMode ?? 'plan',
  })
  return summarise(session, 0)
}

export function listSessions(projectId: string, ticketId?: string | null): SessionSummary[] {
  const sessions = ticketId ? listSessionsForTicket(ticketId) : listProjectSessions(projectId)
  return sessions.map((session) => summarise(session, pendingCount(session.id)))
}

export async function getSessionDetail(id: string): Promise<SessionDetail> {
  const session = requireSession(id)
  const project = requireProject(session.projectId)
  const config = readConfig(project.root)

  // Resolved without running a `${cmd:…}`: this is a label for the header, and a header must not
  // trigger a credential helper every time the screen opens.
  const auth = describeAuth({ ...process.env, ...staticEnv(config?.env ?? {}) })

  return {
    session: summarise(session, pendingCount(id)),
    transcript: readTranscript(id),
    pending: getRunner(id)?.pendingApprovals() ?? [],
    authLabel: auth.label,
  }
}

/** The values that need no resolution — enough for `describeAuth` to name the mechanism. */
function staticEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    out[key] = /^\$\{(env|file|cmd):/.test(value) ? '(resolved at session start)' : value
  }
  return out
}

/** Starts the subprocess on first send, so creating a session costs nothing until it is used. */
/**
 * Name a session, or clear the name with an empty string.
 *
 * Trimmed, and an empty result stored as null rather than `''` — "untitled" is the absence of a
 * name, and two spellings of absent would show up as a blank row in one place and a quoted empty
 * string in another.
 */
export function renameSession(id: string, title: string): SessionSummary {
  const trimmed = title.trim()
  const updated = updateSession(id, { title: trimmed || null })
  bus.emit({ type: 'session.changed', sessionId: id })
  return summarise(updated, pendingCount(id))
}

export async function sendToSession(id: string, text: string): Promise<void> {
  const trimmed = text.trim()
  if (!trimmed) return

  // A command atlas answers itself never reaches the model, and never starts a subprocess to be
  // answered: `/status` costs nothing in the terminal and must cost nothing here.
  const local = isLocalCommand(trimmed)
  if (local) {
    await runLocalCommand(id, local)
    return
  }

  const session = requireSession(id)
  // The briefing goes in front of the question rather than into the session's context once, because
  // "what happened while I was away" has to be answered from the state *now*, not from the state
  // when the session was opened. The transcript stores the question alone — see `SessionRunner`.
  const prompt =
    session.targetKind === 'catchup'
      ? `${catchUpBriefing(session.projectId, id)}\n\n${trimmed}`
      : trimmed

  const runner = getRunner(id) ?? (await startRunner(id))
  runner.send(prompt, { record: trimmed })
}

/**
 * The project's catch-up session: the one you ask what happened everywhere else.
 *
 * Create-or-return, because it is a place rather than a thing you start: a second one would be a
 * second answer to the same question, with half the history.
 */
export function catchUpSession(projectId: string): SessionSummary {
  const existing = getCatchUpSession(projectId)
  if (existing) return summarise(existing, pendingCount(existing.id))

  const project = requireProject(projectId)
  const session = insertSession({
    projectId: project.id,
    ticketId: null,
    targetKind: 'catchup',
    cwd: project.root,
    title: 'Catch-up',
    model: null,
    role: null,
    // It reads and reports. Plan mode is not a safety belt here so much as a statement of the job:
    // nothing about catching up should be editing the repository.
    permissionMode: 'plan',
  })
  return summarise(session, 0)
}

export async function interruptSession(id: string): Promise<void> {
  await getRunner(id)?.interrupt()
}

/**
 * Resume is deliberate and manual: on boot every live session became `interrupted`, and a session
 * that restarts itself would spend money on a turn nobody is watching (SPEC §5).
 */
export async function resumeSession(id: string): Promise<SessionSummary> {
  const session = requireSession(id)
  if (!session.sdkSessionId) {
    throw new Error('this session never reached the model, so there is nothing to resume')
  }
  if (getRunner(id)) return summarise(session, pendingCount(id))

  await startRunner(id)
  return summarise(updateSession(id, { state: 'idle', lastError: null }), pendingCount(id))
}

export async function closeSession(id: string): Promise<void> {
  await stopRunner(id)
}

export async function removeSession(id: string): Promise<void> {
  await stopRunner(id)
  deleteSessionRow(id)
}

export function pendingApprovals() {
  return allPendingApprovals()
}

/** Exported for the smoke run: proves the per-project environment resolves before anything spends. */
export async function sessionEnvPreview(
  projectId: string,
): Promise<{ authLabel: string; problems: { key: string; reason: string }[] }> {
  const project = requireProject(projectId)
  const config = readConfig(project.root)
  const resolved = await resolveSessionEnv(config?.env ?? {}, { cwd: project.root })
  return { authLabel: resolved.auth.label, problems: resolved.problems }
}
