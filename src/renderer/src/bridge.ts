import { useEffect, useRef, useState } from 'react'
import type { AtlasBridge, AtlasEvent, CommandArg, CommandName, CommandResult } from '@shared/ipc'

declare global {
  interface Window {
    atlas: AtlasBridge
  }
}

export const atlas = window.atlas

export function invoke<N extends CommandName>(
  name: N,
  arg: CommandArg<N>,
): Promise<CommandResult<N>> {
  return atlas.invoke(name, arg)
}

/**
 * Subscribe to the single event channel. In M2 this feeds the Zustand session store and
 * TanStack Query invalidation; for now it is also how the heartbeat reaches the UI.
 */
export function useAtlasEvents(handler: (event: AtlasEvent) => void): void {
  // Keep the latest handler without resubscribing on every render.
  const ref = useRef(handler)
  ref.current = handler
  useEffect(() => atlas.subscribe((event) => ref.current(event)), [])
}

/** Light wrapper for a one-shot command; TanStack Query takes over in M1. */
export function useCommand<N extends CommandName>(
  name: N,
  arg: CommandArg<N>,
): { data?: CommandResult<N>; error?: string } {
  const [state, setState] = useState<{ data?: CommandResult<N>; error?: string }>({})
  useEffect(() => {
    let live = true
    invoke(name, arg)
      .then((data) => live && setState({ data }))
      .catch((error: unknown) =>
        live && setState({ error: error instanceof Error ? error.message : String(error) }),
      )
    return () => {
      live = false
    }
    // M0: arg is a literal at every call site, so identity churn is not a concern yet.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name])
  return state
}
