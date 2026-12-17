import { copyFileSync, cpSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { untrackedCandidates } from './git'

/**
 * The copy manifest: the untracked files a new worktree needs in order to run — `.env` and
 * friends. This is requirement 3 of the whole app, so it is its own module with its own tests.
 *
 * Patterns are matched against git's own list of untracked-and-ignored paths rather than a
 * filesystem walk. Walking would mean descending into `node_modules`; git already knows the answer
 * and collapses whole ignored directories to one entry.
 */

/** `*` and `?` only. No `**` — a manifest entry is a path or a filename pattern, not a tree query. */
function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^${escaped.replaceAll('*', '[^/]*').replaceAll('?', '[^/]')}$`)
}

export function matchPattern(pattern: string, path: string): boolean {
  if (pattern === path) return true
  // A trailing slash means "this directory and everything in it".
  if (pattern.endsWith('/') && path.startsWith(pattern)) return true
  if (!pattern.includes('*') && !pattern.includes('?')) return false
  return patternToRegExp(pattern).test(path)
}

/**
 * Resolve the manifest to concrete relative paths in `root`.
 *
 * A pattern that matches nothing in git's list but names something that exists is still copied:
 * when a whole directory is ignored, git reports only the directory, so `.claude/settings.local.json`
 * inside an ignored `.claude/` would otherwise be invisible.
 */
export async function resolveManifest(root: string, patterns: string[]): Promise<string[]> {
  const candidates = await untrackedCandidates(root)
  const resolved = new Set<string>()

  for (const pattern of patterns) {
    const matches = candidates.filter((candidate) => matchPattern(pattern, candidate))
    if (matches.length > 0) {
      for (const match of matches) resolved.add(match)
      continue
    }
    const hasWildcard = pattern.includes('*') || pattern.includes('?')
    if (!hasWildcard && existsSync(join(root, pattern))) resolved.add(pattern)
  }

  return [...resolved].sort()
}

export interface CopyResult {
  copied: string[]
  skipped: Array<{ path: string; reason: string }>
}

/**
 * Copy resolved paths from the main checkout into the worktree, preserving mode.
 *
 * `tracked` is the set of paths git already provides in the worktree. Overwriting one of those with
 * the main checkout's copy would silently stamp uncommitted local edits onto a fresh branch, so
 * they are skipped and reported.
 */
export function copyIntoWorktree(
  root: string,
  worktreePath: string,
  paths: string[],
  tracked: Set<string>,
): CopyResult {
  const result: CopyResult = { copied: [], skipped: [] }

  for (const relative of paths) {
    if (tracked.has(relative)) {
      result.skipped.push({ path: relative, reason: 'tracked in the worktree' })
      continue
    }

    const from = join(root, relative)
    const to = join(worktreePath, relative)
    if (!existsSync(from)) {
      result.skipped.push({ path: relative, reason: 'gone from the main checkout' })
      continue
    }

    try {
      mkdirSync(dirname(to), { recursive: true })
      if (statSync(from).isDirectory()) {
        cpSync(from, to, { recursive: true, preserveTimestamps: true })
      } else {
        // copyFileSync keeps the mode, which matters for anything executable in `credentials/`.
        copyFileSync(from, to)
      }
      result.copied.push(relative)
    } catch (error) {
      result.skipped.push({ path: relative, reason: (error as Error).message })
    }
  }

  return result
}
