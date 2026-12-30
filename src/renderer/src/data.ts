import {
  QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
} from '@tanstack/react-query'
import { useEffect, useMemo } from 'react'
import type { CommandArg, CommandName, CommandResult } from '@shared/ipc'
import type { BaseStatus } from '@shared/types'
import { atlas, invoke } from './bridge'

/**
 * Server state lives in TanStack Query; the "server" is the main process. One query key per
 * command + argument, so an invalidation names exactly what changed.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Main pushes an event whenever anything changes, so polling would only add noise. What
      // staleTime does here is stop the refetch-on-mount storm when a screen remounts on navigation.
      staleTime: 5_000,
      retry: false,
      refetchOnWindowFocus: false,
    },
  },
})

export function useCommandQuery<N extends CommandName>(
  name: N,
  arg: CommandArg<N>,
  options: { enabled?: boolean } = {},
) {
  return useQuery({
    queryKey: [name, arg],
    queryFn: () => invoke(name, arg),
    enabled: options.enabled ?? true,
  })
}

/** A mutation that invalidates the given command names when it succeeds. */
export function useCommandMutation<N extends CommandName>(
  name: N,
  invalidates: CommandName[] = [],
): UseMutationResult<CommandResult<N>, Error, CommandArg<N>> {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (arg: CommandArg<N>) => invoke(name, arg),
    onSuccess: () => {
      for (const key of invalidates) void client.invalidateQueries({ queryKey: [key] })
    },
  })
}

/**
 * Main → renderer events invalidate the queries they affect. This is the whole live-update story
 * for M1: no screen polls, and no screen has to know which other screen caused a change.
 */
export function useLiveInvalidation(): void {
  const client = useQueryClient()

  useEffect(() => {
    return atlas.subscribe((event) => {
      switch (event.type) {
        case 'project.changed':
          void client.invalidateQueries({ queryKey: ['projects.list'] })
          void client.invalidateQueries({ queryKey: ['projects.baseStatuses'] })
          void client.invalidateQueries({ queryKey: ['projects.get'] })
          void client.invalidateQueries({ queryKey: ['subProjects.get'] })
          break
        case 'ticket.changed':
        case 'worktree.changed':
          void client.invalidateQueries({ queryKey: ['projects.get'] })
          void client.invalidateQueries({ queryKey: ['subProjects.get'] })
          void client.invalidateQueries({ queryKey: ['projects.list'] })
          void client.invalidateQueries({ queryKey: ['projects.baseStatuses'] })
          // The chat sidebar draws its ticket headings — status glyph included — from
          // `sessions.all`, so a ticket that moved has to reach it too.
          void client.invalidateQueries({ queryKey: ['sessions.all'] })
          break
        case 'session.changed':
        case 'session.usage':
          // A session's own state and usage, and the counts the ticket and project rows show. The
          // transcript is deliberately absent: it arrives as appends, not as a refetch
          // (`session-stream.ts`).
          void client.invalidateQueries({ queryKey: ['sessions.get'] })
          void client.invalidateQueries({ queryKey: ['sessions.list'] })
          // `sessions.all` is what the chat sidebar and the Sessions screen draw from. Without it
          // the dots, the `ago()` and the usage on every row sat frozen for as long as you stayed
          // in a conversation, and corrected themselves only because navigating remounts the screen.
          void client.invalidateQueries({ queryKey: ['sessions.all'] })
          // A session going live is the first of the three rebase refusals, so the base badge's
          // button has to disappear the moment one starts (SPEC §7).
          void client.invalidateQueries({ queryKey: ['projects.baseStatuses'] })
          void client.invalidateQueries({ queryKey: ['projects.get'] })
          void client.invalidateQueries({ queryKey: ['subProjects.get'] })
          // Today's "where you left off" is the state of these very sessions.
          void client.invalidateQueries({ queryKey: ['today.overview'] })
          break
        case 'context.changed':
        case 'context.proposed':
          // The reader, the picker, the search box and the pending badge. `docId` is deliberately
          // not used to narrow: a rebuild emits one event for a whole project.
          void client.invalidateQueries({ queryKey: ['context.list'] })
          void client.invalidateQueries({ queryKey: ['context.get'] })
          void client.invalidateQueries({ queryKey: ['context.search'] })
          void client.invalidateQueries({ queryKey: ['context.proposals'] })
          // The chat's inspector too: what a session's next turn carries changes the moment a
          // sibling writes, and that is exactly when the number on screen stops being true.
          void client.invalidateQueries({ queryKey: ['context.forSession'] })
          void client.invalidateQueries({ queryKey: ['today.overview'] })
          break
        case 'prs.changed':
          void client.invalidateQueries({ queryKey: ['today.overview'] })
          // The queue, the two numbers in the strip, and `/prs`.
          void client.invalidateQueries({ queryKey: ['prs.queue'] })
          void client.invalidateQueries({ queryKey: ['prs.counts'] })
          void client.invalidateQueries({ queryKey: ['prs.all'] })
          break
        case 'review.changed':
          void client.invalidateQueries({ queryKey: ['prs.reviews'] })
          void client.invalidateQueries({ queryKey: ['prs.findings'] })
          // A finished run is what gives the next chooser a measured cost estimate.
          void client.invalidateQueries({ queryKey: ['prs.reviewChoices'] })
          break
        default:
          break
      }
    })
  }, [client])
}

/**
 * Every sub-ticket's base status for one project, keyed by ticket id (SPEC §7).
 *
 * One query for the whole screen: each status is several git invocations, so a query per row would
 * put twenty sub-tickets' worth of git processes behind every navigation.
 */
export function useBaseStatuses(projectId: string): Map<string, BaseStatus> {
  const { data } = useCommandQuery('projects.baseStatuses', { id: projectId }, {
    enabled: Boolean(projectId),
  })
  return useMemo(
    () => new Map((data ?? []).map((status) => [status.ticketId, status])),
    [data],
  )
}

/** The message from a rejected command, with the `[command]` prefix main adds kept intact. */
export function errorMessage(error: unknown): string {
  if (!error) return ''
  return error instanceof Error ? error.message : String(error)
}
