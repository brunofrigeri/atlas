import type { PermissionMode } from './types'

/**
 * Setting keys shared by main and the renderer. String keys in a table, so the only thing keeping
 * the two sides agreeing is that they read the name from here.
 */
export const SETTING_KEYS = {
  theme: 'ui.theme',
  /** What a new session starts in, whichever path created it. */
  defaultMode: 'sessions.defaultMode',
} as const

const MODES: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'bypassPermissions']

/** A stored mode, or null when nothing valid is stored — never a guess. */
export function readPermissionMode(value: string | null): PermissionMode | null {
  return MODES.find((mode) => mode === value) ?? null
}
