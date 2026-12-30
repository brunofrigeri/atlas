# atlas

A desktop workbench for running Claude Agent SDK sessions across repos, worktrees and branches.
Projects → sub-projects → sub-tickets, one worktree and one chat per sub-ticket.

**[SPEC.md](SPEC.md) is the contract.** It holds every decision; this file only covers running the code.

## Installing it

Download the latest `.dmg` from **[Releases](https://github.com/brunofrigeri/atlas/releases/latest)**
— no clone, no toolchain. Open it and drag Atlas to Applications.

Builds are not yet signed with an Apple Developer ID, so macOS will refuse the first launch
("Atlas is damaged" or "unidentified developer"). That is Gatekeeper reacting to the missing
signature, not a broken download. Until signing is in place, clear the quarantine flag once:

```bash
xattr -dr com.apple.quarantine /Applications/Atlas.app
```

**Unsigned builds do not auto-update.** Squirrel.Mac refuses to apply an unsigned update, so a copy
installed this way will report itself up to date forever and has to be replaced by hand. Once a
Developer ID certificate is in place, releases are signed and notarised and the app updates itself
— it checks on launch and every six hours, downloads in the background, and applies the new version
when you quit, never while a session is running.

## Running it from source

```bash
pnpm install
pnpm dev          # Vite dev server + Electron, with HMR in the renderer
pnpm typecheck    # both tsconfigs (node + web)
pnpm build        # typecheck, then bundle main/preload/renderer into out/
pnpm app:build    # build + electron-builder --dir  (dist/mac-arm64/Atlas.app)
pnpm app:dist     # build + a .dmg
pnpm test         # vitest
```

Smoke test, for CI or after touching the preload:

```bash
pnpm exec electron . --selftest
```

It boots, waits for the renderer, walks every route, calls `health` and the preflight through the
real preload bridge, and exits non-zero if the bridge is missing, React never mounted, a route
rendered no heading, the database did not open, or a check came back `error`. A broken preload is
invisible otherwise — the window still paints, it just has no `window.atlas`.

Run it against the packaged app too, which is the build nobody exercises until release day:

```bash
pnpm app:build
ATLAS_HOME=$(mktemp -d) ./dist/mac-arm64/Atlas.app/Contents/MacOS/Atlas --selftest
```

Paths differ inside an `.asar`, so "can it find its own SDK" is a different question there.

Every `--smoke` / `--selftest` mode shows its window **inactive**: these runs take dozens of
screenshots over minutes, and a window that focuses itself for each one makes the machine unusable
for whoever is working next to it.

End-to-end through the real screens, against a throwaway repo and a throwaway database:

```bash
pnpm build
REPO=$(node scripts/make-fixture-repo.mjs)
ATLAS_HOME=$(mktemp -d) pnpm exec electron . --smoke="$REPO" --shots=/tmp/atlas-shots
```

It adds the repo as a project, creates a sub-project and two sub-tickets with worktrees, marks both
done — one clean, one with uncommitted work so the gate holds — and prints what each screen renders,
with a PNG per screen in `--shots`. **Always point `ATLAS_HOME` somewhere disposable**: it writes
real rows and creates real worktrees.

It also seeds four pull requests and two skills into the fixture, so the review queue's groups and
the review chooser can be looked at. A scratch repo has no GitHub remote, so a real poll correctly
answers `unavailable` — which is worth seeing, but not at the cost of never seeing the queue. The
seam is `seedPullRequestsForSmoke`, which no command reaches.

`completions.png` and `pills.png` are taken by typing into the composer with
`document.execCommand('insertText')`. The composer is a ProseMirror editor, so there is no `value`
to assign — the text has to arrive as real input for the editor's handlers to see it and for the
menu to open off the caret. What the menu lists is whatever the fixture and the engineer's own
`~/.claude` actually have on disk, which is the point: atlas does not own that list.

`approval.png`, `catch-up.png` and `cleared.png` cover the three things a screenshot is the only
honest proof of, and none of them starts a subprocess:

- the **approval card** is drawn from a `session.approval` bus event, the same path a real
  `canUseTool` takes. A live one needs a subprocess, and the only run with one is the session smoke
  below, which spends money — so the card had no screenshot at all until this.
- the **catch-up session** is seeded with a turn that cites another session, with links built by the
  same `sessionLink` main briefs it with. The run then *clicks* one and checks the hash moved and
  the renderer did not reload (`probe link`): a cited link that reloads the app would drop every
  live session's stream on its way to a screen that was already mounted.
- **`/clear`** is run through `sessions.send`, like a person typing it, and the probe checks all
  three halves: the rows vanish from the screen, they are still in the database behind the fold, and
  `sdkSessionId` is null so the next turn cannot resume what was cleared.

A real session, end to end — **this one spends real tokens** (about $0.40 on Opus, nearly all of it
the first turn's cache write), which is why it is not part of `pnpm test`:

```bash
pnpm build
REPO=$(node scripts/make-fixture-repo.mjs)
ATLAS_HOME=$(mktemp -d) pnpm exec electron . --session-smoke="$REPO"
```

It starts a project session, has the model ask a question, answers the approval that parks on
`canUseTool`, interrupts the next turn mid-flight, resumes, and checks that the conversation
continued rather than restarted. It exits non-zero unless the SDK session id, two turns of usage, a
non-zero cost and the recalled question are all there.

It asks a question rather than running a shell command on purpose: a `Bash` call can be auto-allowed
by a permission rule the machine already has, and then nothing ever reaches `canUseTool` — which is
exactly how the first run of this passed through the approval path without testing it.

Credentials come from the environment the app inherits, per project (`.atlas/config.json` → `env`).
The chat header names which one a session will use — `Amazon Bedrock — AWS profile x`, `API key`,
`This machine's claude sign-in` — and never the value.

## Context documents

Each project keeps its shared context as markdown in `<repo>/.atlas/contexts` — `project.md`,
`subprojects/<slug>.md`, `tickets/<KEY>.md`, `topics/<slug>.md`. **The files are the truth**; the
SQLite tables are an index rebuilt from them on boot, on project add and whenever a file changes, so
editing one in your editor is as valid as a session writing it. If a search looks stale, the Reindex
button on the project screen rebuilds that project from disk.

Sessions read and write them through three tools (`context_write`, `context_read`,
`context_search`). Writes to `ticket` and `subproject` scope land immediately; `project` and `topic`
become a proposal on the project screen, and nothing is written until it is accepted.

Two sibling sessions, end to end — **this one spends real tokens** (about $0.65 on Opus):

```bash
pnpm build
REPO=$(node scripts/make-fixture-repo.mjs)
ATLAS_HOME=$(mktemp -d) pnpm exec electron . --context-smoke="$REPO"
```

Session B is prompted and goes idle **before** A writes anything, so B's system prompt is already
fixed; when B later answers with the number A recorded, the only path it could have arrived by is
the `UserPromptSubmit` hook. The run also checks that a `project`-scope write became a proposal and
left `project.md` byte-identical. It exits non-zero unless all four checks pass.

## Native module gotcha

`better-sqlite3` is native, so its binary must match **Electron's** ABI, not your system Node's.
`postinstall` runs `electron-builder install-app-deps`, but that command keeps a `.forge-meta`
marker and will happily skip a rebuild it thinks it already did — which is what happens when
something later drops a Node-ABI prebuild in place. If the app dies at boot with
`NODE_MODULE_VERSION … requires NODE_MODULE_VERSION …`:

```bash
rm -rf node_modules/.pnpm/better-sqlite3@*/node_modules/better-sqlite3/build
pnpm exec electron-builder install-app-deps
```

The same applies after bumping the `electron` major.

## Layout

| Path | What lives there |
| --- | --- |
| `src/main/` | Main process: window, SQLite + migrations, command handlers, event bus. Node lives here and only here. |
| `src/preload/` | The narrow `window.atlas` bridge (`invoke`, `subscribe`, `platform`). Built as CommonJS (`index.cjs`) because a sandboxed preload cannot be an ES module. |
| `src/shared/` | The IPC contract — the one file both processes agree on. |
| `src/renderer/` | React app. No Node, no remote content, CSP locked to `'self'`. |
| `~/.atlas/atlas.sqlite` | The database. Migrations are append-only; `PRAGMA user_version` is the schema version. |
