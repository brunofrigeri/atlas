import type { EffortLevel, PermissionMode, SessionDetail, SessionSummary } from '@shared/types'
import { describeAuth, resolveSessionEnv } from './agent/credentials'
import { bus } from './bus'
import { catchUpBriefing } from './catch-up'
import { findBranchForKey } from './git'
import { ticketKeyOf } from '@shared/ticket-key'
import { getTicketByKey, insertTicket, renderBranch } from './store/tickets'
import { isLocalCommand, runLocalCommand } from './session-status'
import {
  allPendingApprovals,
  getRunner,
  pendingCount,
  startRunner,
  stopRunner,
} from './agent/session-runner'
import { readConfig } from './project-config'
import { readPermissionMode, SETTING_KEYS } from '@shared/settings'
import { requireProject } from './store/projects'
import { getSetting, setSetting } from './store/settings'
import {
  deleteSession as deleteSessionRow,
  getCatchUpSession,
  insertSession,
  listEverySession,
  listUnlinkedSessions,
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
  effort?: EffortLevel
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
    effort: input.effort ?? null,
    role: input.role ?? null,
    permissionMode: input.permissionMode ?? defaultPermissionMode(ticketId !== null),
  })

  return summarise(session, 0)
}

/**
 * Attach a session to the ticket its prompt is about.
 *
 * `/work SCHED-4717` in a ticketless session left atlas knowing nothing: the sidebar said "No
 * ticket" and every screen that groups by ticket looked straight past it, while the session was
 * plainly about SCHED-4717. The key is in the prompt, so read it (`shared/ticket-key.ts` —
 * leading position only, so a key mentioned in passing is not mistaken for the subject).
 *
 * What this does *not* do is move the session. It keeps running where it was started, in the main
 * checkout, and `targetKind` stays `project`: the association is for finding the work again, and
 * claiming a worktree the session is not in would be a lie the worktree gate then acts on.
 */
export async function linkSessionToTicket(id: string, ...hints: string[]): Promise<void> {
  const session = requireSession(id)
  if (session.ticketId || session.targetKind === 'catchup') return

  /*
   * Every place the ticket could be named, in order of how sure it is: what was just typed, the
   * name the session carries, and the first thing ever sent to it.
   *
   * The last one is why this takes a list. Linking only on send meant a session that was given
   * `/work SCHED-4717` before atlas could read keys stayed "No ticket" for ever — the prompt was
   * right there in its transcript, and nothing ever looked at it again.
   */
  const key = [...hints, session.title ?? '', firstPromptOf(id)]
    .map((hint) => ticketKeyOf(hint))
    .find((found) => found !== null)
  if (!key) return

  const project = requireProject(session.projectId)
  const existing = getTicketByKey(project.id, key)
  const ticket = existing ?? (await adoptTicket(project.id, project.root, key))

  updateSession(id, {
    ticketId: ticket.id,
    // Only when it has no name of its own: a session someone took the trouble to name is not
    // renamed from under them.
    ...(session.title === null ? { title: key } : {}),
  })
  bus.emit({ type: 'session.changed', sessionId: id })
  bus.emit({ type: 'ticket.changed', ticketId: ticket.id, projectId: project.id })
}

/** The first thing a person sent this session, which is usually what it is about. */
function firstPromptOf(id: string): string {
  return readTranscript(id).find((entry) => entry.kind === 'user')?.text ?? ''
}

/**
 * Link every session that was already running before atlas could read a ticket key.
 *
 * Runs at boot, over ticketless sessions only, and is idempotent: a key that already has a ticket
 * attaches to it rather than making a second one. Sequential on purpose — each adoption may read
 * the repository for the branch, and the work here is a handful of sessions, once.
 */
export async function backfillTicketLinks(): Promise<number> {
  let linked = 0
  for (const session of listUnlinkedSessions()) {
    const before = session.ticketId
    try {
      await linkSessionToTicket(session.id)
    } catch {
      // One session that cannot be linked — a repository that has moved, a ticket row that will
      // not insert — must not stop the others, and must never stop the app from starting.
      continue
    }
    if (requireSession(session.id).ticketId !== before) linked += 1
  }
  return linked
}

/**
 * Record a ticket atlas had not been told about, because the work has already started on it.
 *
 * The branch comes from the repository when exactly one local branch names the key — the agent made
 * that branch, so it is the real one — and from the project's template otherwise. No worktree is
 * created: the session is already running somewhere, and whatever `/work` did with worktrees is not
 * atlas's to duplicate.
 */
async function adoptTicket(projectId: string, root: string, key: string) {
  const config = readConfig(root)
  const found = await findBranchForKey(root, key)
  const branch =
    found ??
    renderBranch(config?.branchTemplate ?? '{prefix}{key}', {
      prefix: config?.branchPrefix ?? '',
      key,
      slug: '',
    })

  return insertTicket({
    projectId,
    subProjectId: null,
    key,
    // The real title lives in the tracker; atlas has not been told it, and inventing one would put
    // a made-up sentence on a row that looks authoritative.
    title: key,
    slug: key.toLowerCase(),
    branch,
    baseType: 'branch',
    baseBranch: config?.defaultBranch ?? null,
    baseTicketId: null,
  })
}

/**
 * What a new session starts in.
 *
 * The stored default wins over atlas's own, for every path that creates a session — the sidebar,
 * the palette, a pull-request review, a rebase. Someone who works in `bypassPermissions` should set
 * it once, not re-pick it on every session, and a default the renderer has to remember to pass is a
 * default that half the callers forget.
 *
 * With nothing stored: a sub-ticket session asks, and a project session plans, because it has no
 * branch of its own and nothing it does lands anywhere a worktree would have caught (SPEC §5).
 */
/**
 * Set the default, and bring every existing session with it.
 *
 * Storing it for *new* sessions only was not what "make bypass the default" means: every session
 * already open kept the mode it was created in, so the setting changed nothing anyone could see and
 * the fix looked like it had not worked. A live session is switched through its runner, which is
 * what the SDK's own `setPermissionMode` is for; one that is not running has it recorded for its
 * next start.
 *
 * Returns how many sessions changed, so the UI can say what just happened rather than leaving the
 * person to check each one.
 */
export async function setDefaultPermissionMode(mode: PermissionMode | ''): Promise<number> {
  setSetting(SETTING_KEYS.defaultMode, mode)
  if (!mode) return 0

  let applied = 0
  for (const session of listEverySession()) {
    if (session.permissionMode === mode) continue
    const runner = getRunner(session.id)
    if (runner) await runner.setPermissionMode(mode)
    else {
      updateSession(session.id, { permissionMode: mode })
      bus.emit({ type: 'session.changed', sessionId: session.id })
    }
    applied += 1
  }
  return applied
}

export function defaultPermissionMode(hasTicket: boolean): PermissionMode {
  return (
    readPermissionMode(getSetting(SETTING_KEYS.defaultMode)) ?? (hasTicket ? 'default' : 'plan')
  )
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
    authKind: auth.kind,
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
  // Naming a session `SCHED-4717` says what it is about as plainly as a prompt does. Not awaited:
  // the rename has already happened, and the link lands as its own `session.changed`.
  void linkSessionToTicket(id, trimmed).catch(() => undefined)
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

  await linkSessionToTicket(id, trimmed)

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
