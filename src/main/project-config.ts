import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { z } from 'zod'
import type { ProjectConfig, UntrackedCandidate } from '@shared/types'
import { untrackedCandidates } from './git'

/**
 * `<root>/.atlas/config.json` (SPEC §7.1) — the project's own settings, living with the repo rather
 * than in the database, so a project keeps them when it is removed from atlas and added again.
 *
 * The file is the truth. Anything cached in SQLite is a copy for list queries.
 */

export const ATLAS_DIR = '.atlas'

const overlaySchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  expectUpstreamBlob: z.string().optional(),
})

const configSchema = z.object({
  version: z.literal(1),
  defaultBranch: z.string().min(1),
  remote: z.string().min(1),
  worktreeDir: z.string().min(1),
  branchPrefix: z.string(),
  branchTemplate: z.string().min(1),
  copy: z.array(z.string()),
  overlays: z.array(overlaySchema),
  postCreate: z.array(z.string()),
  editor: z.string(),
  env: z.record(z.string(), z.string()),
  autoRebaseDependents: z.boolean(),
  // Defaulted, not required: every config.json written before the review chooser existed is still
  // a valid file, and a migration that rewrites someone's config to add an empty array is a
  // migration that can only go wrong.
  reviewSkills: z.array(z.string()).default([]),
  /**
   * The branch a ticket reaches for human QA before its PR merges (chronos calls it `staging`).
   * Empty — the default — means this repo has no such step, and the `qa` status never appears.
   */
  qaBranch: z.string().default(''),
})

export function configPath(root: string): string {
  return join(root, ATLAS_DIR, 'config.json')
}

/**
 * Defaults for a repo we have not seen before. The install command is inferred from the lockfile
 * that is actually there: guessing `pnpm install` in an npm repo would fail the first worktree
 * someone creates, which is the worst possible first impression.
 */
export function defaultConfig(
  root: string,
  facts: { defaultBranch?: string | null; remote?: string | null; qaBranch?: string | null },
): ProjectConfig {
  const has = (file: string) => existsSync(join(root, file))

  let postCreate: string[] = []
  if (has('pnpm-lock.yaml')) postCreate = ['pnpm install']
  else if (has('bun.lock') || has('bun.lockb')) postCreate = ['bun install']
  else if (has('yarn.lock')) postCreate = ['yarn install']
  else if (has('package-lock.json')) postCreate = ['npm ci']

  return {
    version: 1,
    defaultBranch: facts.defaultBranch ?? 'main',
    remote: facts.remote ?? 'origin',
    worktreeDir: '.worktrees',
    branchPrefix: 'feature/',
    branchTemplate: '{prefix}{key}-{slug}',
    // The three that are nearly always needed and nearly always untracked. Everything else is
    // opt-in through the manifest checklist, because copying blind is how a stale build directory
    // ends up in a fresh worktree.
    copy: ['.env', '.env.*.local', '.claude/settings.local.json'],
    overlays: [],
    postCreate,
    editor: 'code',
    env: {},
    autoRebaseDependents: false,
    // Whatever review skill the repo already has, in the order a reviewer would reach for it.
    // Nothing is invented: a name that is not on disk simply does not appear in the chooser.
    reviewSkills: ['code-review', 'security-review'].filter((name) =>
      has(join('.claude', 'skills', name, 'SKILL.md')),
    ),
    // Only set where such a branch actually exists: inventing one would put every ticket's `qa`
    // check behind a ref that never resolves.
    qaBranch: facts.qaBranch ?? '',
  }
}

/** Reads the file; returns null when it does not exist. Throws when it exists and is invalid. */
export function readConfig(root: string): ProjectConfig | null {
  const file = configPath(root)
  if (!existsSync(file)) return null

  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${(error as Error).message}`)
  }

  const parsed = configSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new Error(`${file} is invalid: ${issue?.path.join('.')} — ${issue?.message}`)
  }
  return parsed.data
}

export function writeConfig(root: string, config: ProjectConfig): ProjectConfig {
  const validated = configSchema.parse(config)
  mkdirSync(join(root, ATLAS_DIR), { recursive: true })
  writeFileSync(configPath(root), `${JSON.stringify(validated, null, 2)}\n`, 'utf8')
  return validated
}

/** Reads, creating the file with defaults the first time. */
export function ensureConfig(
  root: string,
  facts: { defaultBranch?: string | null; remote?: string | null; qaBranch?: string | null },
): ProjectConfig {
  return readConfig(root) ?? writeConfig(root, defaultConfig(root, facts))
}

/**
 * `.atlas/` is excluded through `.git/info/exclude` rather than `.gitignore`: the repo belongs to a
 * team, and atlas must not add a line to a tracked file in every project it touches.
 */
export function excludeAtlasDir(gitDir: string): void {
  const file = join(gitDir, 'info', 'exclude')
  const line = `/${ATLAS_DIR}/`
  try {
    const current = existsSync(file) ? readFileSync(file, 'utf8') : ''
    if (current.split('\n').some((l) => l.trim() === line)) return
    mkdirSync(join(gitDir, 'info'), { recursive: true })
    appendFileSync(file, `${current.endsWith('\n') || !current ? '' : '\n'}${line}\n`, 'utf8')
  } catch {
    // A read-only or unusual git dir is not a reason to refuse the project; the directory just
    // shows up as untracked until the user excludes it themselves.
  }
}

/** `~` only, and only at the start — the one form that actually appears in these config files. */
export function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith(`~${sep}`) || path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}

/**
 * The copy-manifest checklist. Noise that is never worth copying is filtered here rather than in
 * the UI, so every caller gets the same list.
 */
const CANDIDATE_DENYLIST = [
  'node_modules/',
  '.worktrees/',
  '.git/',
  'ios/',
  'android/',
  '.expo/',
  'dist/',
  'build/',
  'out/',
  '.next/',
  'coverage/',
  '.e2e/',
  '.DS_Store',
]

export async function copyCandidates(
  root: string,
  manifest: string[],
): Promise<UntrackedCandidate[]> {
  const paths = await untrackedCandidates(root)
  const selected = new Set(manifest)

  return paths
    .filter((p) => !CANDIDATE_DENYLIST.some((deny) => p === deny || p.startsWith(deny)))
    .map((path) => {
      let bytes = 0
      let kind: 'file' | 'dir' = path.endsWith('/') ? 'dir' : 'file'
      try {
        const stat = statSync(join(root, path))
        kind = stat.isDirectory() ? 'dir' : 'file'
        bytes = stat.isDirectory() ? 0 : stat.size
      } catch {
        // Listed by git but gone from disk between the two calls; report it with no size.
      }
      return { path, kind, bytes, selected: selected.has(path) }
    })
    .sort((a, b) => a.path.localeCompare(b.path))
}

/**
 * A literal secret in `config.json` is the one thing this file must never hold — `.atlas/` is
 * git-excluded, but an excluded file is still a file someone can commit by hand or copy into a
 * gist. Values must indirect through `${file:…}`, `${env:…}` or `${cmd:…}` (see
 * `agent/credentials.ts`, which resolves them at session start).
 */
export function looksLikeLiteralSecret(value: string): boolean {
  if (/^\$\{(file|env|cmd):/.test(value)) return false
  return value.length >= 20 && /[A-Za-z0-9_\-+/=]{20,}/.test(value)
}
