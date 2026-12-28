# atlas — current decisions

`atlas-plan.md` (in `~/Desktop/Projects/`) is the full reasoning and the history of how we got here.
It is written as a running log: **later sections supersede earlier ones.** This file is the flattened
result — the state of every decision as of 2026-12-17. When the two disagree, this file wins.

The visual reference is `~/Desktop/Projects/atlas-mockup/index.html` (static, clickable, light/dark).

---

## 1. What it is

A single-user Electron desktop app for running Claude Agent SDK sessions across several repos, where
each unit of work gets its own git worktree, and the work inside a repo is organised so parallel
sessions can share what they learn.

**Hierarchy** (his words, used in the UI and in code):

```
Project          a folder on disk, a git repo. No status.
  Sub-project    a unit of work inside it. HAS status. Code identifier: SubProject.
    Sub-ticket   one branch, one worktree, one chat. HAS status. Code identifier: Ticket.
  One-off ticket a sub-ticket with no sub-project (subProjectId = null).
  Project session a session with no branch and no worktree, cwd = the main checkout.
```

## 2. Stack

| Layer | Choice |
|---|---|
| Shell | **Electron 38** + `electron-vite` + `electron-builder` (local unsigned `.app`, no notarisation, no auto-update) |
| Main process | Node 22 (Electron 38's bundled runtime). Owns SQLite, git, `gh`, and every `SessionRunner`. |
| Renderer | React 19, TypeScript 5.9, Vite 7, `react-router` 7 **hash router** (loads from `file://`) |
| Transport | **Electron IPC** — `invoke` for commands, `webContents.send` for the event stream. No HTTP, no SSE, no port. |
| DB | `better-sqlite3` 12, WAL, at `~/.atlas/atlas.sqlite` |
| Agent | `@anthropic-ai/claude-agent-sdk` (pin the exact version; all SDK code confined to `src/main/agent/`) |
| Git | `simple-git` + `execa` for `gh` |
| State | TanStack Query 5 (server state) + Zustand 5 (live session state) |
| Styling | Tailwind v4 + CSS variables for theme tokens |
| Markdown | `react-markdown` + `remark-gfm` + **`rehype-sanitize`, raw HTML disabled** + `shiki` |
| Tests | vitest (git layer against temp repos, context injection, event normaliser, store reducers) |

**Deviation from the plan:** single package, not a pnpm workspace with `packages/shared`. The workspace
existed to share types between a server and a web client; with IPC there is one process tree, so shared
types live in `src/shared/`.

### Electron security — non-negotiable

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`.
- Renderer gets a **narrow `contextBridge` API** (one method per command + one subscribe). Never
  `ipcRenderer`, never `fs`.
- **No remote content.** `will-navigate` and `setWindowOpenHandler` blocked; external links via
  `shell.openExternal`.
- Model-written markdown is rendered **sanitised** *and* with node integration off. Both layers required.

## 3. Screens

Routes and the mockup section they correspond to:

| Route | Screen | Notes |
|---|---|---|
| `/` | **Today** | Landing. Grouped **by project**, one block each, ordered by last activity. Quiet projects collapse to one line. |
| `/projects` | Projects | Flat list, no status. Path, counts, usage. |
| `/p/:projectId` | Project | Usage strip (one line), open-PR review queue, project sessions, sub-projects grouped by status, one-off tickets |
| `/p/:projectId/s/:subId` | Sub-project | Summary panel leads; full expandable CONTEXT.md; sub-tickets grouped by status; plans & documents |
| `/p/:projectId/s/:subId/t/:ticketId` | Sub-ticket chat | Session sidebar + conversation + collapsible inspector |
| `/sessions` | **Chat** | Every session, newest first, grouped by project → sub-project → sub-ticket. A row opens that session on its own chat screen. Sessions are renamable here and in the sidebar: a session starts untitled. |
| `/prs` | Pull requests | Grouped by state, collapsible. No throughput table. |
| `/skills` | Agents & skills | Scope list + detail + usage + edit |
| `/doc/:docId` | Document reader | Rendered plans and context docs |

Global chrome: breadcrumb + **back control** (real history), `Sessions N ▾` popover, `N pending` popover,
theme toggle.

## 4. Status vocabularies

Three different things. Do not merge them.

**Sub-project status** — `not_started` `○` / `wip` `◐` / `completed` `✓` / `archived` `▪`.
Completed is not deletion: context, documents, history and usage are kept and stay selectable.
One transition is automatic — `not_started` → `wip` when its first sub-ticket gets a worktree.
Completed and Archived stay deliberate acts.

**Sub-ticket status** — derived every base-refresh and PR poll, overridable:

| Status | Glyph | Derived from |
|---|---|---|
| `not_started` | `○` | no worktree |
| `in_progress` | `◐` | worktree exists, no PR |
| `in_review` | `◆` | PR open |
| `qa` | `⬢` | branch is an ancestor of `origin/staging` (chronos-specific; hidden where no `staging`) |
| `done` | `✓` | PR `mergedAt` set |
| `blocked` | `⚠` | held worktree, rebase conflict, or `CHANGES_REQUESTED` |

Override rule: an override sticks until the derived status moves *further along* the flow, then the
derived value wins and the override clears. (Without this, an override freezes a ticket forever.)
`blocked` ranks with `in_progress`, not above it — a transient hold must not clear a deliberate
`qa` or `done` mark.

`Mark done` that hits the removal gate leaves the sub-ticket **`blocked`, with no override**, not
`done`: the row has to show the state that needs a human, and a `done` override would freeze it
there since a hold never counts as progress past one. A removal that succeeds sets `done` *as* an
override, because with the worktree gone there is nothing left to derive it from.

**Runtime state** — what the session is doing now (`running`, `awaiting approval`, `idle`, `interrupted`,
`behind N`). Shown as the dot + text on the row, never as the group.

## 5. Sessions

One session = one SDK session = one `claude` subprocess, `cwd` = its worktree or the main checkout.
atlas never calls the model API itself.

- `query()` with a streaming input generator (keeps the subprocess alive between turns).
- `systemPrompt: { type:'preset', preset:'claude_code', append }`, `settingSources: ['user','project','local']`
  so the repo's CLAUDE.md / agents / skills / hooks load.
- `agent` option = the role picker. `model` per sub-ticket, defaulting per project.
- **Model and effort are per session, and the list is Claude Code's.** `sessions.models` asks the
  running subprocess (`supportedModels()`) for the models and the effort levels each one accepts;
  atlas keeps no list, because a hardcoded one offers models that are gone and hides the ones that
  arrived. `sessions.setModel` writes both to the row — so a session set before its first prompt
  starts on that model — and calls `setModel()` on a live session. Effort is a `query()` option with
  no live setter, so a change to it lands at the next start and the transcript says so.
- **Model, effort and mode live behind one chip** in the conversation header (`RunPicker`), not as a
  row of dropdowns: they are set once and read never. The sidebar's *defaults for the next session*
  (mode, role) are folded away for the same reason.
- `canUseTool` → UI approval, may stay pending indefinitely.
- **atlas is the permission authority, so atlas honours the mode.** Supplying `canUseTool` means the
  SDK asks about every tool call whatever `permissionMode` says — Claude Code's modes stop *it*
  prompting, not us. `shared/permission.ts` decides: `bypassPermissions` runs everything,
  `acceptEdits` runs edits only, `default` and `plan` ask. Read per call, so switching the mode
  takes effect on the next tool. `AskUserQuestion` is never auto-allowed in any mode: it is not a
  permission, and "allowing" it without an answer hands the model an empty one.
- **Session trees fold.** Project and ticket headings are buttons (`aria-expanded`); the project you
  are in opens, the rest stay folded, and the exceptions you click are kept in `localStorage` — the
  view's state, not the work's. Sessions with no ticket are one group, drawn last under the tickets.
- The **default mode** is a stored setting (`sessions.defaultMode`), applied to new sessions *and* to
  every existing one when it changes — live sessions through the runner, idle ones recorded for
  their next start. A default that only reached sessions not created yet changed nothing the person
  could see.
- `includePartialMessages` for streaming deltas.
- `env` per project, merged over `process.env` (**the SDK replaces env — must spread**).
- **Credentials are per project, through that `env`.** A session is a `claude` subprocess, so "a
  different token per project" is a different environment on the spawn, resolved in
  `src/main/agent/credentials.ts` at session start. Values never sit in `config.json`: they indirect
  through `${env:NAME}`, `${file:path}` or `${cmd:…}` (atlas's `apiKeyHelper` — a command that
  prints a token, cached 5 min). A value that fails to resolve is left **unset**, never empty: an
  empty `ANTHROPIC_API_KEY` still outranks the sign-in it would fall back to. `describeAuth` mirrors
  Claude Code's documented precedence (cloud provider → `ANTHROPIC_AUTH_TOKEN` → `ANTHROPIC_API_KEY`
  → `apiKeyHelper` → `CLAUDE_CODE_OAUTH_TOKEN` → profile → the machine's `/login`) so a project can
  show which credential it will use, by name, before a session spends anything. A project that sets
  nothing inherits this machine's `claude` sign-in. Note `settingSources` lets a repo's own
  `.claude/settings.json` `env` block override what we pass — Claude Code's behaviour, not ours.
- Resume by `sdkSessionId`. On boot, sweep `running|awaiting_permission` → `interrupted`; nothing auto-resumes.
- `targetKind: 'worktree' | 'project' | 'catchup'`. Project sessions default to **plan mode**.
- Cap live sessions at `maxLiveSessions` (8); refuse beyond with a clear error.
- A session can be **named** at any time, and starts untitled: the first prompt is often a bad name
  for what the session turns out to be about.
- **Slash commands must do the job they name.** A command in the menu is either passed to the
  subprocess, which owns it, or answered by atlas — and a command whose meaning is split between the
  two is answered by atlas, whole. `/status` (the SDK withholds its TUI commands) and `/clear` (the
  context is the subprocess, but the conversation on screen and the stored `sdkSessionId` are ours)
  are atlas's; they shadow any SDK command of the same name so the menu never offers two.
  `/clear` stops the subprocess, forgets `sdkSessionId` so the next turn cannot resume what was just
  cleared, and writes a `cleared` row. **Transcript rows are never deleted** — the turns happened and
  were paid for — the screen folds them away behind one control.
- **Catch-up session**, one per project, `targetKind: 'catchup'`, create-or-return, plan mode, kept
  out of every ordinary session list (it is how you *read* the list). Each of its turns is prefixed
  with a generated briefing of every other session in the project — state, place, last activity,
  turns, spend — because the subprocess cannot see atlas's database and "what happened while I was
  away" has to be answered from the state now. The transcript records the question alone, not the
  briefing. The briefing cites each session as a `#/p/…` link built by `shared/session-route.ts`,
  the same module the session lists use, and the markdown renderer routes those links in-app rather
  than reloading the renderer.

## 6. Worktrees

Create: reproduce `~/.claude/chronos-overrides/new-worktree.sh` — branch from `origin/<base>`, path
`<root>/<worktreeDir>/<branch>`, post-create commands, copy the configurable untracked-file manifest,
apply overlays (generalises `apply.sh`, with the upstream-blob staleness warning).

**Done → remove automatically.** Triggered by PR-merge detection *or* `Mark done`. Gate, re-checked
immediately before removal: clean tree, no unpushed commits, no rebase in progress, no live session.
Then `git worktree remove` **without `--force`** → `git branch -d` → `git worktree prune`.

**Gate fails → hold, never force.** `worktree.state='held'` + `heldReason`, row expands with the specific
count and `Show commits` / `Push & remove` / `Remove anyway` (the only `--force` path, confirm-phrase
required). Held worktrees count toward "Needs you". Never retried automatically.

## 7. Dependent branches

`baseType: 'branch' | 'ticket'`. Dependents branch from the base ticket's local tip and open **draft**
PRs against the base branch, retargeted to `develop` when it merges.

- Track `behind`/`ahead` via `rev-list`; `baseMergedIntoDefault` via `gh` or `merge-base --is-ancestor`.
- Catch-up is **rebase**, manual and one-click. Refused while the session runs or the tree is dirty.
- Conflict → leave the rebase in progress, hand it to that ticket's own session with instructions.
- Base merged → `git rebase --onto origin/develop <archTip> <branch>` + `gh pr edit --base develop`.
- `autoRebaseDependents` opt-in per project, default off: idle + clean + not diverged only; a conflict
  **aborts** back to the prior tip; 10-minute `undo`; serialised per project.
- atlas never pushes and never force-pushes on its own.

## 8. Context architecture

Files are the truth, SQLite is the index (same split as the chronos app's disk cache + FTS index).

```
<repo>/.atlas/                    git-excluded via .git/info/exclude, its own git repo
  config.json
  contexts/
    project.md                    scope: project
    subprojects/<slug>.md         scope: subproject   (was CONTEXT.md)
    tickets/<KEY>.md              scope: ticket
    topics/<slug>.md              scope: topic — subject-based, belongs to no node
  docs/                           plans and reviews the sessions write
```

Markdown + YAML frontmatter (`id`, `scope`, `title`, `tags`, `links`, `appliesTo`, `updatedAt`, `updatedBy`).
Index: `context_docs` + `context_docs_fts` (FTS5), rebuilt **from** disk on startup and on file change.
Never the reverse. No embeddings in v1.

**Routing** — each scope has a one-line test, given to the session in its system prompt:

| Scope | Test |
|---|---|
| `ticket` | true only while I build this sub-ticket |
| `subproject` | a sibling sub-ticket must know |
| `project` | true for the repo regardless of what we build |
| `topic` | true about a subject, and outlives this project |

Sessions write `ticket` and `subproject` docs freely. Writes to `project` and `topic` go through a
**proposal** that appears in the pending popover for him to accept or reject.

**Injection** — on first message: project doc, own sub-project doc, own ticket doc, matching topics,
plus anything ticked in the picker (cross-project sources are **read-only text**, never
`additionalDirectories`, each labelled with origin and status). Mid-session changes arrive **only**
through the `UserPromptSubmit` hook's `additionalContext` — the SDK ignores system-prompt changes after
the first request.

## 9. Pull requests

One `gh` poller per project (2 min while a window is open, plus on demand), cached in `pull_requests`.

- **Two numbers only** in the project strip: `PRs by me — N opened · M merged` (rolling 7 days).
  No throughput table, no approval-rate metric — GitHub's PR fields carry no "approved at" timestamp.
- **Review queue** grouped by state, collapsible: review-requested-from-you `◉`, yours-unreviewed `○`,
  changes-requested `◆`, approved-not-merged `✓`, draft/stacked `▪`. Rows show `headRef → baseRef`.
- **Review** opens a chooser: run a skill unattended (project's `reviewSkills`, default preselected,
  estimated cost) or open an interactive session. Both run in an **ephemeral worktree in plan mode**;
  findings written to `.plans/pr-<n>-review.md`. Posting back to GitHub is **not** in v1.
- `approved, not merged` surfaces in the pending popover — it is an action, not a statistic.
- No `gh` / not authenticated → `unavailable`, never `0`.

## 10. Usage

From each `result` message: `input_tokens`, `output_tokens`, `cache_creation_input_tokens`,
`cache_read_input_tokens`, `total_cost_usd`.

**The trap:** cumulative input tokens are *not* context size — every turn resends the conversation.
Billing totals come from the sum; the **context window** figure comes from the latest turn only
(`input + cache_read` of the most recent `result`), stored as `lastContextTokens`. Display as two
different things.

Cost always read from `total_cost_usd`, never computed from token counts (so Bedrock vs first-party
pricing is never modelled here).

Aggregates: sub-ticket = its sessions; sub-project = its sub-tickets; project = its sub-projects **plus
loose/one-off tickets and project sessions** (sum over sessions, not over sub-tickets).

Placement: full breakdown in the chat inspector's Usage tab; **cost in USD only above the composer**;
`tok · $` on rows; one-line strip on the project; global strip on Today.

## 11. Agents & skills

Read from disk, never owned: project `.claude/{agents,skills,commands}`, user `~/.claude/…`, plugins.
Watched with `chokidar`. One source feeds the role picker, the context picker and the review chooser.

Usage attributed from data already in the event stream: a session with `agent: <name>` = one run;
a `Skill` tool call = one run. Shows runs, this week, spend, avg/run, last used. Unused capabilities
stay listed, **dimmed** (`0 runs · never`).

Detail: frontmatter table, rendered body, recent runs. `Edit` writes the file in place with frontmatter
validation. **Local overrides called out** with source path, upstream-blob drift and a `Diff`.
atlas does not version these files — the repo and the dotfiles already have git.

## 12. Today

One block per project, ordered by last activity. Inside each block: *Where you left off*,
*Waiting on you*, *Changed while you were away*. One global strip above all blocks. Quiet projects
collapse to a single group.

*Where you left off* rows carry **the last assistant message, quoted** (that is what restores context),
and **how it stopped** — `awaiting your approval` (with the command), `ended cleanly` (with what it
produced), or `interrupted mid-turn` (shown with `worktree clean — nothing lost`).

`lastSeenAt` written on window blur/close. If atlas was closed for days, say `since you were last here,
N days ago` rather than implying yesterday.

---

## Build order

| M | Scope | Done when |
|---|---|---|
| **M0** | Electron skeleton: main/preload/renderer, IPC event bus, SQLite + migrations, theme tokens, hash router, screen stubs, `pnpm app:build` | app launches, health IPC round-trips, heartbeat visible, theme toggles, `.app` runs |
| **M1** | Projects + worktrees: add project, config + copy manifest, create worktree with progress, dirty detection, done→removal + held state, sub-project status + grouping | creating `SCHED-XXXX` matches `new-worktree.sh` + `.env`; `apply.sh --check` passes; clean merged ticket removes unattended; unpushed commit holds and names the count |
| **M2** | Sessions: `SessionRunner`, streaming transcript, tool rows, inline approvals (incl. `AskUserQuestion`), interrupt, resume, role picker, usage accumulation, session sidebar, pending popover. **Project sessions first** — no worktree needed. | run a real chronos ticket end to end; kill mid-turn, restart, resume |
| **M3** | Context architecture + document reader: four scopes, FTS index, routing rules, proposals, picker (incl. cross-project), full expandable context, plans rendered | ticket A appends a decision; ticket B's next turn shows it and acts on it |
| **M4** | Dependent branches: base tracking, rebase with its three refusals, conflict hand-off, retarget, stacked draft PRs, opt-in auto-rebase | the five-ticket scenario works against a scratch repo |
| **M4.5** | PR tracker + review queue + review chooser (independent of M4) | review-requested PRs appear; a skill review runs headless and writes findings |
| **M5** | Today dashboard, Agents & skills screen, command palette, keyboard map, virtualised transcript, error states, packaged build | daily-driver |
