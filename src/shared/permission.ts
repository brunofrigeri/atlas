import type { PermissionMode } from './types'

/**
 * Whether a tool call runs without asking, in a given mode.
 *
 * atlas has to decide this itself. Claude Code's own permission modes stop *it* prompting, but a
 * host that supplies `canUseTool` is asked about every tool call regardless of mode — so passing
 * `permissionMode: 'bypassPermissions'` to the SDK and then parking each call on a card meant
 * bypass did nothing at all: the subprocess stopped asking and atlas asked instead.
 */
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])

export function allowsWithoutAsking(mode: PermissionMode, toolName: string): boolean {
  /*
   * Never `AskUserQuestion`. It is not a permission — it is the model asking the person something,
   * and "allowing" it without an answer hands back an empty one. A session in bypass still stops
   * for a question, which is the whole point of the tool.
   */
  if (toolName === 'AskUserQuestion') return false

  if (mode === 'bypassPermissions') return true
  // What `acceptEdits` means in Claude Code: edits land, everything else still asks.
  if (mode === 'acceptEdits') return EDIT_TOOLS.has(toolName)
  return false
}
