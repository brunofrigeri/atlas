import { app, ipcMain } from 'electron'
import { COMMAND_PREFIX, type CommandName, type Commands } from '@shared/ipc'
import { DB_PATH, getSchemaVersion, openDb } from './db'

const startedAt = new Date().toISOString()

/**
 * One handler per declared command. Typed against the shared `Commands` map, so a handler whose
 * argument or result drifts from the contract fails to compile rather than at runtime.
 */
type Handlers = { [N in CommandName]: (arg: Commands[N][0]) => Commands[N][1] | Promise<Commands[N][1]> }

const handlers: Handlers = {
  health: () => ({
    ok: true,
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
    dbPath: DB_PATH,
    schemaVersion: getSchemaVersion(),
    startedAt,
  }),

  'settings.get': ({ key }) => {
    const row = openDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined
    return row?.value ?? null
  },

  'settings.set': ({ key, value }) => {
    openDb()
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, new Date().toISOString())
  },
}

export function registerCommands(): void {
  for (const name of Object.keys(handlers) as CommandName[]) {
    ipcMain.handle(COMMAND_PREFIX + name, async (_event, arg) => {
      try {
        return await (handlers[name] as (a: unknown) => unknown)(arg)
      } catch (error) {
        // Rethrow with the command name attached: an IPC rejection otherwise reaches the renderer
        // as a bare message with no indication of which call failed.
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`[${name}] ${message}`)
      }
    })
  }
}
