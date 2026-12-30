import { existsSync } from 'node:fs'
import type {
  Project,
  ProjectConfig,
  PullRequestRecord,
  Ticket,
  TicketStatus,
} from '@shared/types'
import type { CreateTicketInput, ProjectDetail, SubProjectDetail } from '@shared/ipc'
import { bus } from './bus'
import { rebuildProjectIndex } from './context/index-sync'
import { watchProject } from './context/watch'
import * as git from './git'
import { ensureConfig, excludeAtlasDir, expandHome, writeConfig } from './project-config'
import {
  getProjectByRoot,
  getProjectSummary,
  insertProject,
  listProjectSummaries,
  requireProject,
  touchProject,
  updateProject,
} from './store/projects'
import {
  listSubProjectSummaries,
  requireSubProject,
  slugify,
} from './store/sub-projects'
import {
  insertTicket,
  listLooseTickets,
  listProjectTickets,
  listSubProjectTickets,
  renderBranch,
  requireTicket,
  updateTicket,
} from './store/tickets'
import { listPullRequests } from './store/pull-requests'
import { listProjectWorktrees } from './store/worktrees'
import { deriveTicketStatus, effectiveStatus } from './ticket-status'
import { createWorktree, projectConfig, worktreePathFor } from './worktree-service'

/** Project-level operations: adding one, reading its screen, and creating work inside it. */

/**
 * Add a folder as a project.
 *
 * The folder must already be a git repo — atlas does not run `git init`. Adding something that
 * isn't a repo would produce a project where every worktree action fails later, with no obvious
 * cause at the point where it broke.
 */
export async function addProject(input: { root: string }): Promise<Project> {
  const requested = expandHome(input.root.trim())
  if (!requested) throw new Error('no folder given')
  if (!existsSync(requested)) throw new Error(`${requested} does not exist`)

  const facts = await git.inspectRepo(requested)
  if (!facts.isRepo) throw new Error(`${requested} is not a git repository`)

  // Always store the main checkout's root, even when the user picked one of its worktrees:
  // otherwise the project's worktrees would nest inside a worktree.
  const root = facts.root
  const already = getProjectByRoot(root)
  if (already) throw new Error(`${already.name} is already a project (${root})`)

  // `staging` is a convention, not a guarantee, so it becomes config only where the branch is real.
  const qaBranch = (await git.refExists(root, `${facts.remote ?? 'origin'}/staging`))
    ? 'staging'
    : ''
  const config = ensureConfig(root, { ...facts, qaBranch })
  excludeAtlasDir(await git.gitCommonDir(root))

  const project = insertProject({
    root,
    defaultBranch: config.defaultBranch,
    remote: config.remote,
    worktreeDir: config.worktreeDir,
    branchPrefix: config.branchPrefix,
  })
  // A repo re-added after being removed still has its `.atlas/contexts` on disk — the folder is
  // git-excluded, not deleted — so index what is there and watch it from now on.
  rebuildProjectIndex(project.id, root)
  watchProject(project.id, root)

  bus.emit({ type: 'project.changed', projectId: project.id })
  return project
}

export function listProjects() {
  return listProjectSummaries()
}

export async function getProjectDetail(id: string): Promise<ProjectDetail> {
  // Throws for an unknown id before anything else runs, so the screen gets the same clear error it
  // always did rather than an empty summary.
  requireProject(id)
  touchProject(id)
  await refreshTicketStatuses(id)

  const project = getProjectSummary(id)
  if (!project) throw new Error(`no project ${id}`)

  return {
    // The summary, not the bare row: it carries the usage totalled over *every* session in the
    // project, including the ones that belong to no ticket.
    project,
    config: projectConfig(project.root),
    subProjects: listSubProjectSummaries(id),
    looseTickets: listLooseTickets(id),
    worktrees: listProjectWorktrees(id),
  }
}

export async function getSubProjectDetail(id: string): Promise<SubProjectDetail> {
  const subProject = requireSubProject(id)
  const project = requireProject(subProject.projectId)
  await refreshTicketStatuses(project.id)

  return { project, subProject, tickets: listSubProjectTickets(id) }
}

/**
 * Write `config.json` and mirror the four fields the database caches for list queries. The file
 * stays the source of truth; these columns exist so the Projects screen is one query.
 */
export function setProjectConfig(id: string, config: ProjectConfig): ProjectConfig {
  const project = requireProject(id)
  const written = writeConfig(project.root, config)
  updateProject(id, {
    defaultBranch: written.defaultBranch,
    remote: written.remote,
    worktreeDir: written.worktreeDir,
    branchPrefix: written.branchPrefix,
  })
  bus.emit({ type: 'project.changed', projectId: id })
  return written
}

/**
 * Create a sub-ticket, and its worktree when asked.
 *
 * The branch name is rendered once, here, from the project's template — never recomputed, because
 * the branch then exists on disk and possibly on the remote.
 */
export async function createTicket(input: CreateTicketInput): Promise<Ticket> {
  const project = requireProject(input.projectId)
  const config = projectConfig(project.root)
  const key = input.key.trim()
  if (!key) throw new Error('a sub-ticket needs a key')

  const slug = input.slug?.trim() || slugify(input.title)
  const branch = renderBranch(config.branchTemplate, {
    prefix: config.branchPrefix,
    key,
    slug,
  })

  const path = worktreePathFor(project.root, config.worktreeDir, branch)
  if (existsSync(path)) throw new Error(`${path} already exists`)

  const ticket = insertTicket({
    projectId: project.id,
    subProjectId: input.subProjectId,
    key,
    title: input.title.trim() || key,
    slug,
    branch,
    baseType: input.baseType,
    baseBranch: input.baseType === 'branch' ? (input.baseBranch ?? config.defaultBranch) : null,
    baseTicketId: input.baseType === 'ticket' ? (input.baseTicketId ?? null) : null,
  })
  bus.emit({ type: 'ticket.changed', ticketId: ticket.id, projectId: project.id })

  if (input.createWorktree) {
    // Let the error surface: a sub-ticket whose worktree failed is still a real sub-ticket, and the
    // broken worktree row carries the reason.
    await createWorktree({ ticketId: ticket.id, existing: input.existingBranch })
  }
  return requireTicket(ticket.id)
}

/**
 * Hand-set a status, or clear the override with `null`. The override is released automatically
 * once the derived status moves further along the flow (SPEC §4) — see `refreshTicketStatuses`.
 */
export function setTicketStatus(id: string, status: TicketStatus | null): Ticket {
  const ticket = requireTicket(id)
  const updated = updateTicket(id, {
    statusOverride: status,
    status: status ?? ticket.status,
  })
  bus.emit({ type: 'ticket.changed', ticketId: id, projectId: ticket.projectId })
  return updated
}

/**
 * Recompute every sub-ticket's status from what we can currently observe, applying the override
 * rule (SPEC §4).
 *
 * The PR facts come from the cache the poller fills, not from a `gh` call per sub-ticket: this runs
 * on every base refresh and every poll, and forty subprocesses per pass would make the cheap thing
 * expensive.
 *
 * The other two facts do cost a subprocess each, so they are only asked where they can change the
 * answer: `rebaseInProgress` for a ticket that still has a worktree, and the `qa` ancestry only in
 * a repo whose config names a QA branch *and* only for tickets a merge has not already finished.
 * A repo with no `qaBranch` never pays for the question, which is the point — `qa` is a
 * chronos-shaped state, not a universal one.
 */
export async function refreshTicketStatuses(projectId: string): Promise<void> {
  const project = requireProject(projectId)
  const config = projectConfig(project.root)
  const qaRef = config.qaBranch ? `${config.remote}/${config.qaBranch}` : ''
  const hasQaRef = qaRef ? await git.refExists(project.root, qaRef) : false

  const prs = listPullRequests(projectId)
  const byBranch = new Map<string, PullRequestRecord>()
  for (const pr of prs) {
    // Newest first per branch: a branch can have an old merged PR and a current open one, and the
    // open one is what the row is about.
    const existing = byBranch.get(pr.headRefName)
    if (!existing || pr.updatedAt > existing.updatedAt) byBranch.set(pr.headRefName, pr)
  }

  for (const ticket of listProjectTickets(projectId)) {
    const pr = byBranch.get(ticket.branch)
    const merged = pr?.state === 'MERGED'
    const worktreePath = ticket.worktree?.path ?? ''

    const rebaseInProgress =
      !merged && worktreePath && existsSync(worktreePath)
        ? await git.rebaseInProgress(worktreePath)
        : false

    // `qa` means the branch has reached the QA branch. Asking after a merge is wasted work: `done`
    // already wins over everything.
    const onStaging =
      !merged && hasQaRef && (await git.isAncestor(project.root, ticket.branch, qaRef))

    const derived = deriveTicketStatus({
      worktreeState: ticket.worktree?.state ?? null,
      prState: pr?.state ?? null,
      prReviewDecision: reviewDecisionOf(pr),
      rebaseInProgress,
      onStaging,
    })
    const { status, clearOverride } = effectiveStatus(derived, ticket.statusOverride)
    if (status === ticket.status && !clearOverride) continue
    updateTicket(ticket.id, {
      status,
      ...(clearOverride ? { statusOverride: null } : {}),
    })
    // Say so. This runs behind base refreshes and PR polls as well as the refresh button, and a
    // status that moved without the screens hearing about it is a board that is quietly stale —
    // which is the whole complaint this answers. Only on an actual change, so a no-op pass is silent.
    bus.emit({ type: 'ticket.changed', ticketId: ticket.id, projectId })
  }
}

/** GitHub's vocabulary, narrowed to the three values the derivation knows. Anything else is null. */
function reviewDecisionOf(
  pr: PullRequestRecord | undefined,
): 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null {
  if (pr?.reviewDecision === 'APPROVED') return 'APPROVED'
  if (pr?.reviewDecision === 'CHANGES_REQUESTED') return 'CHANGES_REQUESTED'
  if (pr?.reviewDecision === 'REVIEW_REQUIRED') return 'REVIEW_REQUIRED'
  return null
}
