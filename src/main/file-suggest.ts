import { execa } from 'execa'
import { subsequenceScore } from '@shared/palette-filter'

/**
 * Paths for the composer's `@` completion, from the session's own working directory.
 *
 * `git ls-files -co --exclude-standard` rather than a directory walk: it is one subprocess, it
 * already respects `.gitignore`, and it will not spend a second descending into `node_modules`.
 * Untracked-but-not-ignored files are included because a file you just created is exactly the one
 * you want to point the model at.
 *
 * The listing is cached per directory for a few seconds. A keystroke-per-subprocess autocomplete in
 * a repo of forty thousand files is how you make typing feel slow.
 */

const TTL_MS = 5_000
const LIMIT = 20

interface Listing {
  paths: string[]
  at: number
}

const cache = new Map<string, Listing>()

async function listing(cwd: string): Promise<string[]> {
  const hit = cache.get(cwd)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.paths

  const { stdout, exitCode } = await execa(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd, reject: false },
  )
  // Not a repo, or git is unhappy: an empty menu, never a thrown error into a keystroke handler.
  const paths = exitCode === 0 ? stdout.split('\0').filter(Boolean) : []
  cache.set(cwd, { paths, at: Date.now() })
  return paths
}

export async function suggestFiles(cwd: string, query: string): Promise<string[]> {
  const paths = await listing(cwd)
  const needle = query.toLowerCase()
  if (!needle) return paths.slice(0, LIMIT)

  const scored: { path: string; score: number }[] = []
  for (const path of paths) {
    const lower = path.toLowerCase()
    // The basename is what people type, so a match there outranks one in a directory further up:
    // typing `chat` should offer `screens/Chat.tsx` before `docs/architecture-chat-notes.md`.
    const base = lower.slice(lower.lastIndexOf('/') + 1)
    const onBase = subsequenceScore(base, needle)
    const onPath = subsequenceScore(lower, needle)
    if (onBase !== null) scored.push({ path, score: onBase })
    else if (onPath !== null) scored.push({ path, score: onPath + 1_000_000 })
  }

  scored.sort((a, b) => a.score - b.score || a.path.length - b.path.length)
  return scored.slice(0, LIMIT).map((entry) => entry.path)
}

/** Dropped when a session's files change under it in a way the TTL would hide for too long. */
export function forgetFileListing(cwd: string): void {
  cache.delete(cwd)
}
