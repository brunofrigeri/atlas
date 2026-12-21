import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { SlashCommand } from '@shared/types'
import { listSkills } from './skills'

/**
 * What `/` offers in the composer: the same two things `claude` resolves in this checkout — the
 * skills on disk and the custom commands in `.claude/commands`.
 *
 * Built-ins (`/clear`, `/compact`, `/config`) are deliberately absent. They are the CLI's own, and
 * sending one as a prompt through the SDK does nothing: offering a command that silently no-ops is
 * worse than not offering it.
 *
 * Project shadows user, exactly as Claude Code resolves them.
 */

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
