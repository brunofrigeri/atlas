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

/**
 * What a sub-ticket's base is doing, read from git on demand (SPEC §7). Never stored: "3 behind" is
 * wrong the moment anyone commits.
 */
export interface BaseStatus {
  ticketId: string
  kind: 'branch' | 'ticket'
  /** `origin/develop`, or the base sub-ticket's local branch. Null when the base is gone. */
  baseRef: string | null
  baseTicketId: string | null
  baseTicketKey: string | null
  behind: number
  ahead: number
  /** Only ever true for a dependent: its base branch has landed on the default branch. */
  baseMergedIntoDefault: boolean
  canRebase: boolean
  /** Why a rebase is refused, as a sentence the row shows as-is. Null when nothing is in the way. */
  refusal: string | null
}

/** What a rebase did. A conflict is a state handed to a session, not an error (SPEC §7). */
export interface RebaseResult {
  ticketId: string
  outcome: 'up-to-date' | 'rebased' | 'conflicted' | 'refused'
  /** The tip before the rebase, so `undo` has somewhere to go back to. */
  previousSha: string | null
  behindBefore: number
  conflicted: string[]
  /** The refusal sentence, or git's own output when it stopped. */
  message: string | null
  /** The session a conflict was handed to, when one was started. */
  sessionId?: string
}

/** A sub-ticket's pull request, as far as `gh` can tell (SPEC §7). */
export interface PrState {
  ticketId: string
  /** Whether `gh` is installed and signed in. Everything else works without it. */
  available: boolean
  /** Whether the branch exists on the remote — a PR cannot be opened for a local-only branch. */
  pushed: boolean
  pr: {
    number: number
    url: string
    state: string
    isDraft: boolean
    baseRefName: string
    headRefName: string
    title: string
  } | null
  /** Where this sub-ticket's PR should point: its base ticket's branch, or the default branch. */
  intendedBase: string
  error: string | null
}

/** One pass of the opt-in auto-rebase over a project's dependents (SPEC §7). */
export interface AutoRebaseRun {
  projectId: string
  enabled: boolean
  /** Dependents looked at. Branch-based sub-tickets are not considered at all. */
  considered: number
  rebased: { ticketId: string; key: string; behindBefore: number }[]
  /** Not touched, each with the sentence saying why — the same ones the badge shows. */
  skipped: { ticketId: string; key: string; reason: string }[]
  /** Conflicted and put back. Nobody asked for the rebase, so nothing is left in progress. */
  aborted: { ticketId: string; key: string; conflicted: string[] }[]
  startedAt: string
  finishedAt?: string
}

/* ------------------------------------------------- pull requests (SPEC §9) */

/**
 * A pull request as `gh` reported it, cached per project.
 *
 * The three `…ByMe` / `mine` flags are resolved in main, against `gh api user`, rather than left as
 * logins for the renderer to compare: "is this mine" is the question every bucket turns on, and the
 * answer must not depend on each screen remembering who you are.
 */
export interface PullRequestRecord {
  projectId: string
  number: number
  url: string
  title: string
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  isDraft: boolean
  author: string
  baseRefName: string
  headRefName: string
  /** GitHub's own vocabulary: `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`, or empty. */
  reviewDecision: string
  /** You are on the requested-reviewer list — the one state that is an action on you. */
  reviewRequestedFromMe: boolean
  mine: boolean
  /** You already submitted a review, so a second request is not news. */
  reviewedByMe: boolean
  createdAt: string
  updatedAt: string
  mergedAt: string | null
  /** When atlas last heard this from `gh`, so a stale queue can say so. */
  fetchedAt: string
}

/**
 * The five groups of the review queue (SPEC §9), plus `other` for an open PR that is nobody's
 * action — someone else's work you were not asked about. `other` is listed on `/prs` and left out
 * of the project's queue, which is meant to be *your* queue.
 */
export type PrBucket =
  | 'review_requested'
  | 'changes_requested'
  | 'approved'
  | 'draft'
  | 'yours_unreviewed'
  | 'other'

export interface PrGroup {
  bucket: PrBucket
  label: string
  /** The glyph the SPEC assigns this group. */
  glyph: string
  prs: PullRequestRecord[]
}

/** What the review queue shows. `available: false` means no `gh`, which is not the same as empty. */
export interface ReviewQueue {
  projectId: string
  available: boolean
  groups: PrGroup[]
  /** When `gh` last answered. Null when it never has. */
  fetchedAt: string | null
  error: string | null
}

/**
 * The two numbers in the project strip (SPEC §9). Rolling 7 days, mine only. Null — not zero —
 * when `gh` cannot answer: `0 opened` is a claim about the week, and an absent CLI makes none.
 */
export interface PrCounts {
  projectId: string
  windowDays: number
  opened: number | null
  merged: number | null
  available: boolean
}

/** One option in the review chooser: a skill on disk, or the interactive session. */
export interface ReviewChoice {
  name: string
  description: string
  source: 'project' | 'user' | 'plugin'
  /** Listed first and preselected — the project's `reviewSkills[0]`. */
  isDefault: boolean
  /**
   * Mean cost of this skill's previous review runs, in USD. Null when it has never run here: an
   * estimate invented from nothing is worse than no estimate at all.
   */
  estimateUsd: number | null
  runs: number
}

/** A review atlas started for a pull request. One row per run, so cost estimates have a history. */
export interface PrReview {
  id: string
  projectId: string
  number: number
  /** `skill` runs unattended; `interactive` opens the chat and waits for you. */
  mode: 'skill' | 'interactive'
  skill: string | null
  sessionId: string | null
  /** The ephemeral worktree the review reads in. Removed when the review finishes. */
  worktreePath: string
  /** `.plans/pr-<n>-review.md`, inside that worktree. */
  findingsPath: string
  state: 'running' | 'done' | 'failed'
  error: string | null
  startedAt: string
  finishedAt: string | null
}

/**
 * One row of the preflight (M5). Each carries the fix as well as the verdict: a diagnostic that
 * only says "missing" leaves the reader where they were.
 */
export interface Diagnostic {
  id: string
  label: string
  status: 'ok' | 'warn' | 'error'
  /** Never a credential value — the mechanism only, as everywhere else. */
  detail: string
  fix: string | null
}

/**
 * How hard the model thinks before answering. Named levels only — the SDK also accepts a token
 * integer, which is not something a picker should make anyone reason about.
 */
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/**
 * One row of the model picker, as the running session reports it (`Query.supportedModels()`).
 *
 * atlas keeps no list of its own: model names and which effort levels each one accepts change with
 * every Claude Code release, and a hardcoded list is a picker that offers models that are gone and
 * hides the ones that arrived.
 */
export interface ModelChoice {
  /** What to pass as `model` — an alias like `sonnet`, or a full id. */
  value: string
  displayName: string
  description: string
  /** Effort levels this model accepts. Empty when it has no effort control at all. */
  efforts: EffortLevel[]
}

/* ------------------------------------------- agents & skills (SPEC §11) */

/**
 * An agent, skill or command read from disk. atlas does not own, version or copy these files — the
 * repo and the dotfiles already have git (SPEC §11).
 */
export interface Capability {
  name: string
  kind: 'agent' | 'skill' | 'command'
  description: string
  source: 'project' | 'user' | 'plugin'
  /** Absolute path to the file, which the detail view shows as the thing it is editing. */
  path: string
  model?: string
  /** A session with `role: <name>` is one run; a `Skill` tool call is one run (SPEC §11). */
  runs: number
  runsThisWeek: number
  /**
   * The total cost of the sessions this ran in — *not* of the capability itself. A session can run
   * several skills, so this over-attributes, and the UI says so rather than implying a per-skill
   * bill the event stream cannot support.
   */
  sessionSpendUsd: number
  lastUsedAt: string | null
}

/** One past run, for the detail view's "recent runs". */
export interface CapabilityRun {
  sessionId: string
  projectId: string
  title: string
  at: string
  costUsd: number
}

/**
 * A local file that shadows another copy of the same capability, or that differs from what the
 * repo's own branch has. Called out because a stale override is invisible until it misbehaves.
 */
export interface CapabilityOverride {
  /** What this file shadows: a user-level or plugin copy with the same name. */
  shadows: 'user' | 'plugin' | null
  shadowedPath: string | null
  /** Tracked in git and modified, or not tracked at all. */
  gitState: 'clean' | 'modified' | 'untracked' | 'unknown'
  /** `git diff` against the index, when there is one to show. */
  diff: string | null
}

export interface CapabilityDetail {
  capability: Capability
  /** The frontmatter as written, for the table. Unparsed values, so nothing is silently coerced. */
  frontmatter: Record<string, string>
  /** The markdown below the frontmatter. */
  body: string
  override: CapabilityOverride
  recentRuns: CapabilityRun[]
}

/* --------------------------------------------------------- Today (SPEC §12) */

/**
 * One *Where you left off* row.
 *
 * The quoted last message and how it stopped are both load-bearing: the quote is what restores
 * context, and "interrupted mid-turn" means something different from "ended cleanly" when you are
 * deciding what to pick up.
 */
export interface ResumePoint {
  sessionId: string
  projectId: string
  ticketId: string | null
  /** The sub-ticket's key, or null for a project session. */
  ticketKey: string | null
  title: string
  /** The last assistant message, quoted. Empty when the session never reached the model. */
  lastMessage: string
  stop: 'awaiting_approval' | 'running' | 'interrupted' | 'error' | 'ended'
  /** The command for an approval, the error for a failure, what it produced for a clean end. */
  stopDetail: string | null
  /**
   * Only read for an interrupted session, and only then: it costs a git call, and it answers the
   * one question an interruption raises — "did I lose anything".
   */
  worktreeClean: boolean | null
  lastActivityAt: string
  /** Where clicking the row goes. */
  to: string
}

/** Something that cannot move without you. Every one of these is an action, not a statistic. */
export interface WaitingItem {
  kind: 'approval' | 'held_worktree' | 'proposal' | 'pr_approved' | 'pr_changes_requested'
  label: string
  detail: string
  to: string
}

/** Something that moved while you were away. Only ever informational. */
export interface ChangedItem {
  kind: 'context' | 'pr'
  label: string
  detail: string
  at: string
  to: string
}

export interface TodayBlock {
  projectId: string
  projectName: string
  /** Null for a project nothing has happened in yet. */
  lastActivityAt: string | null
  /** Nothing to resume, nothing waiting, nothing changed — collapses to one line (SPEC §12). */
  quiet: boolean
  resume: ResumePoint[]
  waiting: WaitingItem[]
  changed: ChangedItem[]
  usage: UsageTotals
}

export interface TodayOverview {
  /** Written on window blur and close. Null on a first run. */
  lastSeenAt: string | null
  /**
   * Whole days since `lastSeenAt`. The copy says "since you were last here, N days ago" rather
   * than implying yesterday, because after a week away "yesterday" is a lie (SPEC §12).
   */
  daysSince: number | null
  blocks: TodayBlock[]
  /** The one global strip above all blocks. */
  usage: UsageTotals
  liveSessions: number
  pendingApprovals: number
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
  /**
   * The skills the review chooser offers for a pull request, best first — the first is preselected
   * (SPEC §9). Names only: the skills themselves are read from disk and never owned by atlas.
   */
  reviewSkills: string[]
  /**
   * The branch a ticket reaches for human QA before its PR merges (chronos: `staging`). Empty
   * means the repo has no QA step and the `qa` status never appears (SPEC §4).
   */
  qaBranch: string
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

/* ----------------------------------------------------------------- context */

/**
 * The four scopes (SPEC §8). Each has a one-line test, and the test is what decides where a session
 * writes — the names alone are not self-explanatory enough to route by.
 */
export type ContextScope = 'project' | 'subproject' | 'ticket' | 'topic'

/** A context document: markdown with frontmatter. The file is the truth; SQLite indexes it. */
export interface ContextDoc {
  /** Path relative to `<repo>/.atlas/`, e.g. `contexts/tickets/SCHED-5203.md`. */
  id: string
  scope: ContextScope
  title: string
  tags: string[]
  links: string[]
  /** Ticket keys or sub-project slugs this applies to, for a topic that is not universal. */
  appliesTo: string[]
  updatedAt: string
  updatedBy: string
  body: string
}

/** A row of the index, without the body — enough for a list or a search result. */
export interface ContextDocSummary {
  id: string
  projectId: string
  scope: ContextScope
  title: string
  tags: string[]
  updatedAt: string
  updatedBy: string
  /** Characters in the body, so a picker can say what a source will cost to inject. */
  size: number
  /** The matching line, when this came back from a search. */
  excerpt?: string
}

/**
 * A write to `project` or `topic` scope, waiting for a human (SPEC §8). It is held as text, not
 * applied and then undone: a document a session changed without being allowed to is already wrong.
 */
export interface ContextProposal {
  id: string
  projectId: string
  sessionId: string
  scope: ContextScope
  /** The slug or key the document would be written to. */
  key: string
  title: string
  body: string
  reason: string
  proposedAt: string
  /** The document as it stands, when one exists — so the UI can show what would be added to what. */
  existingBody?: string
}

/**
 * A document an engineer ticked for a sub-project, beyond what its scopes give it. When
 * `sourceProjectId` is another project, the document is injected as read-only text — never as a
 * directory the session may edit.
 */
export interface ContextExtra {
  subProjectId: string
  sourceProjectId: string
  sourceProjectName: string
  docId: string
  addedAt: string
}

/** What a session was given at the start of a turn, so the inspector can show it. */
export interface ContextInjection {
  sources: { id: string; scope: ContextScope; title: string; size: number }[]
  totalChars: number
}

/* ---------------------------------------------------------------- sessions */

/** What the session is doing now (SPEC §4, "runtime state" — never drawn as a status group). */
export type SessionState =
  | 'idle'
  | 'running'
  | 'awaiting_permission'
  | 'interrupted'
  | 'error'
  | 'closed'

/**
 * Where a session runs and what it is for.
 *
 * `catchup` is a project session with a job: it is given a briefing of every *other* session in the
 * project on each turn, so it can be asked what happened while you were away. One per project, kept
 * out of the ordinary session lists — it is not where work is done.
 */
export type SessionTargetKind = 'worktree' | 'project' | 'catchup'

export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'

export interface Session {
  id: string
  projectId: string
  ticketId: string | null
  targetKind: SessionTargetKind
  title: string | null
  /** The SDK's own id, for `resume`. Null until the first `system/init` arrives. */
  sdkSessionId: string | null
  cwd: string
  model: string | null
  /** Reasoning effort, when the session has one set. Null means the model's own default. */
  effort: EffortLevel | null
  /** The role picker: the name of an agent from `.claude/agents` (SPEC §11). */
  role: string | null
  permissionMode: PermissionMode
  state: SessionState
  lastError: string | null
  startedAt: string
  lastActivityAt: string
  endedAt: string | null
}

/**
 * One entry in the composer's `/` menu.
 *
 * Mirrors the SDK's own `SlashCommand`, because the list comes from the running subprocess —
 * Claude Code's built-ins included — whenever there is one. Before a session starts, atlas falls
 * back to scanning `.claude/` and fills in what it can.
 */
export interface SlashCommand {
  name: string
  description: string
  /**
   * `builtin` is Claude Code's own, `atlas` is one atlas answers itself (the terminal-UI commands
   * the CLI withholds from a programmatic session); the rest is where atlas found it on disk.
   */
  source: 'builtin' | 'atlas' | 'project' | 'user' | 'plugin' | 'unknown'
  kind: 'skill' | 'command'
  /** e.g. `<file>` — shown after the name, as the CLI shows it. */
  argumentHint?: string
  /** Other names that run the same thing (`/cost` and `/stats` both run `/usage`). */
  aliases?: string[]
}

/**
 * A session with the names of the things it belongs to — what the Chat tab lists.
 *
 * The names are carried rather than looked up per row: the list is flat and global, and a renderer
 * that resolved each project and ticket itself would fill in piecewise.
 */
export interface SessionPlace extends SessionSummary {
  projectName: string
  subProjectId: string | null
  subProjectTitle: string | null
  ticketKey: string | null
  ticketTitle: string | null
  /**
   * Where the sub-ticket this session belongs to has got to, or `null` when it belongs to none.
   *
   * Carried on the session rather than fetched per ticket because the chat sidebar draws the whole
   * project → ticket → session tree from `sessions.all` alone: a status the heading cannot see is
   * a status nobody reads while they are actually working.
   */
  ticketStatus: TicketStatus | null
}

export interface SessionUsage extends UsageTotals {
  numTurns: number
  /**
   * The context window as of the latest turn (`input + cache_read` of the last result) — NOT the
   * sum of input tokens, which counts the conversation once per turn it was resent (SPEC §10).
   */
  lastContextTokens: number
}

export const EMPTY_SESSION_USAGE: SessionUsage = {
  ...EMPTY_USAGE,
  numTurns: 0,
  lastContextTokens: 0,
}

export interface SessionSummary extends Session {
  usage: SessionUsage
  /** Approvals waiting on a human right now. Lives in memory, so zero after a restart. */
  pendingApprovals: number
}

/**
 * One row of the transcript. Deliberately not the SDK's message shape: the renderer should not have
 * to learn that union, and a shape of our own is what survives an SDK upgrade.
 */
export type TranscriptEntry =
  | { kind: 'user'; seq: number; at: string; text: string }
  | { kind: 'assistant'; seq: number; at: string; text: string }
  | { kind: 'thinking'; seq: number; at: string; text: string }
  | {
      kind: 'tool'
      seq: number
      at: string
      toolUseId: string
      name: string
      /** One line — the command, the path, the pattern. Never the whole input. */
      summary: string
      input: Record<string, unknown>
      state: 'pending' | 'ok' | 'error' | 'denied'
      /** Truncated: a transcript is not a log file. */
      result?: string
    }
  | { kind: 'result'; seq: number; at: string; ok: boolean; text: string; costUsd: number }
  | { kind: 'notice'; seq: number; at: string; level: 'info' | 'warn' | 'error'; text: string }
  /**
   * `/clear`. Everything above it is out of the model's context from here on, so the transcript
   * stops showing it — but the rows stay in the database and the screen can unfold them again. A
   * cleared conversation is not a deleted one: the money was spent and the turn happened.
   */
  | { kind: 'cleared'; seq: number; at: string }

/**
 * A transcript entry before it is written: same union, minus the two fields the store assigns.
 * Mapped over `kind` on purpose — a plain `Omit<TranscriptEntry, …>` collapses the union into its
 * common keys, which silently loses `text`, `name` and the rest.
 */
export type TranscriptDraft = {
  [K in TranscriptEntry['kind']]: Omit<Extract<TranscriptEntry, { kind: K }>, 'seq' | 'at'>
}[TranscriptEntry['kind']]

export interface ApprovalQuestion {
  header: string
  question: string
  options: { label: string; description: string }[]
  multiSelect: boolean
}

/** A `canUseTool` call waiting for an answer. May stay pending indefinitely (SPEC §5). */
export interface PendingApproval {
  id: string
  sessionId: string
  toolUseId: string | null
  toolName: string
  summary: string
  input: Record<string, unknown>
  askedAt: string
  /** Set for `AskUserQuestion`, so the UI draws the choices rather than raw JSON. */
  questions?: ApprovalQuestion[]
}

export interface ApprovalAnswer {
  approvalId: string
  decision: 'allow' | 'deny'
  /** Shown to the model when denied, so it knows why and can try something else. */
  message?: string
  /**
   * For `AskUserQuestion`: the chosen option labels, keyed by the question **text** — the key the
   * tool reads them under. Keyed by anything else the model is told the question was dismissed.
   */
  answers?: Record<string, string>
}

/**
 * Which mechanism a session's `claude` subprocess will authenticate with, in Claude Code's own
 * precedence order (`agent/credentials.ts` documents the full list).
 *
 * `inherited` is the one that matters to the UI: it means the project configured no credential of
 * its own, so the session runs on whatever account the machine is signed into. Everything else is a
 * deliberate choice recorded in the project's `.atlas/config.json`.
 */
export type AuthKind =
  | 'bedrock'
  | 'vertex'
  | 'foundry'
  | 'auth-token'
  | 'api-key'
  | 'oauth-token'
  | 'profile'
  | 'inherited'

export interface AuthDescription {
  kind: AuthKind
  /** One line for the UI. Names the mechanism and, where it is not a secret, the selector. */
  label: string
}

/* ----------------------------------------------------------------- updates */

/**
 * Where the auto-updater has got to (`main/updater.ts`).
 *
 * `ready` means a new version is downloaded and waiting on disk — not that it has been applied.
 * Applying it is a relaunch, and a relaunch is gated on there being no live session
 * (`shared/update-gate.ts`).
 */
export type UpdateState = 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'error'

export interface UpdateStatus {
  state: UpdateState
  /** What is running now, from `app.getVersion()`. */
  currentVersion: string
  /** The version waiting, once one is known. Null in `idle`, `checking` and `error`. */
  availableVersion: string | null
  /** 0–100 while downloading, null otherwise. */
  percent: number | null
  /** The failure, in `error`. Never a stack. */
  message: string | null
  /**
   * How many sessions are live right now. Carried with the status so the screen can explain a
   * refused restart without a second round trip — and so the number it shows is the number the
   * refusal was actually based on.
   */
  liveSessions: number
}

/** Everything the chat screen needs in one round trip. */
export interface SessionDetail {
  session: SessionSummary
  transcript: TranscriptEntry[]
  pending: PendingApproval[]
  /** Which credential this session will use, by name only (`agent/credentials.ts`). */
  authLabel: string
  /**
   * The same thing as a value the UI can branch on. `authLabel` alone is prose — it reads well in
   * the header and tells the screen nothing about whether to call attention to it.
   */
  authKind: AuthKind
}
