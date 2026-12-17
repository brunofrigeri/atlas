/**
 * Domain types, shared by both processes. The renderer never constructs these — it receives them
 * from a command — but it needs the shapes to render them.
 *
 * Naming follows SPEC §1: the UI says "sub-project" and "sub-ticket", the code says `SubProject`
 * and `Ticket`. Keep that mapping; it is the one place the two vocabularies meet.
 */

/** Sub-project status (SPEC §4). Projects deliberately have no status. */
export type SubProjectStatus = 'not_started' | 'wip' | 'completed' | 'archived'

/** Sub-ticket status (SPEC §4). Derived, overridable. */
export type TicketStatus =
  | 'not_started'
  | 'in_progress'
  | 'in_review'
  | 'qa'
  | 'done'
  | 'blocked'

export type WorktreeState = 'creating' | 'ready' | 'held' | 'broken' | 'removing' | 'removed'

export interface Project {
  id: string
  name: string
  root: string
  defaultBranch: string
  remote: string
  worktreeDir: string
  branchPrefix: string
  createdAt: string
  lastOpenedAt: string | null
}

/** A project row on the Projects screen: the project plus the counts that screen shows. */
export interface ProjectSummary extends Project {
  subProjectCount: number
  activeSubProjectCount: number
  ticketCount: number
  liveSessionCount: number
  heldWorktreeCount: number
  usage: UsageTotals
  lastActivityAt: string | null
}

export interface SubProject {
  id: string
  projectId: string
  key: string | null
  title: string
  slug: string
  status: SubProjectStatus
  createdAt: string
  updatedAt: string
}

export interface SubProjectSummary extends SubProject {
  ticketCount: number
  doneTicketCount: number
  liveSessionCount: number
  heldWorktreeCount: number
  usage: UsageTotals
  /** Distinct bases of its sub-tickets, for the "5 branches off <base>" line. */
  baseLabel: string | null
}

export interface Ticket {
  id: string
  projectId: string
  subProjectId: string | null
  key: string
  title: string
  slug: string
  branch: string
  baseType: 'branch' | 'ticket'
  baseBranch: string | null
  baseTicketId: string | null
  baseShaAtCreate: string | null
  /** The effective status: the override when one is in force, otherwise the derived value. */
  status: TicketStatus
  statusOverride: TicketStatus | null
  createdAt: string
  updatedAt: string
}

export interface TicketSummary extends Ticket {
  worktree: Worktree | null
  liveSessionCount: number
  usage: UsageTotals
}

export interface Worktree {
  id: string
  ticketId: string
  projectId: string
  path: string
  branch: string
  state: WorktreeState
  heldReason: string | null
  ephemeral: boolean
  copiedFiles: string[]
  overlayApplied: boolean
  error: string | null
  createdAt: string
  updatedAt: string
}

/** What `git status --porcelain` says, with the manifest's own files filtered out (SPEC §7.3). */
export interface WorktreeDirt {
  dirty: boolean
  /** Real uncommitted work — copied and overlay paths excluded. */
  files: string[]
  /** Files that are modified but expected to be: the copy manifest and the overlays. */
  ignoredFiles: string[]
  unpushedCommits: number
  rebaseInProgress: boolean
}

export interface UsageTotals {
  inputTokens: number
  outputTokens: number
  cacheWriteTokens: number
  cacheReadTokens: number
  totalCostUsd: number
  sessionCount: number
}

export const EMPTY_USAGE: UsageTotals = {
  inputTokens: 0,
  outputTokens: 0,
  cacheWriteTokens: 0,
  cacheReadTokens: 0,
  totalCostUsd: 0,
  sessionCount: 0,
}

/** An overlay: a file from outside the repo stamped over a tracked file (generalises `apply.sh`). */
export interface Overlay {
  from: string
  to: string
  /**
   * The blob the overlay was written against. When `<remote>/<default>:<to>` differs, the upstream
   * file has moved on and the overlay may be dropping someone's changes — warn, never block.
   */
  expectUpstreamBlob?: string
}

/** `<root>/.atlas/config.json` (SPEC §7.1). The file is the truth; the DB caches a few fields. */
export interface ProjectConfig {
  version: 1
  defaultBranch: string
  remote: string
  worktreeDir: string
  branchPrefix: string
  branchTemplate: string
  /** Untracked/ignored paths copied from the main checkout into each new worktree. */
  copy: string[]
  overlays: Overlay[]
  postCreate: string[]
  editor: string
  /** Merged over `process.env` for this project's sessions only. `${file:…}` / `${env:…}` allowed. */
  env: Record<string, string>
  autoRebaseDependents: boolean
}

/** A candidate for the copy manifest, from `git ls-files --others --ignored`. */
export interface UntrackedCandidate {
  path: string
  kind: 'file' | 'dir'
  bytes: number
  /** Whether this path is already matched by the current manifest. */
  selected: boolean
}

/** One step of worktree creation, streamed to the UI as it happens (SPEC §7.2). */
export type WorktreeStep =
  | 'fetch'
  | 'add'
  | 'copy'
  | 'overlays'
  | 'post-create'
  | 'ready'
  | 'failed'

export interface WorktreeProgress {
  worktreeId: string
  ticketId: string
  step: WorktreeStep
  status: 'start' | 'ok' | 'warn' | 'fail'
  /** Human-readable detail: the command, the file count, the warning text. */
  detail?: string
}

/** Why a removal was held, with the numbers the row needs to show (SPEC §7.4). */
export interface RemovalHold {
  reason: string
  unpushedCommits: number
  dirtyFiles: string[]
  rebaseInProgress: boolean
  liveSessions: number
}

export type RemovalResult =
  | { ok: true; removedBranch: boolean }
  | { ok: false; hold: RemovalHold }
