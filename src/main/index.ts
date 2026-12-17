import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, shell } from 'electron'
import { bus } from './bus'
import { registerCommands } from './commands'
import { closeDb, DB_PATH, openDb } from './db'

const isDev = !app.isPackaged
let heartbeat: NodeJS.Timeout | undefined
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
    },
  })

  // Avoid the white flash: show only once the first paint is ready.
  window.once('ready-to-show', () => window.show())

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
  registerCommands()
  const window = createWindow()
  if (process.argv.includes('--selftest')) void selftest(window)
  const smokeArg = process.argv.find((arg) => arg.startsWith('--smoke='))
  if (smokeArg) void smoke(window, smokeArg.slice('--smoke='.length))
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
         };
       })()`,
    )
    console.log('selftest', JSON.stringify(result))

    // Every route must render a heading: a screen that throws inside the router shows the error
    // boundary, which still paints, so "the window is up" proves nothing on its own.
    const routesOk = Object.values(result.routes as Record<string, string | null>).every(Boolean)
    app.exit(result.bridge === 'object' && result.root && routesOk && result.health.ok ? 0 : 1)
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

         const removal = await window.atlas.invoke('tickets.markDone', { id: ticket.id });
         await wait(600);
         return {
           branch: ticket.branch, removal, heldResult, projectsScreen, projectScreen, subScreen,
           heldScreen, after: text(),
           hashes: {
             projects: '#/projects',
             project: '#/p/' + project.id,
             'sub-project': '#/p/' + project.id + '/s/' + sub.id,
             today: '#/',
           },
         };
       })()`,
    )
    console.log('smoke', JSON.stringify(result, null, 2))

    // A PNG per screen, so the layout can be looked at rather than inferred from innerText.
    const shots = process.argv.find((arg) => arg.startsWith('--shots='))
    if (shots) {
      const dir = shots.slice('--shots='.length)
      mkdirSync(dir, { recursive: true })
      for (const [name, hash] of Object.entries(result.hashes as Record<string, string>)) {
        await window.webContents.executeJavaScript(`location.hash = ${JSON.stringify(hash)}`)
        await new Promise((done) => setTimeout(done, 500))
        const image = await window.webContents.capturePage()
        writeFileSync(join(dir, `${name}.png`), image.toPNG())
      }
    }
    app.exit(0)
  } catch (error) {
    console.error('smoke failed', error)
    app.exit(1)
  }
}

app.on('window-all-closed', () => {
  // Single-user desktop app: closing the window means quitting, on every platform. Sessions are
  // subprocesses owned by this process, so lingering in the dock would leave them running unseen.
  app.quit()
})

app.on('before-quit', () => {
  if (heartbeat) clearInterval(heartbeat)
  closeDb()
})
