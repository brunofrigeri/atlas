import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { SlashCommand } from '@shared/types'
import { listSkills } from './skills'
import { requireProject } from '../store/projects'
import { requireSession } from '../store/sessions'
import { getRunner, startRunner } from './session-runner'
import { LOCAL_COMMANDS } from '../session-status'

/**
 * What `/` offers in the composer.
 *
 * The list belongs to Claude Code, not to atlas: a running session is asked for it directly
 * (`Query.supportedCommands()`), which is the only way to get the built-ins — `/status`, `/usage`,
 * `/context`, `/compact` and the rest — along with skills, plugin and MCP commands, resolved for
 * that working directory. An earlier version of this file deliberately left the built-ins out on
 * the grounds that they are the CLI's own; they are, and the CLI is exactly what is running.
 *
 * The disk scan below is the fallback for a session that has not started yet, where no subprocess
 * exists to ask. It finds the half that is on disk: skills and `.claude/commands`, project
 * shadowing user, as Claude Code resolves them.
 */

export async function sessionCommands(
  sessionId: string,
  options: { warm?: boolean } = {},
): Promise<SlashCommand[]> {
  const session = requireSession(sessionId)
  /*
   * `warm` starts the subprocess if it is not already running, so the menu can show the built-ins
   * before the first message. Starting Claude Code spends no tokens — nothing is billed until a
   * prompt is sent — so this does not break the rule the composer states ("the subprocess starts
   * with your first message"): what that protects is your money, and opening a menu is a deliberate
   * act that costs none of it.
   */
  const runner = getRunner(sessionId) ?? (options.warm ? await startRunner(sessionId) : null)
  const live = await runner?.supportedCommands()
  if (live) {
    return [...LOCAL_COMMANDS, ...live
      // A name atlas answers itself wins. `/clear` exists on both sides, and the SDK's own row would
      // otherwise sit in the menu promising behaviour this process has taken over (`LOCAL_COMMANDS`).
      .filter((command) => !LOCAL_COMMANDS.some((local) => local.name === command.name))
      .map((command) => ({
        name: command.name,
        description: command.description,
        source: command.builtin ? ('builtin' as const) : ('unknown' as const),
        // The SDK does not say whether a non-builtin came from a skill or a command file, and
        // guessing would put a wrong label on a real row.
        kind: 'command' as const,
        ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
        ...(command.aliases?.length ? { aliases: command.aliases } : {}),
      }))
      ].sort((a, b) => a.name.localeCompare(b.name))
  }

  const project = requireProject(session.projectId)
  return [
    ...LOCAL_COMMANDS,
    ...slashCommands(project.root).filter(
      (command) => !LOCAL_COMMANDS.some((local) => local.name === command.name),
    ),
  ].sort((a, b) => a.name.localeCompare(b.name))
}

export function slashCommands(projectRoot: string): SlashCommand[] {
  const byName = new Map<string, SlashCommand>()

  for (const command of commandsIn(join(homedir(), '.claude', 'commands'), 'user')) {
    byName.set(command.name, command)
  }
  for (const command of commandsIn(join(projectRoot, '.claude', 'commands'), 'project')) {
    byName.set(command.name, command)
  }

  for (const skill of listSkills(projectRoot)) {
    byName.set(skill.name, {
      name: skill.name,
      description: skill.description,
      source: skill.source,
      kind: 'skill',
    })
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * `.claude/commands/<name>.md`, plus one level of nesting as `<dir>:<name>` — the form Claude Code
 * itself uses for a namespaced command. Deeper nesting is not walked: nobody has it, and a
 * recursive read of an unknown directory on every keystroke is not worth the one person who might.
 */
function commandsIn(dir: string, source: SlashCommand['source']): SlashCommand[] {
  if (!existsSync(dir)) return []

  const out: SlashCommand[] = []
  for (const entry of safeEntries(dir)) {
    const path = join(dir, entry)
    if (entry.endsWith('.md')) {
      out.push(describe(basename(entry, '.md'), path, source))
      continue
    }
    if (!isDir(path)) continue
    for (const nested of safeEntries(path)) {
      if (!nested.endsWith('.md')) continue
      out.push(describe(`${entry}:${basename(nested, '.md')}`, join(path, nested), source))
    }
  }
  return out
}

/**
 * The `description:` from the frontmatter, or the first line of prose. A command file is a prompt
 * written for a human to recognise, so its first line is nearly always a usable summary.
 */
function describe(name: string, path: string, source: SlashCommand['source']): SlashCommand {
  let description = ''
  try {
    const text = readFileSync(path, 'utf8')
    const fromFrontmatter = /^---\r?\n[\s\S]*?^description:\s*(.+)$/m.exec(text)
    description = (fromFrontmatter?.[1] ?? firstProseLine(text)).trim()
  } catch {
    // An unreadable command file still has a usable name; it just has nothing to say about itself.
  }
  return { name, description, source, kind: 'command' }
}

function firstProseLine(text: string): string {
  const body = text.startsWith('---') ? text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '') : text
  for (const line of body.split('\n')) {
    const trimmed = line.replace(/^#+\s*/, '').trim()
    if (trimmed) return trimmed
  }
  return ''
}

function safeEntries(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
