import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { execa } from 'execa'
import type {
  ProjectConfig,
  RemovalHold,
  RemovalResult,
  Worktree,
  WorktreeDirt,
  WorktreeProgress,
  WorktreeStep,
} from '@shared/types'
import { bus } from './bus'
import { copyIntoWorktree, resolveManifest } from './copy-manifest'
import * as git from './git'
import { expandHome, readConfig, ensureConfig } from './project-config'
import { requireProject } from './store/projects'
import { getSubProject, updateSubProject } from './store/sub-projects'
import { liveSessionCount, requireTicket, updateTicket } from './store/tickets'
import {
  deleteWorktree,
  getWorktreeByTicket,
  insertWorktree,
  requireWorktree,
  updateWorktree,
} from './store/worktrees'

/**
 * Creating and removing worktrees (SPEC §7). This is the module that reproduces `new-worktree.sh`
 * and `apply.sh`, and the one that enforces "never force, never push, never delete a remote branch".
 */

function progress(
  worktreeId: string,
  ticketId: string,
  step: WorktreeStep,
  status: WorktreeProgress['status'],
  detail?: string,
): void {
  bus.emit({ type: 'worktree.progress', progress: { worktreeId, ticketId, step, status, detail } })
}

export function worktreePathFor(root: string, worktreeDir: string, branch: string): string {
  return join(root, worktreeDir, branch)
}

export function projectConfig(root: string): ProjectConfig {
  return (
    readConfig(root) ??
    ensureConfig(root, { defaultBranch: null, remote: null })
  )
}

export interface CreateOptions {
  ticketId: string
  /** The branch already exists (locally or on the remote) — `new-worktree.sh --existing`. */
  existing?: boolean
}

/**
 * Create the worktree for a sub-ticket, emitting a progress event per step.
 *
 * Failure leaves the row in `broken` with the error, rather than deleting it: a half-created
 * worktree is a thing on disk that someone has to look at, and hiding the row hides the mess.
 */
export async function createWorktree(options: CreateOptions): Promise<Worktree> {
  const ticket = requireTicket(options.ticketId)
  const project = requireProject(ticket.projectId)
  const config = projectConfig(project.root)

  const existing = getWorktreeByTicket(ticket.id)
  if (existing && existing.state !== 'removed') {
    throw new Error(`${ticket.key} already has a worktree at ${existing.path}`)
  }

  const path = worktreePathFor(project.root, config.worktreeDir, ticket.branch)
  if (existsSync(path)) throw new Error(`${path} already exists`)
  if (!options.existing && (await git.branchExists(project.root, ticket.branch))) {
    throw new Error(
      `branch ${ticket.branch} already exists — create it with "use existing branch" instead`,
    )
  }

  const worktree = insertWorktree({
    ticketId: ticket.id,
    projectId: project.id,
    path,
    branch: ticket.branch,
  })
  const step = (s: WorktreeStep, status: WorktreeProgress['status'], detail?: string) =>
    progress(worktree.id, ticket.id, s, status, detail)

  try {
    // 1. Fetch, so the branch starts from what the remote actually has. Skipped when the base is
    //    another ticket's local branch — there is nothing to fetch for a branch that is only local.
    const baseRef = ticket.baseType === 'branch' ? (ticket.baseBranch ?? config.defaultBranch) : null
    if (baseRef) {
      step('fetch', 'start', `${config.remote} ${baseRef}`)
      await git.fetch(project.root, config.remote, baseRef)
      step('fetch', 'ok')
    }

    // 2. Add the worktree.
    const start = await startPoint(project.root, config, ticket.baseType, baseRef, ticket.baseTicketId)
    step('add', 'start', options.existing ? ticket.branch : `${ticket.branch} from ${start}`)
    // The *start point's* tip, resolved before the branch exists — not the new branch's own tip
    // afterwards. They are the same sha for a fresh branch, but for `--existing` the branch already
    // has commits, and recording those made `rebase --onto <base> <branch>` drop this ticket's own
    // work when its base later merged (SPEC §7).
    const sha = await git.revParse(project.root, start)
    await git.addWorktree(project.root, path, ticket.branch, {
      start,
      existing: options.existing ?? false,
    })
    updateTicket(ticket.id, { baseShaAtCreate: sha })
    step('add', 'ok', path)

    // 3. The copy manifest — the reason this app exists.
    step('copy', 'start', `${config.copy.length} patterns`)
    const resolved = await resolveManifest(project.root, config.copy)
    const tracked = await trackedAmong(path, resolved)
    const copy = copyIntoWorktree(project.root, path, resolved, tracked)
    updateWorktree(worktree.id, { copiedFiles: copy.copied })
    for (const skip of copy.skipped) step('copy', 'warn', `${skip.path} — ${skip.reason}`)
    step('copy', 'ok', copy.copied.length ? copy.copied.join(', ') : 'nothing to copy')

    // 4. Overlays, with the upstream-blob warning `apply.sh` prints.
    if (config.overlays.length > 0) {
      step('overlays', 'start', `${config.overlays.length} files`)
      for (const overlay of config.overlays) {
        const from = expandHome(overlay.from)
        if (!existsSync(from)) {
          step('overlays', 'warn', `${overlay.from} is missing — not stamped`)
          continue
        }
        if (overlay.expectUpstreamBlob) {
          const upstream = await git.revParse(
            project.root,
            `${config.remote}/${config.defaultBranch}:${overlay.to}`,
          )
          if (upstream && upstream !== overlay.expectUpstreamBlob) {
            step(
              'overlays',
              'warn',
              `${overlay.to} changed upstream (${upstream.slice(0, 8)}) — your override may be stale`,
            )
          }
        }
        mkdirSync(dirname(join(path, overlay.to)), { recursive: true })
        copyFileSync(from, join(path, overlay.to))
      }
      updateWorktree(worktree.id, { overlayApplied: true })
      step('overlays', 'ok', 'left modified-but-uncommitted, as intended')
    }

    // 5. Post-create commands.
    for (const command of config.postCreate) {
      step('post-create', 'start', command)
      await runPostCreate(command, path)
      step('post-create', 'ok', command)
    }
    if (config.postCreate.length > 0) {
      updateWorktree(worktree.id, { lastInstallAt: new Date().toISOString() })
    }

    const ready = updateWorktree(worktree.id, { state: 'ready', error: null })
    updateTicket(ticket.id, { status: 'in_progress' })
    // A sub-project with work in a worktree is in progress by definition. Only this one promotion
    // is automatic; Completed and Archived stay deliberate acts.
    if (ticket.subProjectId) {
      const subProject = getSubProject(ticket.subProjectId)
      if (subProject?.status === 'not_started') {
        updateSubProject(subProject.id, { status: 'wip' })
      }
    }
    step('ready', 'ok', path)
    bus.emit({ type: 'worktree.changed', worktreeId: ready.id, ticketId: ticket.id })
    return ready
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const broken = updateWorktree(worktree.id, { state: 'broken', error: message })
    step('failed', 'fail', message)
    bus.emit({ type: 'worktree.changed', worktreeId: broken.id, ticketId: ticket.id })
    throw error
  }
}

/** Where a new branch starts: the remote's base branch, or the base ticket's *local* tip. */
async function startPoint(
  root: string,
  config: ProjectConfig,
  baseType: 'branch' | 'ticket',
  baseRef: string | null,
  baseTicketId: string | null,
): Promise<string> {
  if (baseType === 'ticket') {
    if (!baseTicketId) throw new Error('base is a sub-ticket but no base sub-ticket is set')
    const base = requireTicket(baseTicketId)
    if (!(await git.branchExists(root, base.branch))) {
      throw new Error(`base sub-ticket ${base.key} has no local branch yet`)
    }
    return base.branch
  }
  return `${config.remote}/${baseRef ?? config.defaultBranch}`
}

async function trackedAmong(worktreePath: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set()
  const { stdout } = await execa('git', ['ls-files', '--', ...paths], {
    cwd: worktreePath,
    reject: false,
  })
  return new Set(stdout.split('\n').filter(Boolean))
}

/**
 * Post-create commands run through a shell because that is what they are: lines the user wrote in
 * their own config file, the same ones they would type. Nothing from the network or a model reaches
 * this, and the alternative — parsing them ourselves — would break `cmd && cmd`.
 */
async function runPostCreate(command: string, cwd: string): Promise<void> {
  const result = await execa(command, { cwd, shell: true, reject: false, all: true })
  if (result.exitCode !== 0) {
    const tail = (result.all ?? '').split('\n').slice(-12).join('\n')
    throw new Error(`"${command}" failed (exit ${result.exitCode})\n${tail}`)
  }
}

/**
 * Is there real uncommitted work here? Files the manifest copied and overlays we stamped are
 * modified by design, so counting them as dirt would hold every removal forever (SPEC §7.3).
 */
export async function inspectWorktree(worktreeId: string): Promise<WorktreeDirt> {
  const worktree = requireWorktree(worktreeId)
  const project = requireProject(worktree.projectId)
  const config = projectConfig(project.root)

  if (!existsSync(worktree.path)) {
    return {
      dirty: false,
      files: [],
      ignoredFiles: [],
      unpushedCommits: 0,
      rebaseInProgress: false,
    }
  }

  const expected = new Set([...worktree.copiedFiles, ...config.overlays.map((o) => o.to)])
  const changed = await git.changedFiles(worktree.path)
  const files = changed.filter((file) => !expected.has(file))

  return {
    dirty: files.length > 0,
    files,
    ignoredFiles: changed.filter((file) => expected.has(file)),
    unpushedCommits: await git.unpushedCommits(
      project.root,
      worktree.branch,
      config.remote,
      config.defaultBranch,
    ),
    rebaseInProgress: await git.rebaseInProgress(worktree.path),
  }
}

/**
 * The safety gate (SPEC §7.4), re-run immediately before every removal. Returns the reasons to
 * hold, or null when removal may proceed.
 */
export async function removalHold(worktreeId: string): Promise<RemovalHold | null> {
  const worktree = requireWorktree(worktreeId)
  const dirt = await inspectWorktree(worktreeId)
  const live = liveSessionCount(worktree.ticketId)

  const reasons: string[] = []
  if (dirt.files.length > 0) {
    reasons.push(
      `${dirt.files.length} uncommitted ${dirt.files.length === 1 ? 'change' : 'changes'}`,
    )
  }
  if (dirt.unpushedCommits > 0) {
    reasons.push(
      `${dirt.unpushedCommits} ${dirt.unpushedCommits === 1 ? 'commit was' : 'commits were'} never pushed`,
    )
  }
  if (dirt.rebaseInProgress) reasons.push('a rebase is in progress')
  if (live > 0) reasons.push(`${live} live ${live === 1 ? 'session' : 'sessions'}`)

  if (reasons.length === 0) return null
  return {
    reason: `${reasons.join(', ')} — removing would lose work`,
    unpushedCommits: dirt.unpushedCommits,
    dirtyFiles: dirt.files,
    rebaseInProgress: dirt.rebaseInProgress,
    liveSessions: live,
  }
}

export interface RemoveOptions {
  worktreeId: string
  /** The only `--force` path. The caller must have asked for the branch name as a confirm phrase. */
  force?: boolean
}

/**
 * Remove a worktree. Without `force` the gate decides: when it holds, the row goes to `held` with
 * the reason and three actions appear on it; nothing is retried automatically.
 */
export async function removeWorktree(options: RemoveOptions): Promise<RemovalResult> {
  const worktree = requireWorktree(options.worktreeId)
  const project = requireProject(worktree.projectId)

  if (!options.force) {
    const hold = await removalHold(worktree.id)
    if (hold) {
      updateWorktree(worktree.id, { state: 'held', heldReason: hold.reason })
      updateTicket(worktree.ticketId, { status: 'blocked' })
      bus.emit({ type: 'worktree.changed', worktreeId: worktree.id, ticketId: worktree.ticketId })
      return { ok: false, hold }
    }
  }

  updateWorktree(worktree.id, { state: 'removing' })
  try {
    if (existsSync(worktree.path)) {
      await git.removeWorktree(project.root, worktree.path, options.force ?? false)
    }

    // `-d` refuses an unmerged branch; with `--force` the user has already accepted losing it.
    let removedBranch = false
    try {
      await git.deleteBranch(project.root, worktree.branch, options.force ?? false)
      removedBranch = true
    } catch {
      // The branch outliving its worktree is normal — it is still open as a PR, or it is checked
      // out somewhere else. Not a failure of the removal.
    }
    await git.pruneWorktrees(project.root)

    deleteWorktree(worktree.id)
    bus.emit({ type: 'worktree.changed', worktreeId: worktree.id, ticketId: worktree.ticketId })
    return { ok: true, removedBranch }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    updateWorktree(worktree.id, { state: 'held', heldReason: message })
    bus.emit({ type: 'worktree.changed', worktreeId: worktree.id, ticketId: worktree.ticketId })
    return {
      ok: false,
      hold: {
        reason: message,
        unpushedCommits: 0,
        dirtyFiles: [],
        rebaseInProgress: false,
        liveSessions: 0,
      },
    }
  }
}

/**
 * `Mark done` and the PR-merge poller both land here (SPEC §7.4): done is the standing yes to
 * removing the worktree, and the gate is what makes that safe.
 */
export async function markTicketDone(
  ticketId: string,
  source: 'manual' | 'pr-merged',
): Promise<RemovalResult | null> {
  const ticket = requireTicket(ticketId)
  const worktree = getWorktreeByTicket(ticket.id)
  const result =
    worktree && worktree.state !== 'removed'
      ? await removeWorktree({ worktreeId: worktree.id })
      : null

  if (result && !result.ok) {
    // The gate held. The sub-ticket is blocked, not done — "done · worktree held" is two states in
    // one string, and the one that needs a human has to be the one the row shows. A manual `done`
    // override here would also freeze it there, since a hold never counts as progress past one.
    updateTicket(ticket.id, { status: 'blocked', statusOverride: null })
  } else {
    // Done sticks as an override: with the worktree gone there is nothing left to derive it from,
    // and `not_started` is what the derivation would otherwise conclude.
    updateTicket(ticket.id, { status: 'done', statusOverride: 'done' })
  }

  bus.emit({ type: 'ticket.changed', ticketId: ticket.id, projectId: ticket.projectId })
  if (source === 'pr-merged') bus.emit({ type: 'project.changed', projectId: ticket.projectId })
  return result
}

/** The commits a hold is protecting, for the `Show commits` action on a held row. */
export async function unpushedCommitLog(worktreeId: string): Promise<string[]> {
  const worktree = requireWorktree(worktreeId)
  const project = requireProject(worktree.projectId)
  const config = projectConfig(project.root)
  return git.unpushedLog(project.root, worktree.branch, config.remote, config.defaultBranch)
}

/**
 * `Push & remove`: push the branch, then re-run the gate. This is the one place atlas writes to a
 * remote, and only because the user pressed the button that says so.
 */
export async function pushAndRemove(worktreeId: string): Promise<RemovalResult> {
  const worktree = requireWorktree(worktreeId)
  const project = requireProject(worktree.projectId)
  const config = projectConfig(project.root)

  await git.pushBranch(project.root, config.remote, worktree.branch)
  return removeWorktree({ worktreeId })
}

/** Re-run the manifest and overlays on an existing worktree — what `apply.sh <path>` does. */
export async function reapplyWorktree(worktreeId: string): Promise<Worktree> {
  const worktree = requireWorktree(worktreeId)
  const project = requireProject(worktree.projectId)
  const config = projectConfig(project.root)
  const step = (s: WorktreeStep, status: WorktreeProgress['status'], detail?: string) =>
    progress(worktree.id, worktree.ticketId, s, status, detail)

  step('copy', 'start', `${config.copy.length} patterns`)
  const resolved = await resolveManifest(project.root, config.copy)
  const tracked = await trackedAmong(worktree.path, resolved)
  const copy = copyIntoWorktree(project.root, worktree.path, resolved, tracked)
  for (const skip of copy.skipped) step('copy', 'warn', `${skip.path} — ${skip.reason}`)
  step('copy', 'ok', `${copy.copied.length} copied`)

  for (const overlay of config.overlays) {
    const from = expandHome(overlay.from)
    if (!existsSync(from)) {
      step('overlays', 'warn', `${overlay.from} is missing — not stamped`)
      continue
    }
    mkdirSync(dirname(join(worktree.path, overlay.to)), { recursive: true })
    copyFileSync(from, join(worktree.path, overlay.to))
  }
  if (config.overlays.length > 0) step('overlays', 'ok')

  const updated = updateWorktree(worktree.id, {
    copiedFiles: copy.copied,
    overlayApplied: config.overlays.length > 0,
  })
  bus.emit({ type: 'worktree.changed', worktreeId: updated.id, ticketId: updated.ticketId })
  return updated
}
