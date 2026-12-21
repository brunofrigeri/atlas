import type { SlashCommand } from '@shared/types'
import { getRunner } from './agent/session-runner'
import { bus } from './bus'
import { readConfig } from './project-config'
import { describeAuth } from './agent/credentials'
import { requireProject } from './store/projects'
import { appendTranscript, getSessionUsage, requireSession } from './store/sessions'

/**
 * The commands atlas answers itself.
 *
 * Claude Code withholds its terminal-UI commands from a programmatic session — `/status`, `/login`,
 * `/exit`, `/vim`, `/diff` and the rest drive the TUI, and `/status` is literally a dialog. They
 * are absent from `supportedCommands()` for that reason, not by atlas's choice, so anything here is
 * atlas answering in its own right rather than passing a prompt through.
 *
 * Deliberately short. Each row has to be worth more than the confusion of a command that behaves
 * almost but not quite like the one in the terminal.
 */
export const LOCAL_COMMANDS: SlashCommand[] = [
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
  if (name !== 'status') return
  const entry = appendTranscript(sessionId, { kind: 'notice', level: 'info', text: await statusText(sessionId) })
  bus.emit({ type: 'session.entry', sessionId, entry })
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
