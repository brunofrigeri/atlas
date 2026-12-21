import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { parseFrontmatter } from './roles'

/**
 * Skills, read from disk and never owned (SPEC §11). One source feeds the role picker, the context
 * picker and the review chooser — so this is where the review chooser's options come from, and it
 * reads the same `.claude/skills` the model itself will resolve.
 *
 * A skill is a directory with a `SKILL.md` in it. The directory name is the skill's name, because
 * the directory name is what `/name` resolves — a `name:` in the frontmatter that disagrees would
 * send the chooser's label and the thing that actually runs in different directions.
 */

export interface SkillOnDisk {
  name: string
  description: string
  source: 'project' | 'user' | 'plugin'
  path: string
}

export function listSkills(projectRoot: string): SkillOnDisk[] {
  const byName = new Map<string, SkillOnDisk>()
  // Later sources shadow earlier ones, in the same order Claude Code resolves them: a plugin's
  // skill is overridden by the engineer's own, and the project's wins over both.
  for (const skill of pluginSkills()) byName.set(skill.name, skill)
  for (const skill of readSkillDir(join(homedir(), '.claude', 'skills'), 'user')) {
    byName.set(skill.name, skill)
  }
  for (const skill of readSkillDir(join(projectRoot, '.claude', 'skills'), 'project')) {
    byName.set(skill.name, skill)
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function readSkillDir(dir: string, source: SkillOnDisk['source']): SkillOnDisk[] {
  if (!existsSync(dir)) return []

  const skills: SkillOnDisk[] = []
  for (const entry of safeReadDir(dir)) {
    const path = join(dir, entry, 'SKILL.md')
    if (!existsSync(path)) continue
    try {
      const frontmatter = parseFrontmatter(readFileSync(path, 'utf8'))
      skills.push({
        name: basename(entry),
        description: frontmatter.description ?? '',
        source,
        path,
      })
    } catch {
      // One unreadable SKILL.md must not empty the chooser.
    }
  }
  return skills
}

/** `~/.claude/plugins/<plugin>/skills/<skill>/SKILL.md`, flattened into the same list. */
function pluginSkills(): SkillOnDisk[] {
  const root = join(homedir(), '.claude', 'plugins')
  if (!existsSync(root)) return []

  const skills: SkillOnDisk[] = []
  for (const plugin of safeReadDir(root)) {
    skills.push(...readSkillDir(join(root, plugin, 'skills'), 'plugin'))
  }
  return skills
}

function safeReadDir(dir: string): string[] {
  try {
    return readdirSync(dir).filter((entry) => {
      try {
        return statSync(join(dir, entry)).isDirectory()
      } catch {
        return false
      }
    })
  } catch {
    return []
  }
}
