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
      `(async () => ({
         bridge: typeof window.atlas,
         root: !!document.querySelector('#root')?.firstElementChild,
         health: await window.atlas.invoke('health'),
       }))()`,
    )
    console.log('selftest', JSON.stringify(result))
    app.exit(result.bridge === 'object' && result.root && result.health.ok ? 0 : 1)
  } catch (error) {
    console.error('selftest failed', error)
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
