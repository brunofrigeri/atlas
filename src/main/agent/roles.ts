import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { AgentChoice } from '@shared/ipc'

/**
 * The role picker, read from disk and never owned (SPEC §11): the same `.claude/agents` the repo
 * already has, plus the engineer's own. atlas does not copy, version or rewrite these files — the
 * repo and the dotfiles already have git.
 *
 * A project agent of the same name shadows the user's, which is what Claude Code itself does, so
 * the picker must agree with the thing that will actually run.
 */

export function listRoles(projectRoot: string): AgentChoice[] {
  const byName = new Map<string, AgentChoice>()
  for (const choice of readDir(join(homedir(), '.claude', 'agents'), 'user')) {
    byName.set(choice.name, choice)
  }
  for (const choice of readDir(join(projectRoot, '.claude', 'agents'), 'project')) {
    byName.set(choice.name, choice)
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function readDir(dir: string, source: 'project' | 'user'): AgentChoice[] {
  if (!existsSync(dir)) return []

  const choices: AgentChoice[] = []
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.md')) continue
    try {
      const frontmatter = parseFrontmatter(readFileSync(join(dir, file), 'utf8'))
      choices.push({
        // The filename wins over a `name:` that disagrees with it: the filename is what the `agent`
        // option resolves, so a picker that showed the other one would start the wrong agent.
        name: basename(file, '.md'),
        description: frontmatter.description ?? '',
        source,
        ...(frontmatter.model ? { model: frontmatter.model } : {}),
      })
    } catch {
      // An unreadable or malformed agent file is skipped, not fatal: one bad file in a dotfiles
      // repo must not empty the picker.
    }
  }
  return choices
}

/**
 * Enough YAML for the three keys an agent file actually uses. A real parser would pull a dependency
 * in to read `name:`, `description:` and `model:` — and would still have to decide what to do with
 * everything else, which is: ignore it.
 */
export function parseFrontmatter(text: string): Record<string, string> {
  if (!text.startsWith('---')) return {}
  const end = text.indexOf('\n---', 3)
  if (end === -1) return {}

  const out: Record<string, string> = {}
  for (const line of text.slice(3, end).split('\n')) {
    const match = /^([a-zA-Z_-]+):\s*(.*)$/.exec(line)
    if (!match) continue
    const [, key, raw] = match
    if (!key || raw === undefined) continue
    out[key] = raw.trim().replace(/^['"]|['"]$/g, '')
  }
  return out
}
