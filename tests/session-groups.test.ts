import { describe, expect, it } from 'vitest'
import type { SessionPlace } from '../src/shared/types'
import { flatten, groupSessions } from '../src/shared/session-groups'

/**
 * The one grouping behind both the Chat screen and the chat sidebar. Pure, so the shape of the
 * sections can be checked without a window: two different groupings of the same sessions would be
 * two different answers to "where am I".
 */
function place(over: Partial<SessionPlace> & { id: string }): SessionPlace {
  return {
    projectId: 'p1',
    ticketId: null,
    targetKind: 'project',
    title: null,
    sdkSessionId: null,
    cwd: '/tmp',
    model: null,
    effort: null,
    role: null,
    permissionMode: 'default',
    state: 'idle',
    lastError: null,
    startedAt: '2026-12-28T10:00:00.000Z',
    lastActivityAt: '2026-12-28T10:00:00.000Z',
    endedAt: null,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      totalCostUsd: 0,
      sessionCount: 1,
      numTurns: 0,
      lastContextTokens: 0,
    },
    pendingApprovals: 0,
    projectName: 'chronos-mobile',
    subProjectId: null,
    subProjectTitle: null,
    ticketKey: null,
    ticketTitle: null,
    ticketStatus: null,
    ...over,
  }
}

describe('groupSessions', () => {
  it('keeps several sessions under the one ticket they belong to', () => {
    const groups = groupSessions([
      place({ id: 'a', ticketId: 't1', ticketKey: 'SCHED-4823' }),
      place({ id: 'b', ticketId: 't1', ticketKey: 'SCHED-4823' }),
      place({ id: 'c', ticketId: 't2', ticketKey: 'SCHED-4717' }),
    ])

    expect(groups).toHaveLength(1)
    expect(groups[0]?.tickets.map((t) => [t.label, t.sessions.length])).toEqual([
      ['SCHED-4823', 2],
      ['SCHED-4717', 1],
    ])
  })

  it('names the section after the sub-project and ticket together', () => {
    const groups = groupSessions([
      place({ id: 'a', ticketId: 't1', ticketKey: 'SCHED-1', subProjectTitle: 'My Agenda' }),
    ])
    expect(groups[0]?.tickets[0]?.label).toBe('My Agenda › SCHED-1')
  })

  it('separates ticketless sessions from the catch-up one', () => {
    const groups = groupSessions([
      place({ id: 'a' }),
      place({ id: 'b', targetKind: 'catchup', title: 'Catch-up' }),
    ])
    // Not one "No ticket" bucket holding both: the catch-up session has no ticket because it is
    // about all of them, which is a different thing from a loose project session.
    expect(groups[0]?.tickets.map((t) => t.label)).toEqual(['Catch-up', 'No ticket'])
  })

  it('carries the ticket status onto the heading, and gives the other groups none', () => {
    const groups = groupSessions([
      place({ id: 'a', ticketId: 't1', ticketKey: 'SCHED-1', ticketStatus: 'in_review' }),
      place({ id: 'b', targetKind: 'catchup' }),
      // A loose session's row can carry a status from the DB join only if it has a ticket; this one
      // does not, and a glyph on "No ticket" would claim a state nothing is in.
      place({ id: 'c', ticketStatus: 'done' }),
    ])
    expect(groups[0]?.tickets.map((t) => [t.label, t.status])).toEqual([
      ['SCHED-1', 'in_review'],
      ['Catch-up', null],
      ['No ticket', null],
    ])
  })

  it('puts the ticketless group last, under the tickets', () => {
    const groups = groupSessions([
      place({ id: 'loose' }),
      place({ id: 'a', ticketId: 't1', ticketKey: 'SCHED-1' }),
    ])
    // `loose` arrived first and would otherwise head the list — a heading of loose ends sitting
    // above the ticket you are actually working on.
    expect(groups[0]?.tickets.map((t) => t.label)).toEqual(['SCHED-1', 'No ticket'])
  })

  it('keeps projects and tickets in the order their newest session arrived', () => {
    const groups = groupSessions([
      place({ id: 'a', projectId: 'p2', projectName: 'atlas' }),
      place({ id: 'b', ticketId: 't1', ticketKey: 'SCHED-1' }),
      place({ id: 'c', projectId: 'p2', projectName: 'atlas' }),
    ])
    expect(groups.map((g) => g.projectName)).toEqual(['atlas', 'chronos-mobile'])
  })

  it('flattens in the order the rows are drawn, ignoring which of them are folded away', () => {
    const groups = groupSessions([
      place({ id: 'a', ticketId: 't1', ticketKey: 'SCHED-1' }),
      place({ id: 'b' }),
      place({ id: 'c', ticketId: 't1', ticketKey: 'SCHED-1' }),
    ])
    // `b` is drawn after both of `t1`'s sessions, even though it arrived second.
    expect(flatten(groups).map((s) => s.id)).toEqual(['a', 'c', 'b'])
  })
})
