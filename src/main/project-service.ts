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

  const config = ensureConfig(root, facts)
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
  const project = requireProject(id)
  touchProject(id)
  await refreshTicketStatuses(id)

  return {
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
 * expensive. Without them three of the six states — `in_review`, `qa`, and the
 * `CHANGES_REQUESTED` flavour of `blocked` — are unreachable, which is what they were until now.
 */
export async function refreshTicketStatuses(projectId: string): Promise<void> {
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
    const derived = deriveTicketStatus({
      worktreeState: ticket.worktree?.state ?? null,
      prState: pr?.state ?? null,
      prReviewDecision: reviewDecisionOf(pr),
    })
    const { status, clearOverride } = effectiveStatus(derived, ticket.statusOverride)
    if (status === ticket.status && !clearOverride) continue
    updateTicket(ticket.id, {
      status,
      ...(clearOverride ? { statusOverride: null } : {}),
    })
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
