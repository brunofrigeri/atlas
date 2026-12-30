import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, shell } from 'electron'
import { execa } from 'execa'
import { stopAllRunners } from './agent/session-runner'
import { bus } from './bus'
import { registerCommands } from './commands'
import { startAutoRebaseWatch, stopAutoRebaseWatch } from './auto-rebase'
import { startNotifications } from './notify'
import { startUpdater } from './updater'
import { reindexAllProjects } from './context-service'
import { stopAllWatchers, watchAllProjects } from './context/watch'
import { closeDb, DB_PATH, openDb } from './db'
import type { PullRequestRecord } from '@shared/types'
import { sessionLink } from '@shared/session-route'
import { seedPullRequestsForSmoke, startPrPolling, stopPrPolling } from './pr-poller'
import { backfillTicketLinks, catchUpSession } from './session-service'
import { startReviewWatch } from './pr-review-service'
import { appendTranscript, sweepLiveSessions, updateSession } from './store/sessions'
import { writeLastSeen } from './today-service'

const isDev = !app.isPackaged
let heartbeat: NodeJS.Timeout | undefined
let quitting = false
let stopReviewWatch: (() => void) | undefined
let stopNotifications: (() => void) | undefined
let stopUpdater: (() => void) | undefined

/**
 * A smoke run must never take the screen. These runs take dozens of screenshots over several
 * minutes, and a window that focuses itself for each one makes the machine unusable for whoever is
 * working next to it — so in these modes the window is shown *inactive*: visible enough to
 * composite frames, never in front of anything.
 */
const headlessish = process.argv.some(
  (arg) =>
    arg.startsWith('--smoke=') ||
    arg.startsWith('--session-smoke=') ||
    arg.startsWith('--context-smoke=') ||
    arg === '--selftest',
)

function reveal(window: BrowserWindow): void {
  if (headlessish) window.showInactive()
  else window.show()
}
const bootAt = Date.now()

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#F7F6F2',
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      // SPEC §2: these three are non-negotiable. The renderer renders model-written markdown;
      // it must never hold Node.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      /*
       * A smoke run's window is shown *inactive* so it never steals the screen, and Chromium
       * throttles an inactive window's timers hard — a 120ms wait there can take a second. That
       * turned every wait in the shot loop into a stall, so these runs opt out of throttling.
       * Normal runs keep it: an idle atlas should not hold the CPU awake.
       */
      backgroundThrottling: !headlessish,
    },
  })

  // Avoid the white flash: show only once the first paint is ready.
  window.once('ready-to-show', () => reveal(window))

  // SPEC §2: no remote content, ever. A session can produce a URL; a renderer that followed it
  // would be running untrusted content in a process wired to the main process.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    const isDevServer = isDev && url.startsWith(process.env.ELECTRON_RENDERER_URL ?? '\0')
    if (!isDevServer) {
      event.preventDefault()
      if (url.startsWith('https://')) void shell.openExternal(url)
    }
  })

  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void window.loadFile(join(__dirname, '../renderer/index.html'))
  }

  // "Away" is measured from here (SPEC §12). Blur as well as close, because the common case is not
  // quitting — it is switching to the terminal for an hour and coming back.
  window.on('blur', () => writeLastSeen())
  window.on('close', () => writeLastSeen())

  bus.register(window)
  return window
}

app.whenReady().then(() => {
  // Open the database before any window can issue a command against it. If this throws — a native
  // module built against the wrong ABI is the usual cause — the app must say so: an unhandled
  // rejection here leaves a process with no window and no message.
  try {
    openDb()
  } catch (error) {
    dialog.showErrorBox(
      'Atlas cannot open its database',
      `${DB_PATH}\n\n${error instanceof Error ? error.message : String(error)}`,
    )
    app.exit(1)
    return
  }
  // Every session the database still calls live died with the last process. Say so once, in the
  // log, and leave them interrupted — nothing auto-resumes (SPEC §5).
  const swept = sweepLiveSessions()
  if (swept > 0) console.log(`[atlas] ${swept} session(s) were interrupted by the last shutdown`)

  /*
   * Sessions that name a ticket but were never attached to one. Linking happens on send, so every
   * session that was already running when atlas learned to read ticket keys would have stayed "No
   * ticket" for ever — the key is in its name and in its first prompt, and nothing looked again.
   *
   * Not awaited: it reads the repository for each adoption, and the window should not wait on it.
   */
  void backfillTicketLinks()
    .then((linked) => {
      if (linked > 0) console.log(`[atlas] ${linked} session(s) were attached to their ticket`)
    })
    .catch((error) => console.error('[atlas] ticket backfill failed', error))

  // The index is derived from files on disk, which may have been edited or checked out while the
  // app was closed, so it is rebuilt here rather than trusted (SPEC §8).
  reindexAllProjects()
  watchAllProjects()
  // Dependents catch up by themselves only where a project asked for it (SPEC §7).
  startAutoRebaseWatch()
  // The PR poller and the watch that finishes unattended reviews (SPEC §9). The poller skips every
  // pass while no window is open, so a backgrounded app costs no rate limit.
  startPrPolling()
  stopReviewWatch = startReviewWatch()
  // Not under a smoke or selftest run: those drive real sessions through real approvals, and a
  // screenshot pass should not leave a trail of desktop notifications behind it.
  if (!headlessish) stopNotifications = startNotifications()
  // Packaged builds only: a dev run has no release feed to compare itself against, and a smoke run
  // must not start swapping its own binary mid-screenshot.
  if (app.isPackaged && !headlessish) stopUpdater = startUpdater()

  registerCommands()
  const window = createWindow()
  if (process.argv.includes('--selftest')) void selftest(window)
  const smokeArg = process.argv.find((arg) => arg.startsWith('--smoke='))
  if (smokeArg) void smoke(window, smokeArg.slice('--smoke='.length))
  const sessionArg = process.argv.find((arg) => arg.startsWith('--session-smoke='))
  if (sessionArg) void sessionSmoke(window, sessionArg.slice('--session-smoke='.length))
  const contextArg = process.argv.find((arg) => arg.startsWith('--context-smoke='))
  if (contextArg) void contextSmoke(window, contextArg.slice('--context-smoke='.length))
  bus.emit({ type: 'app.ready', at: new Date().toISOString() })

  // M0 proof that the event path works end to end. Replaced in M2 by real session events.
  heartbeat = setInterval(
    () => bus.emit({ type: 'heartbeat', at: new Date().toISOString(), uptimeMs: Date.now() - bootAt }),
    5000,
  )

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

/**
 * `electron . --selftest` boots, waits for the renderer, drives one command through the real
 * preload bridge and exits. A broken preload is otherwise invisible from the outside: the window
 * still paints, it just has no `window.atlas`.
 */
async function selftest(window: BrowserWindow): Promise<void> {
  try {
    await new Promise<void>((done) => window.webContents.once('did-finish-load', () => done()))
    const result = await window.webContents.executeJavaScript(
      `(async () => {
         const wait = (ms) => new Promise((r) => setTimeout(r, ms));
         const routes = {};
         for (const route of ['/', '/projects', '/prs', '/skills', '/health']) {
           location.hash = '#' + route;
           await wait(120);
           routes[route] = document.querySelector('h1')?.textContent ?? null;
         }
         location.hash = '#/';
         return {
           bridge: typeof window.atlas,
           root: !!document.querySelector('#root')?.firstElementChild,
           routes,
           health: await window.atlas.invoke('health'),
           // The preflight, so a packaged build proves it can find its own SDK: the paths differ
           // inside an asar, and that is exactly the build nobody runs until release day.
           diagnostics: (await window.atlas.invoke('diagnostics.run')).map(
             (row) => row.id + '=' + row.status,
           ),
         };
       })()`,
    )
    console.log('selftest', JSON.stringify(result))

    // Every route must render a heading: a screen that throws inside the router shows the error
    // boundary, which still paints, so "the window is up" proves nothing on its own.
    const routesOk = Object.values(result.routes as Record<string, string | null>).every(Boolean)
    // A `warn` is fine — no `gh` is a warning by design. An `error` is not.
    const checksOk = (result.diagnostics as string[]).every((row) => !row.endsWith('=error'))
    app.exit(
      result.bridge === 'object' && result.root && routesOk && result.health.ok && checksOk ? 0 : 1,
    )
  } catch (error) {
    console.error('selftest failed', error)
    app.exit(1)
  }
}

/**
 * `electron . --smoke=<repo path>` drives the real screens: add that repo as a project, create a
 * sub-ticket with a worktree, and read back what the Project screen renders. It is the only check
 * that the commands, the query invalidation and the rows actually line up end to end.
 *
 * Point `ATLAS_HOME` at a temp directory before running it — it writes real rows.
 */
async function smoke(window: BrowserWindow, repo: string): Promise<void> {
  try {
    await new Promise<void>((done) => window.webContents.once('did-finish-load', () => done()))
    const result = await window.webContents.executeJavaScript(
      `(async () => {
         const wait = (ms) => new Promise((r) => setTimeout(r, ms));
         const text = () => document.querySelector('.body').innerText;
         const project = await window.atlas.invoke('projects.add', { root: ${JSON.stringify(repo)} });
         location.hash = '#/projects';
         await wait(400);
         const projectsScreen = text();

         location.hash = '#/p/' + project.id;
         await wait(400);
         const sub = await window.atlas.invoke('subProjects.create', { projectId: project.id, title: 'My Agenda', key: 'SCHED-5200' });
         const ticket = await window.atlas.invoke('tickets.create', {
           projectId: project.id, subProjectId: sub.id, key: 'SCHED-5203',
           title: 'Sources merge', baseType: 'branch', createWorktree: true,
         });
         await wait(600);
         const projectScreen = text();

         location.hash = '#/p/' + project.id + '/s/' + sub.id;
         await wait(600);
         const subScreen = text();

         // A second sub-ticket whose post-create leaves an untracked file behind, so marking it
         // done hits the gate and the row has to explain itself.
         const detail = await window.atlas.invoke('projects.get', { id: project.id });
         await window.atlas.invoke('projects.config.set', {
           id: project.id,
           config: { ...detail.config, postCreate: ['echo scratch > scratch.txt'] },
         });
         const held = await window.atlas.invoke('tickets.create', {
           projectId: project.id, subProjectId: sub.id, key: 'SCHED-5207',
           title: 'Recommendations rail', baseType: 'branch', createWorktree: true,
         });
         const heldResult = await window.atlas.invoke('tickets.markDone', { id: held.id });
         await wait(600);
         const heldScreen = text();

         // A dependent sub-ticket (M4), based on the held one rather than on develop — its worktree
         // is the one that stays, so the base badge still has a base at screenshot time. Main moves
         // that base on with a commit before the shots are taken.
         //
         // The scratch-file post-create is cleared first: inherited by this worktree it would make
         // the row permanently dirty, and a dirty row never shows the Catch up button.
         await window.atlas.invoke('projects.config.set', {
           id: project.id,
           config: { ...detail.config, postCreate: [] },
         });
         const dependent = await window.atlas.invoke('tickets.create', {
           projectId: project.id, subProjectId: sub.id, key: 'SCHED-5205',
           title: 'Grid geometry', baseType: 'ticket', baseTicketId: held.id,
           createWorktree: true,
         });
         const afterDependent = await window.atlas.invoke('projects.get', { id: project.id });
         const basePath = (afterDependent.worktrees.find((w) => w.ticketId === held.id) ?? {}).path ?? null;

         // The chat screen, with a session created but nothing sent: creating one costs nothing,
         // and this is the only check that the screen lays out before any token is spent.
         const session = await window.atlas.invoke('sessions.create', {
           projectId: project.id, title: 'reading the repo',
         });
         location.hash = '#/p/' + project.id + '/sessions?session=' + session.id;
         await wait(600);
         const chatScreen = text();

         // Context (M3): one document at each of two scopes, one pending proposal, and the reader.
         // Written through the same commands the UI uses, so this also exercises the index.
         await window.atlas.invoke('context.append', {
           projectId: project.id, scope: 'project', key: 'project',
           title: 'Chronos mobile',
           body: 'Festival time is America/Chicago with a 04:00 day rollover. Never use the device time zone.',
         });
         await window.atlas.invoke('context.append', {
           projectId: project.id, scope: 'subproject', key: sub.slug ?? 'my-agenda',
           title: 'My Agenda',
           body: 'The all-day band is fixed at 48px; timed blocks are duration-proportional below it.',
         });
         await window.atlas.invoke('context.setExtras', {
           subProjectId: sub.id,
           picks: [{ sourceProjectId: project.id, docId: 'contexts/project.md' }],
         });
         const extras = await window.atlas.invoke('context.extras', { subProjectId: sub.id });
         const docs = await window.atlas.invoke('context.list', { projectId: project.id });
         const hits = await window.atlas.invoke('context.search', { projectId: project.id, query: 'rollover' });
         const injected = await window.atlas.invoke('context.forSession', { sessionId: session.id });
         await wait(400);
         const projectWithContext = text();

         const removal = await window.atlas.invoke('tickets.markDone', { id: ticket.id });
         await wait(600);
         return {
           projectId: project.id, sessionId: session.id,
           branch: ticket.branch, removal, heldResult, basePath, dependentBranch: dependent.branch,
           projectsScreen, projectScreen, subScreen,
           heldScreen, chatScreen, projectWithContext, after: text(),
           context: {
             docs: docs.map((d) => d.id + ' [' + d.scope + ']'),
             hits: hits.map((h) => h.id),
             extras: extras.map((e) => e.docId + ' from ' + e.sourceProjectName),
             injected,
           },
           session: { state: session.state, mode: session.permissionMode, kind: session.targetKind },
           hashes: {
             projects: '#/projects',
             project: '#/p/' + project.id,
             'sub-project': '#/p/' + project.id + '/s/' + sub.id,
             chat: '#/p/' + project.id + '/sessions?session=' + session.id,
             doc: '#/p/' + project.id + '/doc/' + encodeURIComponent('contexts/project.md'),
             sessions: '#/sessions',
             prs: '#/prs',
             skills: '#/skills',
             diagnostics: '#/health',
             today: '#/',
           },
         };
       })()`,
    )
    console.log('smoke', JSON.stringify(result, null, 2))

    // Move the dependent's base on by one commit, so the badge reads "1 behind" in the screenshots.
    // Done here rather than through a command: committing fixture data is not something the product
    // should be able to do, and main is where git already lives.
    if (typeof result.basePath === 'string') {
      const at = { cwd: result.basePath as string, reject: false as const }
      writeFileSync(join(result.basePath as string, 'grid.ts'), 'export const band = 48\n')
      await execa('git', ['add', 'grid.ts'], at)
      await execa(
        'git',
        ['-c', 'user.email=smoke@atlas.local', '-c', 'user.name=atlas smoke', 'commit', '-m', 'base moves on'],
        at,
      )
    }

    // Today (M5): a transcript for the session to quote, and a "last seen" far enough back that the
    // changed-while-away window is open.
    //
    // Written from main, through the store, because no command can do it — and must not: a product
    // that can fabricate a transcript can lie about what a model said. Sending a real prompt is the
    // other way to get one, and the UI smoke must never spend money.
    // Set when the smoke seeds the catch-up session, so the shots below can open it.
    let catchUpId = ''
    if (typeof result.sessionId === 'string' && typeof result.projectId === 'string') {
      const sessionId = result.sessionId as string
      const projectId = result.projectId as string
      /*
       * Write *and announce* each row, exactly as `SessionRunner` does. Writing to the database
       * alone looked equivalent and is not: the screen learns about new entries from the event, and
       * a transcript seeded silently stayed invisible behind a cached query — which made the
       * screenshots look like a rendering bug that did not exist.
       */
      const seedEntry = (draft: Parameters<typeof appendTranscript>[1]) => {
        const entry = appendTranscript(sessionId, draft)
        bus.emit({ type: 'session.entry', sessionId, entry })
      }
      seedEntry( { kind: 'user', text: 'What does the feed client actually page?' })
      // A whole turn, not one line: the transcript's shape is the thing being looked at, and the
      // shapes only differ from each other when a thought, a tool row and an answer are all there.
      seedEntry({
        kind: 'thinking',
        text: 'The manifest is the cheap half. Check whether the adapter joins venues per page or once.',
      })
      seedEntry({
        kind: 'tool',
        toolUseId: 'smoke-read-1',
        name: 'Read',
        summary: 'src/features/slices/events/feed-client.ts',
        input: { file_path: 'src/features/slices/events/feed-client.ts' },
        state: 'ok',
        result: 'export async function fetchFeed(...)',
      })
      seedEntry({
        kind: 'assistant',
        text:
          'It pages the manifest first — id and `updated_at` for every visible record — then fetches ' +
          'only the bodies whose `updated_at` moved. I stopped before the adapter.',
      })
      seedEntry({ kind: 'user', text: 'Keep going, and check the venue join.' })
      updateSession(sessionId, { state: 'interrupted' })

      /*
       * The catch-up session, with one turn in it. The links are the point: they are built by the
       * same `sessionLink` main uses to brief the session, so a shot that renders them proves the
       * briefing's links and the router agree — and the click below proves they navigate rather
       * than reloading the renderer.
       */
      const catchUp = catchUpSession(projectId)
      catchUpId = catchUp.id
      const seedCatchUp = (draft: Parameters<typeof appendTranscript>[1]) => {
        const entry = appendTranscript(catchUp.id, draft)
        bus.emit({ type: 'session.entry', sessionId: catchUp.id, entry })
      }
      seedCatchUp({ kind: 'user', text: 'What moved while I was away?' })
      seedCatchUp({
        kind: 'assistant',
        text:
          'Two things.\n\n' +
          `1. [reading the repo](${sessionLink({ id: sessionId, projectId, ticketId: null })}) ` +
          'stopped mid-answer — it was checking whether the adapter joins venues per page.\n' +
          '2. Nothing else has run today.',
      })
      writeLastSeen(new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString())
    }

    // Pull requests, as if a poll had returned them (M4.5). A scratch repository has no GitHub
    // remote, so a real poll correctly answers `unavailable` — which is itself worth seeing, but
    // not at the cost of never seeing the queue's five groups laid out.
    if (typeof result.projectId === 'string') {
      // Two skills in the fixture repo, so the chooser has something real to read. atlas never
      // writes these in normal use — they belong to the repo, which is the whole point of reading
      // them from disk (SPEC §11).
      for (const [name, description] of [
        ['code-review', 'Review the diff for correctness bugs'],
        ['security-review', 'Security review of the pending changes'],
      ]) {
        const dir = join(repo, '.claude', 'skills', name as string)
        mkdirSync(dir, { recursive: true })
        writeFileSync(
          join(dir, 'SKILL.md'),
          `---\nname: ${name}\ndescription: ${description}\n---\n\nBody.\n`,
        )
      }

      const fetchedAt = new Date().toISOString()
      const pr = (over: Partial<PullRequestRecord> & { number: number }): PullRequestRecord => ({
        projectId: result.projectId as string,
        url: `https://github.com/acme/app/pull/${over.number}`,
        title: 'A pull request',
        state: 'OPEN',
        isDraft: false,
        author: 'someone-else',
        baseRefName: 'develop',
        headRefName: 'feature/SCHED-0000-something',
        reviewDecision: '',
        reviewRequestedFromMe: false,
        mine: false,
        reviewedByMe: false,
        createdAt: fetchedAt,
        updatedAt: fetchedAt,
        mergedAt: null,
        fetchedAt,
        ...over,
      })
      seedPullRequestsForSmoke(result.projectId as string, [
        pr({
          number: 412,
          title: 'Agenda grid geometry',
          headRefName: 'feature/SCHED-5205-grid-geometry',
          reviewRequestedFromMe: true,
          author: 'arildo',
        }),
        pr({
          number: 410,
          title: 'Recommendations rail',
          headRefName: 'feature/SCHED-5207-recommendations-rail',
          mine: true,
          author: 'me',
          reviewDecision: 'CHANGES_REQUESTED',
        }),
        pr({
          number: 409,
          title: 'Sources merge',
          headRefName: 'feature/SCHED-5203-sources-merge',
          mine: true,
          author: 'me',
          reviewDecision: 'APPROVED',
        }),
        pr({
          number: 414,
          title: 'Feed adapter',
          headRefName: 'feature/SCHED-5209-feed-adapter',
          baseRefName: 'feature/SCHED-5205-grid-geometry',
          mine: true,
          author: 'me',
          isDraft: true,
        }),
      ])
    }

    // A PNG per screen, so the layout can be looked at rather than inferred from innerText.
    const shots = process.argv.find((arg) => arg.startsWith('--shots='))
    if (shots) {
      const dir = shots.slice('--shots='.length)
      mkdirSync(dir, { recursive: true })
      // `capturePage` returns the last composited frame, and a window nobody has shown composites
      // once and then stops — which is how every screenshot of a run came out as the first screen
      // while the DOM underneath was right. Shown *inactive* (see `reveal`): visible enough to
      // composite, never in front of whatever the engineer is doing.
      reveal(window)
      const hashes = result.hashes as Record<string, string>
      const chatHash = hashes.chat ?? '#/'
      let previous: Buffer | null = null
      for (const [name, hash] of Object.entries(hashes)) {
        // Navigate through the router, not by assigning `location.hash`. A hash assignment that
        // only differs in its query string does not always fire `hashchange`, and the screenshot
        // then shows the previous screen — which is worse than no screenshot, because it looks
        // like a layout bug in whatever screen was still painted.
        const at = await window.webContents.executeJavaScript(
          `(async () => {
             window.__atlasNavigate(${JSON.stringify(hash.replace(/^#/, ''))});
             /*
              * Wait for the screen to have *something*, not for a fixed delay. An inactive window
              * has its timers throttled, so 700ms of wall clock can be a fraction of that in
              * renderer work: the chat shot came out empty while the data was still in flight, and
              * an empty conversation in a screenshot looks exactly like a broken one.
              */
             for (let i = 0; i < 20; i++) {
               await new Promise((r) => setTimeout(r, 100));
               const body = document.querySelector('.body')?.innerText ?? '';
               // Deliberately not counting the empty-state placeholder: it is what a transcript
               // shows while its rows are still in flight, so treating it as settled stops the
               // wait at exactly the wrong moment. A truly empty session waits out the loop.
               const settled = document.querySelector('.transcript')
                 ? document.querySelectorAll('.transcript .msg').length > 0
                 : body.trim().length > 0;
               if (settled && i >= 3) break;
             }
             // Deliberately no requestAnimationFrame here: a window that is not frontmost has its
             // animation frames throttled to a stop, and waiting for one hangs the run forever.
             return {
               hash: location.hash,
               text: document.querySelector('.body')?.innerText?.slice(0, 220),
               inspector: document.querySelector('.ctx-inspector summary')?.innerText ?? null,
               // The transcript is the thing most often wrong in a screenshot, and a shot of an
               // empty conversation looks identical whether the rows never arrived or never rendered.
               rows: document.querySelectorAll('.transcript .msg, .transcript .tool, .transcript .thought').length,
             };
           })()`,
        )
        console.log(`shot ${name}`, JSON.stringify(at))

        previous = await shoot(window, join(dir, `${name}.png`), previous)
      }

      // The review chooser (M4.5). It is a modal, so it has no hash of its own: the shot is taken
      // by pressing the first `Review…` on the PR screen, which is also the only way a person
      // reaches it.
      const chooser = await window.webContents.executeJavaScript(
        `(async () => {
           window.__atlasNavigate('/prs');
           await new Promise((r) => setTimeout(r, 700));
           const button = [...document.querySelectorAll('.r-pr button')]
             .find((b) => b.textContent.startsWith('Review'));
           if (!button) return { opened: false };
           button.click();
           await new Promise((r) => setTimeout(r, 900));
           return { opened: true, text: document.querySelector('.modal')?.innerText?.slice(0, 400) ?? null };
         })()`,
      )
      console.log('shot review-chooser', JSON.stringify(chooser))
      previous = await shoot(window, join(dir, 'review-chooser.png'), previous)

      // Close it before the next overlay. `Modal` listens for Escape on the window, which is also
      // how a person closes it — and leaving it open put the chooser in the keyboard map's shot.
      await window.webContents.executeJavaScript(
        `(async () => {
           window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
           await new Promise((r) => setTimeout(r, 400));
         })()`,
      )

      /*
       * The palette and the keyboard map (M5), opened the way a person opens them — the keystroke —
       * so the shot also proves the global handler is wired.
       *
       * Each is closed with its own toggle before the next is opened. Removing the `.veil` from the
       * DOM looked equivalent and is not: these are React portals, so the node comes straight back
       * on the next render, and the keyboard shot came out showing the palette.
       */
      const press = async (key: string, settle = 600) => {
        await window.webContents.executeJavaScript(
          `(async () => {
             window.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, metaKey: true, bubbles: true }));
             await new Promise((r) => setTimeout(r, ${settle}));
             return document.querySelector('.palette, .modal')?.innerText?.slice(0, 300) ?? null;
           })()`,
        )
      }

      for (const [name, key] of [
        ['palette', 'k'],
        ['keyboard', '/'],
      ] as [string, string][]) {
        await press(key)
        const text = await window.webContents.executeJavaScript(
          `document.querySelector('.palette, .modal')?.innerText?.slice(0, 300) ?? null`,
        )
        console.log(`shot ${name}`, JSON.stringify({ text }))
        previous = await shoot(window, join(dir, `${name}.png`), previous)
        // Same key again: both are toggles, so this leaves nothing open for the next one.
        await press(key, 250)
      }

      /*
       * Close whatever is still open before the last shot. The toggles above are not enough on
       * their own: the completions shot came out showing the palette, because the menu opened in
       * the DOM underneath an overlay that was still painted over it.
       */
      await window.webContents.executeJavaScript(
        `(async () => {
           for (let i = 0; i < 3 && document.querySelector('.palette, .modal'); i++) {
             window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
             await new Promise((r) => setTimeout(r, 250));
           }
           return document.querySelector('.palette, .modal') === null;
         })()`,
      )

      /*
       * The composer's `/` menu, and then a file pill.
       *
       * `execCommand('insertText')` rather than assigning a value: the composer is a ProseMirror
       * editor, so there is no value to assign — the text has to arrive as real input for the
       * editor's own handlers to see it and for the menu to open off the caret.
       */
      const type = async (text: string, settle = 900) =>
        await window.webContents.executeJavaScript(
          `(async () => {
             const area = document.querySelector('.composer .prompt-input');
             if (!area) return { typed: false };
             area.focus();
             document.execCommand('insertText', false, ${JSON.stringify(text)});
             await new Promise((r) => setTimeout(r, ${settle}));
             return {
               typed: true,
               prompt: area.innerText,
               options: [...document.querySelectorAll('.completion')].map((n) => n.innerText).slice(0, 6),
             };
           })()`,
        )

      await window.webContents.executeJavaScript(
        `(async () => {
           window.__atlasNavigate(${JSON.stringify(chatHash.replace(/^#/, ''))});
           await new Promise((r) => setTimeout(r, 700));
         })()`,
      )
      // Is the transcript missing because main has no rows, or because the screen did not draw
      // them? Ask main directly from the renderer: the answer decides which half to look at.
      const transcriptProbe = await window.webContents.executeJavaScript(
        `(async () => {
           const id = new URLSearchParams(location.hash.split('?')[1] ?? '').get('session');
           if (!id) return { id: null };
           const detail = await window.atlas.invoke('sessions.get', { id });
           return { id, entries: detail.transcript.length, rows: document.querySelectorAll('.transcript .msg').length };
         })()`,
      )
      console.log('probe transcript', JSON.stringify(transcriptProbe))

      const completions = await type('/')
      console.log('shot completions', JSON.stringify(completions))
      previous = await shoot(window, join(dir, 'completions.png'), previous)

      // Accept the highlighted command, then reference a file: the shot is of the pills, which are
      // the whole reason for the editor.
      const pills = await window.webContents.executeJavaScript(
        `(async () => {
           const area = document.querySelector('.composer .prompt-input');
           if (!area) return { ok: false };
           area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
           await new Promise((r) => setTimeout(r, 400));
           document.execCommand('insertText', false, 'look at @READ');
           await new Promise((r) => setTimeout(r, 900));
           const first = document.querySelector('.completion');
           if (first) {
             area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
             await new Promise((r) => setTimeout(r, 400));
           }
           return {
             ok: true,
             prompt: area.innerText,
             pills: [...document.querySelectorAll('.pill')].map((n) => n.innerText),
           };
         })()`,
      )
      console.log('shot pills', JSON.stringify(pills))
      previous = await shoot(window, join(dir, 'pills.png'), previous)

      // The same screen in dark. The conversation is the one place where the dark theme is the
      // *expected* one — it is a terminal — so a light-only screenshot proves half of it.
      const dark = await window.webContents.executeJavaScript(
        `(async () => {
           const toggle = [...document.querySelectorAll('button')].find((b) => /dark|light/i.test(b.textContent ?? ''));
           toggle?.click();
           await new Promise((r) => setTimeout(r, 500));
           const area = document.querySelector('.composer .prompt-input');
           area?.focus();
           document.execCommand('insertText', false, '/');
           await new Promise((r) => setTimeout(r, 800));
           return { theme: document.documentElement.dataset.theme ?? null, rows: document.querySelectorAll('.completion').length };
         })()`,
      )
      console.log('shot dark', JSON.stringify(dark))
      previous = await shoot(window, join(dir, 'dark.png'), previous)

      /*
       * The approval card, which no other shot reaches: a real one needs a live `canUseTool`, and
       * the only run with a subprocess is `--session-smoke`, which spends money. The card is drawn
       * from a bus event, so emitting one here is the same path the real thing takes — it simply
       * has no runner behind it, and nothing in this run answers it.
       *
       * Two questions, deliberately: one of-these and one as-many-as-apply, so the shot shows both
       * markers and the free-text row under each.
       */
      const askedSession = chatHash.split('session=')[1] ?? ''
      bus.emit({
        type: 'session.approval',
        sessionId: askedSession,
        approval: {
          id: 'smoke-ask-1',
          sessionId: askedSession,
          toolUseId: 'smoke-ask-use-1',
          toolName: 'AskUserQuestion',
          summary: 'Where should the venue join happen?',
          input: {},
          askedAt: new Date().toISOString(),
          questions: [
            {
              header: 'Join',
              question: 'Where should the venue join happen?',
              options: [
                { label: 'In the adapter', description: 'One pass over the page, venues looked up from the cached map' },
                { label: 'In the store', description: 'Join once per corpus change, so a re-render never re-joins' },
              ],
              multiSelect: false,
            },
            {
              header: 'Checks',
              question: 'Which checks should run before the PR?',
              options: [
                { label: 'Unit tests', description: 'jest-expo, both presets' },
                { label: 'Standards', description: 'The commit gate' },
                { label: 'Simulator', description: 'iOS and Android, by hand' },
              ],
              multiSelect: true,
            },
          ],
        },
      })
      const asked = await window.webContents.executeJavaScript(
        `(async () => {
           const toggle = [...document.querySelectorAll('button')].find((b) => /dark|light/i.test(b.textContent ?? ''));
           toggle?.click();
           await new Promise((r) => setTimeout(r, 400));
           /*
            * Empty the composer and close its menu first. The previous shots leave a slash token in
            * the editor, and the completion list is drawn above the composer — straight over the
            * card this shot is of, which is exactly how the first approval.png came out.
            */
           const area = document.querySelector('.composer .prompt-input');
           if (area) {
             area.focus();
             document.execCommand('selectAll');
             document.execCommand('delete');
             area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
           }
           await new Promise((r) => setTimeout(r, 400));
           // The card is the newest thing in the conversation, so it is below the fold.
           document.querySelector('.approval')?.scrollIntoView({ block: 'center' });
           await new Promise((r) => setTimeout(r, 400));
           return {
             menu: document.querySelectorAll('.completion').length,
             cards: document.querySelectorAll('.approval').length,
             others: document.querySelectorAll('.approval .opt.other').length,
             markers: { pip: document.querySelectorAll('.approval .pip').length, box: document.querySelectorAll('.approval .box').length },
           };
         })()`,
      )
      console.log('shot approval', JSON.stringify(asked))
      previous = await shoot(window, join(dir, 'approval.png'), previous)

      // The keys, on the real card: ↓ moves the cursor through the options, → moves to the next
      // question. Both are window listeners, so this is exactly the path a keystroke takes.
      const keyed = await window.webContents.executeJavaScript(
        `(async () => {
           const press = async (key) => {
             window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
             await new Promise((r) => setTimeout(r, 200));
           };
           await press('ArrowDown');
           const afterDown = document.querySelector('.approval .opt.at')?.innerText?.split('\\n')[0] ?? null;
           await press('ArrowRight');
           return {
             afterDown,
             question: document.querySelector('.approval .q')?.innerText ?? null,
             step: document.querySelector('.approval .step.on')?.innerText ?? null,
             counter: document.querySelector('.approval .steps .hint')?.innerText ?? null,
           };
         })()`,
      )
      console.log('probe approval keys', JSON.stringify(keyed))
      previous = await shoot(window, join(dir, 'approval-next.png'), previous)

      /*
       * The catch-up session: its links, and that clicking one *navigates* rather than reloading
       * the renderer — which would drop every live session's stream on the way to a screen that was
       * already mounted. The click is the test; the shot is so the links can be looked at.
       */
      const caught = await window.webContents.executeJavaScript(
        `(async () => {
           window.__atlasNavigate(${JSON.stringify(`/p/${result.projectId}/sessions?session=${catchUpId}`)});
           await new Promise((r) => setTimeout(r, 900));
           return {
             links: [...document.querySelectorAll('.md .inlink')].map((a) => ({ text: a.innerText, href: a.getAttribute('href') })),
             title: document.querySelector('.session-row .nm')?.innerText ?? null,
           };
         })()`,
      )
      console.log('shot catch-up', JSON.stringify(caught))
      previous = await shoot(window, join(dir, 'catch-up.png'), previous)

      const followed = await window.webContents.executeJavaScript(
        `(async () => {
           const before = location.hash;
           const reloads = performance.getEntriesByType('navigation').length;
           document.querySelector('.md .inlink')?.click();
           await new Promise((r) => setTimeout(r, 900));
           return {
             before,
             after: location.hash,
             rows: document.querySelectorAll('.transcript .msg').length,
             reloads: performance.getEntriesByType('navigation').length === reloads,
           };
         })()`,
      )
      console.log('probe link', JSON.stringify(followed))

      /*
       * `/clear`, run the way a person runs it. The shot is of the fold: the conversation above the
       * line is gone from the screen and from the model, and one control brings the record back.
       */
      const cleared = await window.webContents.executeJavaScript(
        `(async () => {
           const id = new URLSearchParams(location.hash.split('?')[1] ?? '').get('session');
           const before = document.querySelectorAll('.transcript .msg, .transcript .tool, .transcript .thought').length;
           await window.atlas.invoke('sessions.send', { id, text: '/clear' });
           await new Promise((r) => setTimeout(r, 1200));
           const detail = await window.atlas.invoke('sessions.get', { id });
           return {
             before,
             after: document.querySelectorAll('.transcript .msg, .transcript .tool, .transcript .thought').length,
             fold: document.querySelector('.transcript .reveal')?.innerText ?? null,
             rowsKept: detail.transcript.length,
             sdkSessionId: detail.session.sdkSessionId,
           };
         })()`,
      )
      console.log('shot cleared', JSON.stringify(cleared))
      previous = await shoot(window, join(dir, 'cleared.png'), previous)
    }
    app.exit(0)
  } catch (error) {
    console.error('smoke failed', error)
    app.exit(1)
  }
}

/**
 * `electron . --session-smoke=<repo path>` is the M2 definition of done: a real session, in a real
 * repo, through the real bridge. It spends real tokens — a few cents — so it is never part of
 * `pnpm test`.
 *
 * It proves the four things that cannot be proven without a subprocess: the turn completes, a tool
 * call parks on `canUseTool` until it is answered, usage lands with a cost the SDK reported, and a
 * session interrupted mid-turn resumes into the same conversation.
 */
async function sessionSmoke(window: BrowserWindow, repo: string): Promise<void> {
  try {
    await new Promise<void>((done) => window.webContents.once('did-finish-load', () => done()))
    const result = await window.webContents.executeJavaScript(
      `(async () => {
         const api = window.atlas;
         const wait = (ms) => new Promise((r) => setTimeout(r, ms));
         let lastSeen = null;
         const until = async (predicate, ms = 180000) => {
           const deadline = Date.now() + ms;
           while (Date.now() < deadline) {
             const value = await predicate();
             if (value) return value;
             await wait(400);
           }
           // A bare timeout says nothing about why. Whatever the session did manage to say is the
           // only evidence there is, so it travels with the error.
           throw new Error('timed out waiting for the session: ' + JSON.stringify(lastSeen));
         };

         const project = await api.invoke('projects.add', { root: ${JSON.stringify(repo)} });
         const roles = await api.invoke('sessions.roles', { projectId: project.id });

         // A project session with permissions on, so the tool call reaches canUseTool rather than
         // being refused by plan mode before it gets there.
         const created = await api.invoke('sessions.create', {
           projectId: project.id, title: 'smoke', permissionMode: 'default',
         });

         await api.invoke('sessions.send', {
           id: created.id,
           // AskUserQuestion rather than a shell command: a Bash call can be auto-allowed by a
           // permission rule the machine already has, and then nothing ever reaches canUseTool.
           // A question for the user always does, and it has no side effects.
           text: 'Use the AskUserQuestion tool to ask me whether to review this repo for bugs or for style. Ask first, before anything else.',
         });

         // The approval parks until someone answers it. Answering it is the round trip under test.
         const approval = await until(async () => {
           const detail = await api.invoke('sessions.get', { id: created.id });
           lastSeen = {
             state: detail.session.state,
             auth: detail.authLabel,
             transcript: detail.transcript.map((e) => e.kind + ': ' + String(e.text ?? e.summary ?? '').slice(0, 120)),
           };
           return (await api.invoke('sessions.pending'))[0];
         });
         // Answered the way the UI answers it: the choice is filled into the tool's own input, so
         // the model receives a decision rather than an empty question.
         const picked = (approval.questions ?? []).reduce(
           (answers, q) => ({ ...answers, [q.question]: q.options[0].label }),
           {},
         );
         await api.invoke('sessions.answer', {
           approvalId: approval.id, decision: 'allow', answers: picked,
         });

         const finished = await until(async () => {
           const detail = await api.invoke('sessions.get', { id: created.id });
           return detail.session.state === 'idle' ? detail : null;
         });

         // Interrupt mid-turn, then resume: the transcript must continue, not restart.
         await api.invoke('sessions.send', { id: created.id, text: 'Count slowly from 1 to 40, one line each.' });
         await wait(2500);
         await api.invoke('sessions.interrupt', { id: created.id });
         const afterInterrupt = await api.invoke('sessions.get', { id: created.id });

         // The resume test: it can only answer this from the conversation it was interrupted in.
         await api.invoke('sessions.send', { id: created.id, text: 'Stop counting. Which two options did you offer me in your question earlier? Name them.' });
         const resumed = await until(async () => {
           const detail = await api.invoke('sessions.get', { id: created.id });
           return detail.session.state === 'idle' ? detail : null;
         });

         const say = (entry) => entry.kind + (entry.kind === 'tool' ? ' ' + entry.name + ' ' + entry.summary + ' [' + entry.state + ']' : entry.text ? ' ' + String(entry.text).slice(0, 80).replace(/\\n/g, ' ') : '');
         return {
           roles: roles.map((r) => r.source + ':' + r.name),
           authLabel: finished.authLabel,
           sdkSessionId: finished.session.sdkSessionId,
           approval: { tool: approval.toolName, summary: approval.summary },
           usage: resumed.session.usage,
           stateAfterInterrupt: afterInterrupt.session.state,
           transcript: resumed.transcript.map(say),
           picked,
           recalledTheQuestion: resumed.transcript.some(
             (e) => e.kind === 'assistant' && /bug/i.test(e.text) && /style/i.test(e.text),
           ),
         };
       })()`,
    )
    console.log('session-smoke', JSON.stringify(result, null, 2))

    const usage = result.usage as { totalCostUsd: number; numTurns: number }
    const ok =
      Boolean(result.sdkSessionId) &&
      usage.numTurns >= 2 &&
      usage.totalCostUsd > 0 &&
      result.recalledTheQuestion === true
    app.exit(ok ? 0 : 1)
  } catch (error) {
    console.error('session smoke failed', error)
    app.exit(1)
  }
}

/**
 * `electron . --context-smoke=<repo path>` is the M3 definition of done, against a real model.
 *
 * The tests prove the files, the index, the selection and the delivery; none of them can prove that
 * a model, handed these tool descriptions, uses them. This run answers the three questions only a
 * subprocess can: the in-process MCP server is reachable, a `project`-scope write really becomes a
 * proposal instead of a file, and the `UserPromptSubmit` hook reaches a session that is **already
 * running** — the only path by which a sibling's decision can arrive mid-session.
 *
 * Two sessions on two sub-tickets of one sub-project, which is the arrangement the whole scope
 * system exists for. It spends real tokens, so it is never part of `pnpm test`.
 */
async function contextSmoke(window: BrowserWindow, repo: string): Promise<void> {
  try {
    await new Promise<void>((done) => window.webContents.once('did-finish-load', () => done()))
    const result = await window.webContents.executeJavaScript(
      `(async () => {
         const api = window.atlas;
         const wait = (ms) => new Promise((r) => setTimeout(r, ms));
         let lastSeen = null;

         // Allow whatever parks on canUseTool. The approval round trip is M2's test; here an
         // unanswered tool call would just hang the run, and the MCP tools go through it too.
         const allowPending = async () => {
           for (const approval of await api.invoke('sessions.pending')) {
             const answers = (approval.questions ?? []).reduce(
               (acc, q) => ({ ...acc, [q.question]: q.options[0].label }), {},
             );
             await api.invoke('sessions.answer', { approvalId: approval.id, decision: 'allow', answers });
           }
         };

         const settle = async (id, ms = 240000) => {
           const deadline = Date.now() + ms;
           while (Date.now() < deadline) {
             await allowPending();
             const detail = await api.invoke('sessions.get', { id });
             lastSeen = {
               state: detail.session.state,
               auth: detail.authLabel,
               transcript: detail.transcript.map((e) => e.kind + ' ' + (e.name ?? '') + ': ' + String(e.text ?? e.summary ?? '').slice(0, 140)),
             };
             if (detail.session.state === 'idle') return detail;
             await wait(500);
           }
           throw new Error('timed out waiting for the session: ' + JSON.stringify(lastSeen));
         };

         const project = await api.invoke('projects.add', { root: ${JSON.stringify(repo)} });
         const sub = await api.invoke('subProjects.create', {
           projectId: project.id, title: 'Agenda', key: 'SCHED-8000',
         });
         const mk = (key, title) => api.invoke('tickets.create', {
           projectId: project.id, subProjectId: sub.id, key, title,
           baseType: 'branch', createWorktree: true,
         });
         const ticketA = await mk('SCHED-8001', 'Agenda grid');
         const ticketB = await mk('SCHED-8002', 'Agenda rows');

         const open = (ticketId, title) => api.invoke('sessions.create', {
           projectId: project.id, ticketId, title, permissionMode: 'default',
         });
         const sessionA = await open(ticketA.id, 'A');
         const sessionB = await open(ticketB.id, 'B');

         // B starts FIRST and goes idle, so its system prompt is already fixed. Anything A writes
         // from here can only reach B through the hook — which is the point of the whole exercise.
         await api.invoke('sessions.send', { id: sessionB.id, text: 'Reply with the single word READY and nothing else.' });
         const bReady = await settle(sessionB.id);

         // A writes at sub-project scope: "a sibling sub-ticket must know".
         await api.invoke('sessions.send', {
           id: sessionA.id,
           text: 'Record this for the other sub-tickets using your context tools, at the scope whose test is "a sibling sub-ticket must know": the all-day band in the agenda grid is fixed at 48px, and timed blocks are duration-proportional below it. Write it and then stop.',
         });
         const aWrote = await settle(sessionA.id);
         const subDoc = await api.invoke('context.get', {
           projectId: project.id, docId: 'contexts/subprojects/sched-8000.md',
         });

         // And at project scope, which must NOT write a file.
         const projectDocBefore = await api.invoke('context.get', { projectId: project.id, docId: 'contexts/project.md' });
         await api.invoke('sessions.send', {
           id: sessionA.id,
           text: 'Now record one more thing, at the scope whose test is "true for the repo regardless of what we build": this repo pins pnpm as its package manager. Write it and then stop.',
         });
         const aProposed = await settle(sessionA.id);
         const proposals = await api.invoke('context.proposals', { projectId: project.id });
         const projectDocAfter = await api.invoke('context.get', { projectId: project.id, docId: 'contexts/project.md' });

         // B's next turn. No tools: the only way it can answer is the additionalContext the hook
         // added to this very prompt.
         await api.invoke('sessions.send', {
           id: sessionB.id,
           text: 'Without using any tool, answer from what you have been told: what is the all-day band fixed at, in pixels? Answer with just the number and the unit.',
         });
         const bAnswered = await settle(sessionB.id);

         const text = (detail) => detail.transcript.filter((e) => e.kind === 'assistant').map((e) => e.text).join('\\n');
         const say = (entry) => entry.kind + (entry.kind === 'tool' ? ' ' + entry.name + ' [' + entry.state + ']' : entry.text ? ' ' + String(entry.text).slice(0, 100).replace(/\\n/g, ' ') : '');

         return {
           authLabel: aWrote.authLabel,
           toolCalls: [...aWrote.transcript, ...aProposed.transcript].filter((e) => e.kind === 'tool').map((e) => e.name),
           subDoc: subDoc ? subDoc.body : null,
           proposals: proposals.map((p) => p.scope + ': ' + p.title + ' — ' + p.body.slice(0, 100)),
           projectDocUnchanged: (projectDocBefore ? projectDocBefore.body : null) === (projectDocAfter ? projectDocAfter.body : null),
           bReady: text(bReady).slice(0, 60),
           bAnswer: text(bAnswered).slice(-200),
           transcriptA: aWrote.transcript.map(say),
           transcriptB: bAnswered.transcript.map(say),
           cost: aProposed.session.usage.totalCostUsd + bAnswered.session.usage.totalCostUsd,
         };
       })()`,
    )
    console.log('context-smoke', JSON.stringify(result, null, 2))

    const calledTheTool = (result.toolCalls as string[]).some((name) => /context_write/.test(name))
    const wroteTheDoc = /48\s*px/i.test(String(result.subDoc ?? ''))
    const proposedNotWrote =
      (result.proposals as string[]).length > 0 && result.projectDocUnchanged === true
    // The one check that can only pass through the hook: B was idle before A wrote a word.
    const siblingHeard = /48/.test(String(result.bAnswer ?? ''))

    console.log('context-smoke checks', {
      calledTheTool,
      wroteTheDoc,
      proposedNotWrote,
      siblingHeard,
    })
    app.exit(calledTheTool && wroteTheDoc && proposedNotWrote && siblingHeard ? 0 : 1)
  } catch (error) {
    console.error('context smoke failed', error)
    app.exit(1)
  }
}

/** Two captures of the same screen are byte-identical; two different screens never are. */
/**
 * Captures until the frame actually changes, then writes it.
 *
 * A window that is not frontmost hands back its *last composited* frame, which is the screen before
 * this one — so every shot came out one navigation behind. Waiting for the frame to differ is the
 * only version of this that does not depend on timing.
 */
async function shoot(
  window: BrowserWindow,
  path: string,
  previous: Buffer | null,
): Promise<Buffer> {
  let image = await window.webContents.capturePage()
  for (let tries = 0; tries < 8 && sameFrame(image.toPNG(), previous); tries++) {
    await new Promise((done) => setTimeout(done, 200))
    image = await window.webContents.capturePage()
  }
  const png = image.toPNG()
  writeFileSync(path, png)
  return png
}

function sameFrame(next: Buffer, previous: Buffer | null): boolean {
  return previous !== null && next.length === previous.length && next.equals(previous)
}

app.on('window-all-closed', () => {
  // Single-user desktop app: closing the window means quitting, on every platform. Sessions are
  // subprocesses owned by this process, so lingering in the dock would leave them running unseen.
  app.quit()
})

app.on('before-quit', (event) => {
  if (heartbeat) clearInterval(heartbeat)
  stopAllWatchers()
  stopAutoRebaseWatch()
  stopPrPolling()
  stopReviewWatch?.()
  stopNotifications?.()
  stopUpdater?.()
  if (quitting) return

  // Each live session is a `claude` subprocess. Quitting without closing them leaves orphans
  // holding a worktree, so the quit waits — briefly — for them to go.
  quitting = true
  event.preventDefault()
  void stopAllRunners()
    .catch(() => undefined)
    .finally(() => {
      closeDb()
      app.quit()
    })
})
