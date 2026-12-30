import type { SessionPlace, TicketStatus } from './types'

/**
 * Sessions, sectioned by the work they belong to: project → ticket → the sessions on that ticket.
 *
 * One ticket holds several sessions — a second one is how you try a different approach without
 * losing the first — so the ticket is a heading with rows under it, not a row.
 *
 * Shared by the Chat screen and the chat sidebar on purpose. The sidebar used to query only the
 * open session's own ticket, which meant it listed exactly one session and gave no way to reach any
 * other; two different groupings of the same sessions would be two different answers to "where am
 * I".
 */
export interface TicketGroup {
  /** `''` for the sessions that belong to no ticket. */
  ticketId: string
  /** What the heading reads: the ticket key, or the sub-project and key together. */
  label: string
  /**
   * Where the ticket has got to, for the glyph on the heading. `null` for the groups that are not a
   * ticket at all — "No ticket" and "Catch-up" — which have no status to be at.
   */
  status: TicketStatus | null
  sessions: SessionPlace[]
}

export interface ProjectGroup {
  projectId: string
  projectName: string
  tickets: TicketGroup[]
  /** Every session under this project, in the order they are drawn. */
  flat: SessionPlace[]
}

/**
 * Newest-first throughout, which is also the order `sessions.all` returns: a project and a ticket
 * each appear where their most recent session does, so what you are working on floats to the top
 * without anything having to be sorted by hand.
 */
export function groupSessions(sessions: SessionPlace[]): ProjectGroup[] {
  const projects = new Map<string, ProjectGroup>()

  for (const session of sessions) {
    let project = projects.get(session.projectId)
    if (!project) {
      project = {
        projectId: session.projectId,
        projectName: session.projectName,
        tickets: [],
        flat: [],
      }
      projects.set(session.projectId, project)
    }

    const ticketId = session.ticketId ?? (session.targetKind === 'catchup' ? 'catchup' : '')
    let ticket = project.tickets.find((group) => group.ticketId === ticketId)
    if (!ticket) {
      ticket = {
        ticketId,
        label: labelOf(session),
        // Only a real ticket has one: `''` is the loose-ends heading and `catchup` is about every
        // ticket at once, so neither gets a glyph that would imply one state.
        status: session.ticketId ? session.ticketStatus : null,
        sessions: [],
      }
      project.tickets.push(ticket)
    }
    ticket.sessions.push(session)
  }

  // `flat` is built after grouping, not during: it has to be the order the rows are *drawn* in,
  // which is what the count on a project heading is counting.
  //
  // It is deliberately *not* what ⌘1…⌘9 index. Those count the rows actually on screen, and a
  // folded project or ticket draws none of its sessions — so the sidebar derives its own list from
  // the fold state (`Chat.tsx`). This one ignores folding by design.
  for (const project of projects.values()) {
    // The sessions that belong to no ticket go last whatever their last activity says. They are one
    // heading of loose ends; a ticket you are working on should not sit underneath them.
    project.tickets.sort((a, b) => Number(a.ticketId === '') - Number(b.ticketId === ''))
    project.flat = project.tickets.flatMap((ticket) => ticket.sessions)
  }
  return [...projects.values()]
}

/** Every session across every project, in drawing order. */
export function flatten(groups: ProjectGroup[]): SessionPlace[] {
  return groups.flatMap((project) => project.flat)
}

function labelOf(session: SessionPlace): string {
  // Its own heading, not "No ticket": it belongs to no ticket because it is about all of them.
  if (session.targetKind === 'catchup') return 'Catch-up'
  if (!session.ticketId) return 'No ticket'
  const parts = [session.subProjectTitle, session.ticketKey ?? session.ticketTitle]
  return parts.filter(Boolean).join(' › ') || 'No ticket'
}
