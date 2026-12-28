import type { SlashCommand } from '@shared/types'
import { getRunner, stopRunner } from './agent/session-runner'
import { bus } from './bus'
import { readConfig } from './project-config'
import { describeAuth } from './agent/credentials'
import { requireProject } from './store/projects'
import {
  appendTranscript,
  getSessionUsage,
  requireSession,
  updateSession,
} from './store/sessions'

/**
 * The commands atlas answers itself.
 *
 * Two reasons a command ends up here.
 *
 * Claude Code withholds its terminal-UI commands from a programmatic session — `/status`, `/login`,
 * `/exit`, `/vim`, `/diff` and the rest drive the TUI, and `/status` is literally a dialog. They
 * are absent from `supportedCommands()` for that reason, not by atlas's choice, so `/status` here
 * is atlas answering in its own right rather than passing a prompt through.
 *
 * `/clear` is the other reason: the SDK offers it, but half of what it means lives in *this*
 * process. Passed through, the subprocess dropped its context while atlas went on showing the whole
 * conversation and went on resuming the same SDK session — so the command appeared to do nothing,
 * which is worse than not offering it. A command in the menu has to do the job it names.
 *
 * These win over a command of the same name from the SDK (`sessionCommands` dedupes), so the menu
 * never offers two `/clear`s with different behaviour.
 *
 * Deliberately short. Each row has to be worth more than the confusion of a command that behaves
 * almost but not quite like the one in the terminal.
 */
export const LOCAL_COMMANDS: SlashCommand[] = [
  {
    name: 'clear',
    description: 'Start fresh: empty the model’s context and fold this conversation away',
    source: 'atlas',
    kind: 'command',
  },
  {
    name: 'status',
    description: 'This session: model, credential, permissions, context and spend',
    source: 'atlas',
    kind: 'command',
  },
]

export function isLocalCommand(prompt: string): string | null {
  const match = /^\/([A-Za-z0-9_:-]+)\s*$/.exec(prompt.trim())
  const name = match?.[1]
  return name && LOCAL_COMMANDS.some((command) => command.name === name) ? name : null
}

/**
 * Run a local command, writing its output into the transcript as a notice.
 *
 * A notice rather than an assistant message, because nothing here came from the model: the
 * transcript must never show atlas's own words in the shape of an answer.
 */
export async function runLocalCommand(sessionId: string, name: string): Promise<void> {
  if (name === 'clear') return await clearSession(sessionId)
  if (name !== 'status') return
  const entry = appendTranscript(sessionId, { kind: 'notice', level: 'info', text: await statusText(sessionId) })
  bus.emit({ type: 'session.entry', sessionId, entry })
}

/**
 * `/clear`: the context the model has, and the conversation the screen shows, both start again.
 *
 * Three things have to happen together, and doing fewer than three is what made the command a lie:
 *
 * 1. the subprocess goes, because the context *is* the subprocess;
 * 2. `sdkSessionId` is forgotten, or the next turn would pass `resume` and bring the whole
 *    conversation back — the context would be cleared on screen and intact in the model;
 * 3. a `cleared` row marks the boundary, and the transcript folds everything above it away.
 *
 * The rows are not deleted. The turns happened and the money was spent, so the screen keeps a way
 * to unfold them; it is the *model* that is starting over, not the record.
 */
async function clearSession(sessionId: string): Promise<void> {
  // Before the state change, so a runner that is mid-turn cannot write its result into the
  // conversation we are about to fold away.
  await stopRunner(sessionId)
  updateSession(sessionId, { sdkSessionId: null, state: 'idle', lastError: null })

  const entry = appendTranscript(sessionId, { kind: 'cleared' })
  bus.emit({ type: 'session.entry', sessionId, entry })
  bus.emit({ type: 'session.changed', sessionId })
}

async function statusText(sessionId: string): Promise<string> {
  const session = requireSession(sessionId)
  const project = requireProject(session.projectId)
  const config = readConfig(project.root)
  const usage = getSessionUsage(sessionId)
  const live = getRunner(sessionId)

  // The credential is named by mechanism, never by value (SPEC §6) — the same rule the header
  // follows, for the same reason: a status line is a thing people paste into a bug report.
  const auth = describeAuth({ ...process.env, ...staticEnv(config?.env ?? {}) })

  const lines = [
    `session    ${session.title ?? 'untitled'} · ${session.state}${live ? '' : ' · no subprocess'}`,
    `project    ${project.name} (${session.targetKind === 'project' ? 'no ticket' : 'sub-ticket'})`,
    `cwd        ${session.cwd}`,
    `model      ${session.model ?? 'the account default'}`,
    `role       ${session.role ?? 'Claude Code (default)'}`,
    `mode       ${session.permissionMode}`,
    `credential ${auth.label}`,
    `context    ${usage.lastContextTokens.toLocaleString()} tokens on the last turn`,
    `spend      ${usage.totalCostUsd.toFixed(4)} USD over ${usage.numTurns} ${
      usage.numTurns === 1 ? 'turn' : 'turns'
    }`,
  ]
  return lines.join('\n')
}

/** As `getSessionDetail` does: never resolve a `${cmd:…}` to label a credential. */
function staticEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    out[key] = /^\$\{(env|file|cmd):/.test(value) ? '(resolved at session start)' : value
  }
  return out
}
