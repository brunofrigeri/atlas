import { execa } from 'execa'

/**
 * Every `gh` call atlas makes. Nothing else shells out to the GitHub CLI.
 *
 * `gh` is not required: a project with no `gh` installed, or not logged in, must still do everything
 * else. So every function here reports a missing or unauthenticated CLI as a result the UI can show,
 * never as a thrown error that reaches someone as a stack trace.
 */

export interface GhResult<T> {
  ok: boolean
  value?: T
  /** A sentence for the UI. `gh` writes usable messages; they are passed through rather than reworded. */
  error?: string
}

async function gh(args: string[], cwd: string): Promise<GhResult<string>> {
  try {
    const { exitCode, stdout, stderr } = await execa('gh', args, { cwd, reject: false })
    if (exitCode === 0) return { ok: true, value: stdout.trim() }
    return { ok: false, error: (stderr || stdout).trim() || `gh exited ${exitCode}` }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // ENOENT is the common one and deserves the sentence that tells you what to do about it.
    return {
      ok: false,
      error: /ENOENT/.test(message) ? 'the GitHub CLI (gh) is not installed' : message,
    }
  }
}

export async function isAvailable(cwd: string): Promise<boolean> {
  const result = await gh(['auth', 'status'], cwd)
  return result.ok
}

export interface PullRequest {
  number: number
  url: string
  state: string
  isDraft: boolean
  baseRefName: string
  headRefName: string
  title: string
}

const PR_FIELDS = 'number,url,state,isDraft,baseRefName,headRefName,title'

/** The open PR for a branch, if there is one. "No PR" is a null value, not a failure. */
export async function prForBranch(cwd: string, branch: string): Promise<GhResult<PullRequest | null>> {
  const result = await gh(['pr', 'list', '--head', branch, '--state', 'open', '--json', PR_FIELDS], cwd)
  if (!result.ok) return { ok: false, error: result.error }
  try {
    const list = JSON.parse(result.value || '[]') as PullRequest[]
    return { ok: true, value: list[0] ?? null }
  } catch {
    return { ok: false, error: 'could not read gh output' }
  }
}

/**
 * Opens a **draft** PR against `base` (SPEC §7).
 *
 * Draft because a dependent's PR against its base branch is not a thing anyone should be asked to
 * review until the base has landed and it has been retargeted — and because a stack of five
 * review-ready PRs that all depend on each other is a way to waste a reviewer's afternoon.
 */
export async function createDraftPr(
  cwd: string,
  options: { base: string; title: string; body: string },
): Promise<GhResult<PullRequest | null>> {
  const result = await gh(
    [
      'pr',
      'create',
      '--draft',
      '--base',
      options.base,
      '--title',
      options.title,
      '--body',
      options.body,
    ],
    cwd,
  )
  if (!result.ok) return { ok: false, error: result.error }
  // `gh pr create` prints the URL; the structured record comes from a follow-up read so the caller
  // gets the same shape it would from `prForBranch`.
  return { ok: true, value: null }
}

/** Retargets an open PR, for when a dependent's base merges (SPEC §7). */
export async function retargetPr(cwd: string, branch: string, base: string): Promise<GhResult<string>> {
  return gh(['pr', 'edit', branch, '--base', base], cwd)
}

/** Takes a PR out of draft. Never called automatically — it is what asks a person to review. */
export async function markReady(cwd: string, branch: string): Promise<GhResult<string>> {
  return gh(['pr', 'ready', branch], cwd)
}
