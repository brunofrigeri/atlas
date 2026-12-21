import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, relative } from 'node:path'
import { execa } from 'execa'
import type {
  Capability,
  CapabilityDetail,
  CapabilityOverride,
  CapabilityRun,
} from '@shared/types'
import { parseFrontmatter } from './agent/roles'
import { openDb } from './db'
import { requireProject } from './store/projects'

/**
 * Agents, skills and commands (SPEC §11): read from disk, never owned.
 *
 * One source feeds the role picker, the context picker and the review chooser, and this is it —
 * which is why the resolution order here has to match what Claude Code itself does: a project file
 * shadows the engineer's, which shadows a plugin's. A list that disagreed with the thing that
 * actually runs would be worse than no list.
 *
 * Usage is attributed from data already in the event stream. Nothing here writes a counter.
 */

export type Kind = Capability['kind']

interface FileOnDisk {
  name: string
  path: string
  source: Capability['source']
}

/* ------------------------------------------------------------- the files */

/** `agents/<name>.md` and `commands/<name>.md` are flat; `skills/<name>/SKILL.md` is a directory. */
function readFlat(dir: string, source: Capability['source']): FileOnDisk[] {
  const out: FileOnDisk[] = []
  for (const entry of safeReadDir(dir, 'file')) {
    if (!entry.endsWith('.md')) continue
    out.push({ name: basename(entry, '.md'), path: join(dir, entry), source })
  }
  return out
}

function readSkillDirs(dir: string, source: Capability['source']): FileOnDisk[] {
  const out: FileOnDisk[] = []
  for (const entry of safeReadDir(dir, 'dir')) {
    const path = join(dir, entry, 'SKILL.md')
    if (existsSync(path)) out.push({ name: entry, path, source })
  }
  return out
}

function safeReadDir(dir: string, want: 'file' | 'dir'): string[] {
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir).filter((entry) => {
      try {
        const stat = statSync(join(dir, entry))
        return want === 'dir' ? stat.isDirectory() : stat.isFile()
      } catch {
        return false
      }
    })
  } catch {
    return []
  }
}

/** Every file of one kind, keyed by name, later sources shadowing earlier ones. */
function filesOfKind(projectRoot: string, kind: Kind): Map<string, FileOnDisk> {
  const dir = kind === 'agent' ? 'agents' : kind === 'skill' ? 'skills' : 'commands'
  const read = kind === 'skill' ? readSkillDirs : readFlat

  const byName = new Map<string, FileOnDisk>()
  const plugins = join(homedir(), '.claude', 'plugins')
  for (const plugin of safeReadDir(plugins, 'dir')) {
    for (const file of read(join(plugins, plugin, dir), 'plugin')) byName.set(file.name, file)
  }
  for (const file of read(join(homedir(), '.claude', dir), 'user')) byName.set(file.name, file)
  for (const file of read(join(projectRoot, '.claude', dir), 'project')) byName.set(file.name, file)
  return byName
}

/** What a name shadows, if anything — read before the project copy wins, for the callout. */
function shadowedBy(projectRoot: string, kind: Kind, name: string): FileOnDisk | null {
  const dir = kind === 'agent' ? 'agents' : kind === 'skill' ? 'skills' : 'commands'
  const read = kind === 'skill' ? readSkillDirs : readFlat

  const user = read(join(homedir(), '.claude', dir), 'user').find((file) => file.name === name)
  if (user) return user

  const plugins = join(homedir(), '.claude', 'plugins')
  for (const plugin of safeReadDir(plugins, 'dir')) {
    const found = read(join(plugins, plugin, dir), 'plugin').find((file) => file.name === name)
    if (found) return found
  }
  return null
}

/* -------------------------------------------------------------- the usage */

interface UsageRow {
  name: string
  runs: number
  runs_this_week: number
  spend: number
  last_used: string | null
}

/**
 * Agent runs: one per session that chose that role.
 *
 * Spend here is exact — a role is a property of the whole session, so the session's cost *is* the
 * agent's cost.
 */
function agentUsage(since: string): Map<string, UsageRow> {
  const rows = openDb()
    .prepare(
      `SELECT s.role AS name,
              COUNT(*) AS runs,
              SUM(CASE WHEN s.started_at >= ? THEN 1 ELSE 0 END) AS runs_this_week,
              COALESCE(SUM(u.total_cost_usd), 0) AS spend,
              MAX(s.last_activity_at) AS last_used
         FROM sessions s
         LEFT JOIN session_usage u ON u.session_id = s.id
        WHERE s.role IS NOT NULL AND s.role != ''
        GROUP BY s.role`,
    )
    .all(since) as UsageRow[]
  return new Map(rows.map((row) => [row.name, row]))
}

/**
 * Skill runs: one per `Skill` tool call in any transcript.
 *
 * `json_extract` over the stored payload rather than a column of its own: the transcript is already
 * the record of what happened, and a counter maintained alongside it is a counter that can disagree
 * with it. Spend is the session's, which over-attributes when a session ran several skills — the
 * UI says so.
 */
function skillUsage(since: string): Map<string, UsageRow> {
  const rows = openDb()
    .prepare(
      `SELECT json_extract(e.payload, '$.input.skill') AS name,
              COUNT(*) AS runs,
              SUM(CASE WHEN e.created_at >= ? THEN 1 ELSE 0 END) AS runs_this_week,
              COALESCE(SUM(u.total_cost_usd), 0) AS spend,
              MAX(e.created_at) AS last_used
         FROM session_events e
         LEFT JOIN session_usage u ON u.session_id = e.session_id
        WHERE e.kind = 'tool'
          AND json_extract(e.payload, '$.name') = 'Skill'
          AND name IS NOT NULL
        GROUP BY name`,
    )
    .all(since) as UsageRow[]
  return new Map(rows.map((row) => [row.name, row]))
}

/** A slash command leaves no trace of its own in the stream, so commands are always listed unused. */
const NO_USAGE: Map<string, UsageRow> = new Map()

function usageFor(kind: Kind, since: string): Map<string, UsageRow> {
  if (kind === 'agent') return agentUsage(since)
  if (kind === 'skill') return skillUsage(since)
  return NO_USAGE
}

function weekAgo(): string {
  return new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
}

/* ------------------------------------------------------------- the lists */

export function listCapabilities(projectId: string): Capability[] {
  const project = requireProject(projectId)
  const since = weekAgo()
  const out: Capability[] = []

  for (const kind of ['agent', 'skill', 'command'] as Kind[]) {
    const usage = usageFor(kind, since)
    for (const file of filesOfKind(project.root, kind).values()) {
      const frontmatter = readFrontmatter(file.path)
      const used = usage.get(file.name)
      out.push({
        name: file.name,
        kind,
        description: frontmatter.description ?? '',
        source: file.source,
        path: file.path,
        ...(frontmatter.model ? { model: frontmatter.model } : {}),
        runs: used?.runs ?? 0,
        runsThisWeek: used?.runs_this_week ?? 0,
        sessionSpendUsd: used?.spend ?? 0,
        lastUsedAt: used?.last_used ?? null,
      })
    }
  }

  // Unused capabilities stay listed, dimmed by the UI (SPEC §11) — the point of the screen is to
  // see what you have, and hiding the unused half answers the wrong question.
  return out.sort(
    (a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name),
  )
}

function readFrontmatter(path: string): Record<string, string> {
  try {
    return parseFrontmatter(readFileSync(path, 'utf8'))
  } catch {
    return {}
  }
}

export async function capabilityDetail(
  projectId: string,
  kind: Kind,
  name: string,
): Promise<CapabilityDetail | null> {
  const project = requireProject(projectId)
  const capability = listCapabilities(projectId).find(
    (entry) => entry.kind === kind && entry.name === name,
  )
  if (!capability) return null

  const text = readText(capability.path)
  return {
    capability,
    frontmatter: parseFrontmatter(text),
    body: bodyOf(text),
    override: await overrideOf(project.root, capability),
    recentRuns: recentRuns(kind, name),
  }
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

/** Everything after the frontmatter block, which is what the detail view renders. */
export function bodyOf(text: string): string {
  if (!text.startsWith('---')) return text
  const end = text.indexOf('\n---', 3)
  if (end === -1) return text
  return text.slice(end + 4).replace(/^\n+/, '')
}

/**
 * The override callout. Two separate questions, both worth answering:
 *
 * - does this file shadow another copy of the same name, and where is that copy;
 * - and is this file different from what the repository's own history has.
 *
 * The second is the one that goes stale silently: an override written against last month's upstream
 * keeps working until the day it does not.
 */
async function overrideOf(root: string, capability: Capability): Promise<CapabilityOverride> {
  const shadowed = shadowedBy(root, capability.kind, capability.name)
  const base: CapabilityOverride = {
    shadows: shadowed?.source === 'user' || shadowed?.source === 'plugin' ? shadowed.source : null,
    shadowedPath: shadowed?.path ?? null,
    gitState: 'unknown',
    diff: null,
  }
  // Only a file inside the project has a git answer; `~/.claude` is the engineer's own repo, if any.
  if (capability.source !== 'project') return base

  const rel = relative(root, capability.path)
  try {
    const status = await execa('git', ['status', '--porcelain', '--', rel], {
      cwd: root,
      reject: false,
    })
    const line = status.stdout.trim()
    if (!line) return { ...base, gitState: 'clean' }
    if (line.startsWith('??')) return { ...base, gitState: 'untracked' }

    const diff = await execa('git', ['diff', '--', rel], { cwd: root, reject: false })
    return { ...base, gitState: 'modified', diff: diff.stdout.trim() || null }
  } catch {
    return base
  }
}

function recentRuns(kind: Kind, name: string): CapabilityRun[] {
  if (kind === 'agent') {
    return openDb()
      .prepare(
        `SELECT s.id AS sessionId, s.project_id AS projectId,
                COALESCE(s.title, 'a session') AS title,
                s.last_activity_at AS at, COALESCE(u.total_cost_usd, 0) AS costUsd
           FROM sessions s LEFT JOIN session_usage u ON u.session_id = s.id
          WHERE s.role = ? ORDER BY s.last_activity_at DESC LIMIT 10`,
      )
      .all(name) as CapabilityRun[]
  }
  if (kind === 'skill') {
    return openDb()
      .prepare(
        `SELECT s.id AS sessionId, s.project_id AS projectId,
                COALESCE(s.title, 'a session') AS title,
                e.created_at AS at, COALESCE(u.total_cost_usd, 0) AS costUsd
           FROM session_events e
           JOIN sessions s ON s.id = e.session_id
           LEFT JOIN session_usage u ON u.session_id = e.session_id
          WHERE e.kind = 'tool'
            AND json_extract(e.payload, '$.name') = 'Skill'
            AND json_extract(e.payload, '$.input.skill') = ?
          ORDER BY e.created_at DESC LIMIT 10`,
      )
      .all(name) as CapabilityRun[]
  }
  return []
}

/**
 * `Edit` writes the file in place, with the frontmatter validated first (SPEC §11).
 *
 * Validated, not rewritten: the file belongs to the repo or to the dotfiles, and a save that
 * reformatted someone's YAML would show up as a spurious diff in their git history. The check is
 * only that the block parses and still has the keys that make the file resolvable.
 */
export async function writeCapability(
  projectId: string,
  kind: Kind,
  name: string,
  text: string,
): Promise<CapabilityDetail | null> {
  const capability = listCapabilities(projectId).find(
    (entry) => entry.kind === kind && entry.name === name,
  )
  if (!capability) throw new Error(`no ${kind} called ${name}`)

  if (!text.startsWith('---') || text.indexOf('\n---', 3) === -1) {
    throw new Error('the file must start with a `---` frontmatter block')
  }
  const frontmatter = parseFrontmatter(text)
  if (!frontmatter.description) {
    // Without a description the picker shows a blank line, and this is the one key every kind of
    // capability file actually uses.
    throw new Error('frontmatter needs a `description:`')
  }

  writeFileSync(capability.path, text.endsWith('\n') ? text : `${text}\n`, 'utf8')
  // Re-read rather than patch the copy in memory: the override callout and the git state are both
  // answers about the file as it now is on disk.
  return capabilityDetail(projectId, kind, name)
}
