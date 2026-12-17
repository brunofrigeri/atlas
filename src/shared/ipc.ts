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

/**
 * Commands: name → [argument, result]. `void` argument means no payload.
 * M0 ships only `health` and `settings.*`; later milestones extend this map.
 */
export interface Commands {
  'health': [void, HealthReport]
  'settings.get': [{ key: string }, string | null]
  'settings.set': [{ key: string; value: string }, void]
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

export type AtlasEventType = AtlasEvent['type']

/** Shape exposed on `window.atlas` by the preload bridge. */
export interface AtlasBridge {
  invoke<N extends CommandName>(name: N, arg: CommandArg<N>): Promise<CommandResult<N>>
  /** Returns an unsubscribe function. */
  subscribe(listener: (event: AtlasEvent) => void): () => void
  platform: NodeJS.Platform
}
