import type { EffortLevel, ModelChoice } from '@shared/types'
import { updateSession } from '../store/sessions'
import { getRunner, startRunner } from './session-runner'

/**
 * Which models a session can run on, and at which effort.
 *
 * The list is Claude Code's, never atlas's (`Query.supportedModels()`): model names, aliases and
 * the effort levels each model accepts change with every release, and a copy kept here would offer
 * models that no longer exist and hide the ones that arrived.
 *
 * `warm` starts the subprocess so the picker can be filled before the first message. Starting it
 * spends nothing — billing begins with a prompt — which is the same bargain the `/` menu makes.
 */
export async function sessionModels(
  sessionId: string,
  options: { warm?: boolean } = {},
): Promise<ModelChoice[]> {
  const runner = getRunner(sessionId) ?? (options.warm ? await startRunner(sessionId) : null)
  return (await runner?.supportedModels()) ?? []
}

/**
 * Set a session's model and effort. `''` means "whatever the default is", stored as null so a
 * session that never chose stays on Claude Code's own pick rather than being pinned to today's.
 */
export async function setSessionModel(
  id: string,
  model: string | '',
  effort: EffortLevel | '',
): Promise<void> {
  const runner = getRunner(id)
  if (runner) {
    await runner.setModel(model || null, effort || null)
    return
  }
  // Not running: the row is what `start()` reads, so recording it is the whole job.
  updateSession(id, { model: model || null, effort: effort || null })
}
