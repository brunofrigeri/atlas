import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { execa } from 'execa'
import { simpleGit, type SimpleGit } from 'simple-git'

/**
 * Every git call atlas makes. Nothing else in the app shells out to git.
 *
 * Two rules this module exists to enforce:
 *   - Paths are always absolute and always passed as arguments, never interpolated into a shell
 *     string. A branch or a path can contain anything.
 *   - Nothing here ever writes to a remote. No push, no force-push, no branch deletion on the
 *     remote (SPEC §7).
 */

/**
 * Deliberately not `trimmed: true`. `git status --porcelain` encodes the staged/unstaged state in
 * the first two columns, and a space is a meaningful value there: trimming the output eats the
 * leading space of the first line and takes a character of the filename with it.
 */
function git(cwd: string): SimpleGit {
  return simpleGit({ baseDir: cwd })
}

export interface RepoFacts {
  isRepo: boolean
  /** The main checkout's root, which may differ from the path given if it is a worktree. */
  root: string
  defaultBranch: string | null
  remote: string | null
  currentBranch: string | null
}

/**
 * What we can learn about a folder before it becomes a project. A folder that is not a repo is not
 * an error here — the Add-project flow reports it.
 */
export async function inspectRepo(path: string): Promise<RepoFacts> {
  const miss: RepoFacts = {
    isRepo: false,
    root: path,
    defaultBranch: null,
    remote: null,
    currentBranch: null,
  }
  if (!existsSync(path)) return miss

  const g = git(path)
  if (!(await g.checkIsRepo().catch(() => false))) return miss

  const root = await g
    .revparse(['--show-toplevel'])
    .then((out) => out.trim())
    .catch(() => path)
  const remotes = await g.getRemotes(false).catch(() => [])
  const remote = remotes.find((r) => r.name === 'origin')?.name ?? remotes[0]?.name ?? null
  const currentBranch = await g
    .revparse(['--abbrev-ref', 'HEAD'])
    .then((out) => out.trim())
    .catch(() => null)

  return {
    isRepo: true,
    root,
    defaultBranch: remote ? await defaultBranchOf(root, remote) : currentBranch,
    remote,
    currentBranch: currentBranch === 'HEAD' ? null : currentBranch,
  }
}

/**
 * The remote's default branch. `origin/HEAD` is the authoritative answer but is only present if the
 * clone set it, so fall back to the first of the conventional names that actually exists — this is
 * why chronos resolves to `develop` and atlas to `main` without either being hardcoded.
 */
export async function defaultBranchOf(root: string, remote: string): Promise<string | null> {
  const g = git(root)
  const head = await g
    .revparse(['--abbrev-ref', `${remote}/HEAD`])
    .then((out) => out.trim())
    .catch(() => null)
  if (head && head !== `${remote}/HEAD`) return head.replace(`${remote}/`, '')

  for (const candidate of ['develop', 'main', 'master']) {
    const exists = await g
      .raw(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${candidate}`])
      .catch(() => '')
    if (exists) return candidate
  }
  return null
}

/**
 * The *common* git dir — the one shared by every worktree, where `info/exclude` lives. In a linked
 * worktree `--git-dir` points at `.git/worktrees/<name>`, whose exclude file nobody reads.
 */
export async function gitCommonDir(root: string): Promise<string> {
  const out = await git(root).raw(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  return out.trim()
}

export async function fetch(root: string, remote: string, ref?: string): Promise<void> {
  await git(root).raw(ref ? ['fetch', remote, ref] : ['fetch', remote])
}

export async function branchExists(root: string, branch: string): Promise<boolean> {
  const local = await git(root)
    .raw(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
    .catch(() => '')
  return Boolean(local)
}

/**
 * The branch this ticket key is being worked on, if exactly one local branch names it.
 *
 * Used when atlas adopts a ticket it learns about from a prompt (`/work SCHED-4717`): the branch the
 * agent made is the real one, and rendering a new name from the template would invent a second.
 * Ambiguity is treated as not knowing — two branches naming the key means guessing which, and the
 * template is at least predictable.
 */
export async function findBranchForKey(root: string, key: string): Promise<string | null> {
  const out = await git(root)
    .raw(['branch', '--list', '--format=%(refname:short)', `*${key}*`])
    .catch(() => '')
  const names = out
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  return names.length === 1 ? (names[0] ?? null) : null
}

export async function revParse(root: string, rev: string): Promise<string | null> {
  return git(root)
    .raw(['rev-parse', '--verify', '--quiet', rev])
    .then((out) => out.trim() || null)
    .catch(() => null)
}

export async function addWorktree(
  root: string,
  path: string,
  branch: string,
  options: { start?: string; existing?: boolean } = {},
): Promise<void> {
  const args = options.existing
    ? ['worktree', 'add', path, branch]
    : ['worktree', 'add', path, '-b', branch, options.start ?? 'HEAD']
  await git(root).raw(args)
}

/**
 * A worktree with no branch of its own, at an exact commit — what a review reads in (SPEC §9).
 *
 * Detached on purpose: the review is about one proposed revision, and creating a local branch for
 * it would leave behind a ref someone later has to wonder about, and could collide with the branch
 * the author is still pushing to.
 */
export async function addDetachedWorktree(root: string, path: string, sha: string): Promise<void> {
  await git(root).raw(['worktree', 'add', '--detach', path, sha])
}

/** Never force. The caller decides whether to offer the force path, and asks first (SPEC §7.4). */
export async function removeWorktree(root: string, path: string, force = false): Promise<void> {
  const args = ['worktree', 'remove', path]
  if (force) args.push('--force')
  await git(root).raw(args)
}

/** Lowercase `-d`: git refuses to delete a branch whose commits are not merged. That is the point. */
export async function deleteBranch(root: string, branch: string, force = false): Promise<void> {
  await git(root).raw(['branch', force ? '-D' : '-d', branch])
}

export async function pruneWorktrees(root: string): Promise<void> {
  await git(root).raw(['worktree', 'prune'])
}

export interface WorktreeEntry {
  path: string
  head: string | null
  branch: string | null
  locked: boolean
  prunable: boolean
}

export async function listWorktrees(root: string): Promise<WorktreeEntry[]> {
  const out = await git(root).raw(['worktree', 'list', '--porcelain'])
  const entries: WorktreeEntry[] = []
  let current: WorktreeEntry | null = null

  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current)
      current = {
        path: line.slice('worktree '.length),
        head: null,
        branch: null,
        locked: false,
        prunable: false,
      }
    } else if (!current) {
      continue
    } else if (line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length)
    } else if (line.startsWith('branch ')) {
      current.branch = line.slice('branch refs/heads/'.length)
    } else if (line === 'locked' || line.startsWith('locked ')) {
      current.locked = true
    } else if (line === 'prunable' || line.startsWith('prunable ')) {
      current.prunable = true
    }
  }
  if (current) entries.push(current)
  return entries
}

/** Porcelain v1 paths. Renames report `old -> new`; we keep the new path, which is what changed. */
export async function changedFiles(path: string): Promise<string[]> {
  const out = await git(path).raw(['status', '--porcelain'])
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const spec = line.slice(3)
      const arrow = spec.indexOf(' -> ')
      return arrow === -1 ? spec : spec.slice(arrow + 4)
    })
    .map((file) => file.replace(/^"|"$/g, ''))
}

/**
 * Commits on `branch` that the remote does not have — the number that decides whether removing a
 * worktree would lose work (SPEC §7.4).
 *
 * When the branch was never pushed there is no upstream to compare against, so the comparison falls
 * back to the default branch: a tip already contained in `origin/<default>` counts as nothing to
 * lose, and anything beyond it counts.
 */
export async function unpushedCommits(
  root: string,
  branch: string,
  remote: string,
  defaultBranch: string,
): Promise<number> {
  const g = git(root)
  const hasUpstream = Boolean(
    await g
      .raw(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`])
      .catch(() => ''),
  )

  // Counting is deliberate: `merge-base --is-ancestor` answers through its exit code, and an exit
  // code is not something this layer can read reliably — simple-git resolves rather than rejects
  // for some non-zero exits, which silently turned "not merged" into "nothing to lose".
  const against = hasUpstream ? `${remote}/${branch}` : `${remote}/${defaultBranch}`
  const out = await g.raw(['rev-list', '--count', branch, `^${against}`]).catch(() => '0')
  return Number(out.trim()) || 0
}

/** Commits in `branch..base` and `base..branch`, for the behind/ahead figures on a row. */
export async function behindAhead(
  path: string,
  branch: string,
  base: string,
): Promise<{ behind: number; ahead: number }> {
  const out = await git(path)
    .raw(['rev-list', '--left-right', '--count', `${base}...${branch}`])
    .catch(() => '0\t0')
  const [behind, ahead] = out.split(/\s+/).map(Number)
  return { behind: behind || 0, ahead: ahead || 0 }
}

/**
 * A rebase in progress is a directory in the worktree's git dir, not something `status` reports in
 * a form worth parsing. In a linked worktree `--git-path` resolves to that worktree's own dir.
 */
export async function rebaseInProgress(path: string): Promise<boolean> {
  const g = git(path)
  for (const dir of ['rebase-merge', 'rebase-apply']) {
    const resolved = await g.raw(['rev-parse', '--git-path', dir]).catch(() => '')
    const abs = resolved.trim()
    if (!abs) continue
    if (existsSync(abs.startsWith('/') ? abs : join(path, abs))) return true
  }
  return false
}

/**
 * The commits a held removal is holding on to, newest first. Shown verbatim, because "2 commits
 * were never pushed" is only reassuring once you can see which two.
 */
export async function unpushedLog(
  root: string,
  branch: string,
  remote: string,
  defaultBranch: string,
): Promise<string[]> {
  const hasUpstream = Boolean(
    await git(root)
      .raw(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}`])
      .catch(() => ''),
  )
  const against = hasUpstream ? `${remote}/${branch}` : `${remote}/${defaultBranch}`
  const out = await git(root)
    .raw(['log', '--format=%h %s', `${against}..${branch}`])
    .catch(() => '')
  return out.split('\n').filter(Boolean)
}

/**
 * The only function in atlas that writes to a remote, and it runs only when the user presses
 * "Push & remove" on a held worktree (SPEC §7.4). Never force, never automatic.
 */
export async function pushBranch(root: string, remote: string, branch: string): Promise<void> {
  await git(root).raw(['push', '--set-upstream', remote, branch])
}

/* ------------------------------------------------- dependent branches (SPEC §7) */

/**
 * Whether a ref resolves at all. Used before asking an ancestry question about it: a repo with no
 * QA branch should answer "not in QA", not raise.
 */
export async function refExists(root: string, ref: string): Promise<boolean> {
  const { exitCode } = await execa('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
    cwd: root,
    reject: false,
  })
  return exitCode === 0
}

/**
 * Whether `maybeAncestor` is contained in `descendant` — how "has the base already merged into
 * develop?" is answered without asking a forge.
 *
 * `merge-base --is-ancestor` answers through its exit code and nothing else, so this runs it through
 * `execa` with `reject: false` and reads the code directly. simple-git resolves rather than rejects
 * for some non-zero exits, which would turn "not merged" into "merged" — the direction that
 * retargets a branch onto develop it was never rebased onto.
 */
export async function isAncestor(
  root: string,
  maybeAncestor: string,
  descendant: string,
): Promise<boolean> {
  const { exitCode } = await execa(
    'git',
    ['merge-base', '--is-ancestor', maybeAncestor, descendant],
    { cwd: root, reject: false },
  )
  return exitCode === 0
}

/**
 * `git rebase --onto <onto> <upstream> <branch>`, run **in the worktree that holds the branch**.
 *
 * Returns rather than throws on conflict: a conflicted rebase is not a failure to report, it is a
 * state to hand to that ticket's own session (SPEC §7), and the files it stopped on are the
 * instructions. The rebase is deliberately left in progress.
 */
export async function rebaseOnto(
  path: string,
  onto: string,
  upstream?: string,
): Promise<{ ok: boolean; conflicted: string[]; output: string }> {
  const args = upstream ? ['rebase', '--onto', onto, upstream] : ['rebase', onto]
  const { exitCode, stdout, stderr } = await execa('git', args, { cwd: path, reject: false })
  if (exitCode === 0) return { ok: true, conflicted: [], output: stdout.trim() }
  return {
    ok: false,
    conflicted: await conflictedFiles(path),
    output: `${stdout}\n${stderr}`.trim(),
  }
}

/** The paths a stopped rebase is waiting on. `diff --name-only --diff-filter=U` is the whole story. */
export async function conflictedFiles(path: string): Promise<string[]> {
  const out = await git(path)
    .raw(['diff', '--name-only', '--diff-filter=U'])
    .catch(() => '')
  return out.split('\n').filter(Boolean)
}

/**
 * Abandons a rebase and puts the branch back where it was. The only automatic recovery atlas
 * performs: an auto-rebase that hits a conflict must leave nothing behind for someone to discover
 * later (SPEC §7).
 */
export async function rebaseAbort(path: string): Promise<void> {
  await execa('git', ['rebase', '--abort'], { cwd: path, reject: false })
}

/**
 * Moves a branch back to an earlier tip — the `undo` behind an auto-rebase, within its window.
 *
 * `reset --hard` is safe here *only* because the gate that let the rebase run already proved the
 * tree was clean, and only the commits the rebase itself rewrote are discarded. Callers outside
 * that gate must not use it.
 */
export async function resetHard(path: string, sha: string): Promise<void> {
  await git(path).raw(['reset', '--hard', sha])
}

/** Untracked *and* ignored paths — the candidates for the copy manifest (SPEC §7.1). */
export async function untrackedCandidates(root: string): Promise<string[]> {
  const out = await git(root).raw([
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
  ])
  return out.split('\n').filter(Boolean)
}
