import { openDb } from '../db'

/**
 * App-wide settings: a key-value table, read by main and by the renderer through
 * `settings.get` / `settings.set`.
 *
 * Here rather than inline in the IPC handlers because main reads some of them itself — the default
 * permission mode decides what every new session starts in, whichever path created it (the sidebar,
 * the palette, a review, a rebase), and a default the renderer has to remember to pass is a default
 * that half the paths forget.
 */
export function getSetting(key: string): string | null {
  const row = openDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined
  return row?.value ?? null
}

export function setSetting(key: string, value: string): void {
  openDb()
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(key, value, new Date().toISOString())
}
