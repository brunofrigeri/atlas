import { useEffect } from 'react'
import { create } from 'zustand'
import type { PendingApproval, TranscriptEntry } from '@shared/types'
import { atlas } from './bridge'

/**
 * Live session state: the transcript as it grows, the partial assistant turn, and the approvals
 * waiting on an answer.
 *
 * This is deliberately *not* TanStack Query. Query holds server state that a command changes and an
 * event invalidates; a transcript arrives as a stream of appends, and invalidating a query on every
 * delta would refetch the whole conversation several times a second. The loaded transcript is
 * seeded once from `sessions.get` and then only ever appended to here (SPEC §2).
 */

interface SessionStream {
  entries: TranscriptEntry[]
  /** The assistant turn being streamed right now; empty between turns. */
  partial: string
  pending: PendingApproval[]
}

interface StreamState {
  sessions: Record<string, SessionStream>
  seed(sessionId: string, entries: TranscriptEntry[], pending: PendingApproval[]): void
  apply(sessionId: string, entry: TranscriptEntry): void
  setPartial(sessionId: string, text: string): void
  addApproval(approval: PendingApproval): void
  clearApproval(approvalId: string): void
  forget(sessionId: string): void
}

const EMPTY: SessionStream = { entries: [], partial: '', pending: [] }

export const useStreamStore = create<StreamState>((set) => ({
  sessions: {},

  seed: (sessionId, entries, pending) =>
    set((state) => ({
      sessions: { ...state.sessions, [sessionId]: { entries, partial: '', pending } },
    })),

  /**
   * An entry with a `seq` we already hold replaces it — that is how a tool row goes from pending to
   * its result without becoming two rows. Anything else appends.
   */
  apply: (sessionId, entry) =>
    set((state) => {
      const current = state.sessions[sessionId] ?? EMPTY
      const index = current.entries.findIndex((existing) => existing.seq === entry.seq)
      const entries =
        index === -1
          ? [...current.entries, entry]
          : current.entries.map((existing, i) => (i === index ? entry : existing))

      // An assistant entry means the streamed turn has landed for real; drop the partial so the
      // same text is not drawn twice for a frame.
      const partial = entry.kind === 'assistant' ? '' : current.partial
      return { sessions: { ...state.sessions, [sessionId]: { ...current, entries, partial } } }
    }),

  setPartial: (sessionId, text) =>
    set((state) => {
      const current = state.sessions[sessionId] ?? EMPTY
      return { sessions: { ...state.sessions, [sessionId]: { ...current, partial: text } } }
    }),

  addApproval: (approval) =>
    set((state) => {
      const current = state.sessions[approval.sessionId] ?? EMPTY
      if (current.pending.some((p) => p.id === approval.id)) return state
      return {
        sessions: {
          ...state.sessions,
          [approval.sessionId]: { ...current, pending: [...current.pending, approval] },
        },
      }
    }),

  clearApproval: (approvalId) =>
    set((state) => {
      const sessions: Record<string, SessionStream> = {}
      for (const [id, stream] of Object.entries(state.sessions)) {
        sessions[id] = { ...stream, pending: stream.pending.filter((p) => p.id !== approvalId) }
      }
      return { sessions }
    }),

  forget: (sessionId) =>
    set((state) => {
      const { [sessionId]: _gone, ...rest } = state.sessions
      return { sessions: rest }
    }),
}))

export function useSessionStream(sessionId: string): SessionStream {
  return useStreamStore((state) => state.sessions[sessionId] ?? EMPTY)
}

/** Subscribes the store to main's event stream. Mounted once, by the shell. */
export function useSessionEvents(): void {
  useEffect(() => {
    const store = useStreamStore.getState()
    return atlas.subscribe((event) => {
      switch (event.type) {
        case 'session.entry':
          store.apply(event.sessionId, event.entry)
          break
        case 'session.delta':
          store.setPartial(event.sessionId, event.text)
          break
        case 'session.approval':
          store.addApproval(event.approval)
          break
        case 'session.approvalGone':
          store.clearApproval(event.approvalId)
          break
        default:
          break
      }
    })
  }, [])
}
