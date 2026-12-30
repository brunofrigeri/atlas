/**
 * The IPC contract. The only thing both processes agree on.
 *
 * Commands are request/response (`ipcRenderer.invoke`). Events are one-way, main → renderer,
 * delivered over a single channel so the renderer has one subscription and one dispatch, exactly
 * as the SSE design had one EventSource (SPEC §2).
 *
 * Every command name is listed in `Commands`; the preload bridge is generated from that list, so
 * adding a command here and handling it in main is all that is needed — the renderer can never
 * reach a channel that is not declared.
 */

import type {
  EffortLevel,
  ModelChoice,
  ApprovalAnswer,
  AutoRebaseRun,
  BaseStatus,
  Capability,
  CapabilityDetail,
  Diagnostic,
  ContextDoc,
  ContextDocSummary,
  ContextExtra,
  ContextInjection,
  ContextProposal,
  ContextScope,
  PendingApproval,
  PermissionMode,
  PrCounts,
  PrReview,
  Project,
  ProjectConfig,
  PrState,
  ReviewChoice,
  ReviewQueue,
  ProjectSummary,
  RebaseResult,
  RemovalResult,
  SessionDetail,
  SessionPlace,
  SessionSummary,
  SessionUsage,
  SlashCommand,
  SubProject,
  SubProjectStatus,
  SubProjectSummary,
  Ticket,
  TicketStatus,
  TicketSummary,
  TodayOverview,
  TranscriptEntry,
  UntrackedCandidate,
  UpdateStatus,
  Worktree,
  WorktreeDirt,
  WorktreeProgress,
} from './types'

/** Single channel for main → renderer events. */
export const EVENT_CHANNEL = 'atlas:event'

/** Prefix for command channels: `atlas:cmd:<name>`. */
export const COMMAND_PREFIX = 'atlas:cmd:'

export interface HealthReport {
  ok: boolean
  version: string
  electron: string
  node: string
  chrome: string
  dbPath: string
  /** Schema version actually applied, for spotting a half-run migration. */
  schemaVersion: number
  startedAt: string
}

/** Everything the Project screen needs in one round trip. */
export interface ProjectDetail {
  /** The summary, so the screen's own totals are the ones the Projects list shows. */
  project: ProjectSummary
  config: ProjectConfig
  subProjects: SubProjectSummary[]
  looseTickets: TicketSummary[]
  worktrees: Worktree[]
}

export interface SubProjectDetail {
  project: Project
  subProject: SubProject
  tickets: TicketSummary[]
}

export interface CreateTicketInput {
  projectId: string
  subProjectId: string | null
  key: string
  title: string
  /** Overrides the slug derived from the title, which is what the branch name is built from. */
  slug?: string
  baseType: 'branch' | 'ticket'
  baseBranch?: string | null
  baseTicketId?: string | null
  /** Create the worktree straight away. When false the sub-ticket starts as `not_started`. */
  createWorktree: boolean
  /** The branch already exists — `new-worktree.sh --existing`. */
  existingBranch?: boolean
}

/**
 * Commands: name → [argument, result]. `void` argument means no payload.
 *
 * One flat namespace, dot-separated by area. Adding a command here and a handler in
 * `src/main/commands.ts` is all that is needed — the preload bridge is derived from this map, so
 * the renderer can never reach a channel main has not declared.
 */
export interface Commands {
  'health': [void, HealthReport]
  'settings.get': [{ key: string }, string | null]
  'settings.set': [{ key: string; value: string }, void]
  /**
   * Which conversation is on screen, so notifications stay quiet about it. Null when the chat
   * screen is closed. The renderer has to say, because only it knows what is being looked at.
   */
  'app.watching': [{ sessionId: string | null }, void]

  // Updates
  /** The current state, for a screen that has just opened and has missed the events so far. */
  'update.status': [void, UpdateStatus]
  /** Ask now rather than waiting for the next scheduled check. Returns the state it moved to. */
  'update.check': [void, UpdateStatus]
  /**
   * Relaunch into the downloaded version. Refuses — with the reason — while a session is live; the
   * gate is `shared/update-gate.ts`, enforced in main so a stale screen cannot talk its way past it.
   */
  'update.install': [void, { installing: boolean; reason: string | null }]

  // Projects
  'projects.list': [void, ProjectSummary[]]
  /** Opens the native folder picker. Returns null when the user cancels. */
  'projects.pickFolder': [void, string | null]
  'projects.add': [{ root: string }, Project]
  'projects.get': [{ id: string }, ProjectDetail]
  'projects.update': [
    { id: string; patch: Partial<Pick<Project, 'name' | 'defaultBranch' | 'worktreeDir' | 'branchPrefix'>> },
    Project,
  ]
  /** Forgets the project. Never touches disk. */
  'projects.remove': [{ id: string }, void]
  'projects.config.set': [{ id: string; config: ProjectConfig }, ProjectConfig]
  /** The copy-manifest checklist: untracked and ignored paths, minus the obvious noise. */
  'projects.copyCandidates': [{ id: string }, UntrackedCandidate[]]

  // Sub-projects
  'subProjects.create': [{ projectId: string; title: string; key?: string }, SubProject]
  'subProjects.get': [{ id: string }, SubProjectDetail]
  'subProjects.update': [
    { id: string; patch: { title?: string; status?: SubProjectStatus; key?: string | null } },
    SubProject,
  ]
  'subProjects.remove': [{ id: string }, void]

  // Sub-tickets
  'tickets.create': [CreateTicketInput, Ticket]
  'tickets.update': [{ id: string; patch: { title?: string; subProjectId?: string | null } }, Ticket]
  /** Hand-set the status. Released when the derived status moves further along (SPEC §4). */
  'tickets.setStatus': [{ id: string; status: TicketStatus | null }, Ticket]
  /**
   * Re-derive every sub-ticket's status in the project from what can be observed right now.
   *
   * It already runs on base refreshes and PR polls, but those are on their own clock: when you have
   * just merged something, the only honest answer to "is this board current?" is to go and look.
   */
  'tickets.refreshStatuses': [{ projectId: string }, void]
  /** What this sub-ticket's base is doing — behind/ahead, merged, and whether a rebase may run. */
  'tickets.baseStatus': [{ id: string }, BaseStatus]
  /**
   * Every sub-ticket's base status in one pass. The rows need this at a glance, and one query per
   * row would be four git processes per sub-ticket on every screen load.
   */
  'projects.baseStatuses': [{ id: string }, BaseStatus[]]
  /** Catch up with the base. Refused while a session runs, the tree is dirty, or mid-rebase. */
  'tickets.rebase': [{ id: string }, RebaseResult]
  /** Move a dependent whose base has merged onto the default branch. */
  'tickets.retarget': [{ id: string }, RebaseResult]
  /** Put the branch back, within the 10-minute window. */
  'tickets.undoRebase': [{ id: string }, RebaseResult]
  /** Done is the standing yes to removing the worktree (SPEC §7.4). */
  'tickets.markDone': [{ id: string }, RemovalResult | null]
  'tickets.remove': [{ id: string }, void]

  // Worktrees
  'worktrees.create': [{ ticketId: string; existing?: boolean }, Worktree]
  'worktrees.inspect': [{ worktreeId: string }, WorktreeDirt]
  /**
   * `force` is the only `--force` path and requires `confirmPhrase` to equal the branch name — the
   * renderer asks for it, and main checks it again rather than trusting that it did.
   */
  'worktrees.remove': [
    { worktreeId: string; force?: boolean; confirmPhrase?: string },
    RemovalResult,
  ]
  'worktrees.reapply': [{ worktreeId: string }, Worktree]
  /** `<short sha> <subject>` per commit the hold is protecting. */
  'worktrees.commits': [{ worktreeId: string }, string[]]
  /** Pushes the branch, then re-runs the gate. The only command that writes to a remote. */
  'worktrees.pushAndRemove': [{ worktreeId: string }, RemovalResult]
  /** Open the worktree (or the main checkout) in the project's configured editor. */
  'worktrees.openInEditor': [{ path: string; projectId: string }, void]
  'shell.reveal': [{ path: string }, void]

  // Sessions
  /** A sub-ticket's sessions, or a project's (ticketId null) — the session sidebar. */
  'sessions.list': [{ projectId: string; ticketId?: string | null }, SessionSummary[]]
  'sessions.create': [
    {
      projectId: string
      /** Null for a project session: no branch, no worktree, cwd = the main checkout. */
      ticketId?: string | null
      title?: string
      model?: string
      effort?: EffortLevel
      role?: string
      permissionMode?: PermissionMode
    },
    SessionSummary,
  ]
  /** Every session, newest first, with the project / sub-project / sub-ticket it belongs to. */
  'sessions.all': [void, SessionPlace[]]
  /** Give a session a name, or clear it back to untitled with an empty string. */
  'sessions.rename': [{ id: string; title: string }, SessionSummary]
  /** The project's catch-up session, created on first ask. At most one per project. */
  'sessions.catchUp': [{ projectId: string }, SessionSummary]
  /** Store the default mode and apply it to every session. Returns how many changed. */
  'sessions.setDefaultMode': [{ mode: PermissionMode | '' }, number]
  'sessions.get': [{ id: string }, SessionDetail]
  /** Starts the subprocess if it is not already running, then queues the prompt. */
  'sessions.send': [{ id: string; text: string }, void]
  /**
   * Keep a file dropped or pasted into the composer, and answer with the absolute path to put in
   * the message. The bytes are copied, not referenced: a clipboard image has no path, and a path
   * into Downloads is one `rm` away from a prompt that points at nothing.
   */
  'sessions.attach': [{ sessionId: string; name: string; bytes: Uint8Array }, string]
  'sessions.interrupt': [{ id: string }, void]
  'sessions.setPermissionMode': [{ id: string; mode: PermissionMode }, void]
  /**
   * The models this session can run on, with the effort levels each one accepts. Asked of the
   * running subprocess; `warm` starts it first, which costs nothing until a prompt is sent.
   */
  'sessions.models': [{ sessionId: string; warm?: boolean }, ModelChoice[]]
  /** Set the model and/or the effort. Empty string means "back to the default". */
  'sessions.setModel': [
    { id: string; model: string | ''; effort: EffortLevel | '' },
    void,
  ]
  /** Answers a parked `canUseTool`. Returns false when the approval is already gone. */
  'sessions.answer': [ApprovalAnswer, boolean]
  /** Resumes an interrupted session by its `sdkSessionId`. Never automatic (SPEC §5). */
  'sessions.resume': [{ id: string }, SessionSummary]
  'sessions.close': [{ id: string }, void]
  'sessions.remove': [{ id: string }, void]
  /** Every approval waiting on a human, across every live session — the pending popover. */
  'sessions.pending': [void, PendingApproval[]]
  /** The roles the role picker offers: agents on disk for this project (SPEC §11). */
  'sessions.roles': [{ projectId: string }, AgentChoice[]]
  /**
   * The composer's `@` completion: paths under this session's own cwd, best match first. Keyed on
   * the session rather than the project because a sub-ticket session works in its worktree.
   */
  'sessions.files': [{ sessionId: string; query: string }, string[]]
  /**
   * The composer's `/` completion. Asked of the running subprocess, which owns the real list
   * (built-ins, skills, plugins, MCP); falls back to a scan of `.claude/` before it starts.
   */
  'sessions.commands': [{ sessionId: string; warm?: boolean }, SlashCommand[]]

  /** Context documents (SPEC §8). The reader, the picker and the proposal queue. */
  'context.list': [{ projectId: string; scope?: ContextScope }, ContextDocSummary[]]
  'context.get': [{ projectId: string; docId: string }, ContextDoc | null]
  'context.search': [{ projectId: string; query: string }, ContextDocSummary[]]
  /** Rebuilds one project's index from disk. The repair button, and what startup calls. */
  'context.reindex': [{ projectId: string }, number]
  /** An engineer's own edit, from the reader. Appends like a session's write does. */
  'context.append': [
    { projectId: string; scope: ContextScope; key: string; body: string; title?: string },
    ContextDoc,
  ]
  /**
   * What this session's next turn carries, for the chat's context inspector. Derived from the
   * session's scopes rather than read back from a running subprocess, so it answers for an idle
   * session too — which is why the UI labels it "next turn", not "last turn".
   */
  'context.forSession': [{ sessionId: string }, ContextInjection]
  /** `projectId` omitted means every project — the badge in the shell. */
  'context.proposals': [{ projectId?: string }, ContextProposal[]]
  /** The picker, per sub-project. `set` replaces the whole set. */
  'context.extras': [{ subProjectId: string }, ContextExtra[]]
  'context.setExtras': [
    { subProjectId: string; picks: { sourceProjectId: string; docId: string }[] },
    void,
  ]
  /** Every project's documents, for the picker's cross-project tab. */
  'context.allDocs': [void, ContextDocSummary[]]
  'context.accept': [{ id: string }, void]
  'context.reject': [{ id: string }, void]

  /** Run the opt-in auto-rebase now. Returns an empty run when the project has it switched off. */
  'projects.autoRebase': [{ id: string }, AutoRebaseRun]

  /** This sub-ticket's pull request, and whether one could be opened (SPEC §7). */
  'tickets.prState': [{ id: string }, PrState]
  /** Pushes the branch and opens a draft PR against its base. Only ever from a button. */
  'tickets.openDraftPr': [{ id: string }, PrState]
  /** Points an open PR at the default branch, after its base landed. */
  'tickets.retargetPr': [{ id: string }, PrState]

  /* ------------------------------------------- the review queue (SPEC §9) */

  /** From the cache. Draws instantly; `fetchedAt` says how old it is. */
  'prs.queue': [{ projectId: string; includeOther?: boolean }, ReviewQueue]
  /** Polls `gh` now, then returns the queue. The `Refresh` button and the first open. */
  'prs.refresh': [{ projectId: string }, ReviewQueue]
  /** `PRs by me — N opened · M merged`, rolling 7 days. Null numbers mean no `gh`. */
  'prs.counts': [{ projectId: string }, PrCounts]
  /** Every project's queue at once, for `/prs`. */
  'prs.all': [void, ReviewQueue[]]
  /** The chooser's options: skills on disk, project favourites first, with measured estimates. */
  'prs.reviewChoices': [{ projectId: string }, ReviewChoice[]]
  /** Starts a review in an ephemeral worktree in plan mode. Returns once its session exists. */
  'prs.startReview': [
    { projectId: string; number: number; mode: 'skill' | 'interactive'; skill?: string | null },
    PrReview,
  ]
  'prs.reviews': [{ projectId: string; number?: number }, PrReview[]]
  /** The findings markdown, or null when the review wrote none. */
  'prs.findings': [{ reviewId: string }, string | null]

  /** Today (SPEC §12): one block per project, plus the global strip. */
  'today.overview': [void, TodayOverview]
  /**
   * Marks now as "seen", which is what *Changed while you were away* is measured against. Called
   * when Today has been read — not on every navigation, or the window would always be empty.
   */
  'today.markSeen': [void, void]

  /** Agents, skills and commands on disk, with usage attributed from the event stream (SPEC §11). */
  'capabilities.list': [{ projectId: string }, Capability[]]
  'capabilities.get': [
    { projectId: string; kind: Capability['kind']; name: string },
    CapabilityDetail | null,
  ]
  /** Writes the file in place, with its frontmatter validated. Never reformats it. */
  'capabilities.write': [
    { projectId: string; kind: Capability['kind']; name: string; text: string },
    CapabilityDetail | null,
  ]
  /** The file as it is on disk, for the editor. */
  'capabilities.read': [{ projectId: string; kind: Capability['kind']; name: string }, string]

  /**
   * The preflight (M5). Runs the projects' `${cmd:…}` credential helpers, so it is deliberately
   * on-demand rather than on startup — a screen someone opened, not a cost they did not ask for.
   */
  'diagnostics.run': [void, Diagnostic[]]
}

/** One entry in the role picker. */
export interface AgentChoice {
  name: string
  description: string
  /** Where it came from, so a project override is visible as one. */
  source: 'project' | 'user'
  model?: string
}

export type CommandName = keyof Commands
export type CommandArg<N extends CommandName> = Commands[N][0]
export type CommandResult<N extends CommandName> = Commands[N][1]

/**
 * Events: a discriminated union on `type`. Keep payloads flat and serialisable — they cross a
 * structured-clone boundary, so no class instances, no functions, no Date objects (use ISO strings).
 */
export type AtlasEvent =
  | { type: 'heartbeat'; at: string; uptimeMs: number }
  | { type: 'app.ready'; at: string }
  | { type: 'error'; at: string; scope: string; message: string }
  /** One per step of worktree creation, as it happens. */
  | { type: 'worktree.progress'; progress: WorktreeProgress }
  | { type: 'worktree.changed'; worktreeId: string; ticketId: string }
  | { type: 'ticket.changed'; ticketId: string; projectId: string }
  | { type: 'project.changed'; projectId: string }
  /** A row was written to (or rewritten in) the transcript. */
  | { type: 'session.entry'; sessionId: string; entry: TranscriptEntry }
  /**
   * The assistant turn so far, re-sent on every delta. The whole text, not the increment: a
   * dropped event then costs one frame of smoothness rather than a hole in the paragraph.
   */
  | { type: 'session.delta'; sessionId: string; text: string }
  | { type: 'session.changed'; sessionId: string }
  | { type: 'session.approval'; sessionId: string; approval: PendingApproval }
  /**
   * An approval that nobody can answer any more, because the subprocess it was parked on is gone
   * (`/clear`, a closed session, a crash). Without it the card sat there taking clicks that resolved
   * nothing.
   */
  | { type: 'session.approvalGone'; sessionId: string; approvalId: string }
  | { type: 'session.usage'; sessionId: string; usage: SessionUsage }
  /** A context document was written or reindexed — the reader and the picker refetch. */
  | { type: 'context.changed'; projectId: string; docId: string }
  /** A session asked to write at project or topic scope; the pending badge goes up. */
  | { type: 'context.proposed'; projectId: string; proposal: ContextProposal }
  /** An auto-rebase pass did something. Nothing is emitted when it had nothing to do. */
  | { type: 'autoRebase.ran'; run: AutoRebaseRun }
  /** A poll changed this project's pull requests — the queue and the strip refetch. */
  | { type: 'prs.changed'; projectId: string }
  /** A review started, finished or failed. */
  | { type: 'review.changed'; review: PrReview }
  /**
   * A desktop notification was clicked. Main names the session; the renderer turns it into a route,
   * because the router is the renderer's (`notify.ts`).
   */
  | { type: 'notify.activate'; sessionId: string }
  /** The auto-updater moved: found something, downloaded a slice of it, or failed. */
  | { type: 'update.status'; status: UpdateStatus }

export type AtlasEventType = AtlasEvent['type']

/** Shape exposed on `window.atlas` by the preload bridge. */
export interface AtlasBridge {
  invoke<N extends CommandName>(name: N, arg: CommandArg<N>): Promise<CommandResult<N>>
  /** Returns an unsubscribe function. */
  subscribe(listener: (event: AtlasEvent) => void): () => void
  platform: NodeJS.Platform
}
