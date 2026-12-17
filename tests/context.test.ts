import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * The context layer against the real schema and real files (SPEC §8).
 *
 * The case that matters most is the last one: ticket A appends a decision, and ticket B's next turn
 * is given it. That is M3's definition of done, and it is the whole reason for the scopes, the
 * append-only writes and the `UserPromptSubmit` delivery.
 */

const home = mkdtempSync(join(tmpdir(), 'atlas-home-'))
process.env.ATLAS_HOME = home

const docs = await import('../src/main/context/docs')
const extras = await import('../src/main/context/extras')
const indexSync = await import('../src/main/context/index-sync')
const injection = await import('../src/main/context/injection')
const proposals = await import('../src/main/context/proposals')
const { addProject, createTicket } = await import('../src/main/project-service')
const { createSession } = await import('../src/main/session-service')
const { insertSubProject } = await import('../src/main/store/sub-projects')
const { SessionContext } = await import('../src/main/context/session-context')
const { closeDb } = await import('../src/main/db')

let projectId = ''
let root = ''

beforeAll(async () => {
  // A clone with a real bare remote: creating a worktree fetches `origin`, and the definition-of-
  // done case needs a worktree because a ticket session has one.
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'atlas-ctx-')))
  const remote = join(workspace, 'remote.git')
  root = join(workspace, 'checkout')

  execFileSync('git', ['init', '--bare', '--initial-branch=main', remote])
  execFileSync('git', ['clone', remote, root])
  const git = (...args: string[]): void => {
    execFileSync('git', args, { cwd: root })
  }
  git('config', 'user.email', 'test@atlas.local')
  git('config', 'user.name', 'atlas test')
  git('config', 'commit.gpgsign', 'false')
  writeFileSync(join(root, 'README.md'), '# fixture\n')
  git('add', '-A')
  git('commit', '-m', 'init')
  git('push', '-u', 'origin', 'main')

  projectId = (await addProject({ root })).id
})

afterAll(() => closeDb())

describe('documents on disk', () => {
  it('appends rather than replacing, so a sibling’s write survives', () => {
    docs.appendToDoc(root, 'subproject', 'agenda', { body: 'First note.', by: 'A' })
    const doc = docs.appendToDoc(root, 'subproject', 'agenda', { body: 'Second note.', by: 'B' })

    expect(doc.body).toContain('First note.')
    expect(doc.body).toContain('Second note.')
    // And on disk, not just in the returned object — the file is the truth.
    const text = readFileSync(docs.docPath(root, 'subproject', 'agenda'), 'utf8')
    expect(text).toContain('First note.')
    expect(text).toContain('Second note.')
  })

  it('keeps a ticket key’s case, and lowercases a topic slug', () => {
    docs.appendToDoc(root, 'ticket', 'SCHED-5266', { body: 'x', by: 'A' })
    docs.appendToDoc(root, 'topic', 'Festival Time!', { body: 'y', by: 'A' })

    expect(docs.docPath(root, 'ticket', 'SCHED-5266')).toContain('SCHED-5266.md')
    expect(docs.docPath(root, 'topic', 'Festival Time!')).toContain('festival-time.md')
  })

  it('round-trips frontmatter', () => {
    const written = docs.writeDoc(root, {
      id: 'contexts/topics/round-trip.md',
      scope: 'topic',
      title: 'Round trip',
      links: [],
      tags: ['one', 'two'],
      appliesTo: ['SCHED-1'],
      updatedAt: '2026-12-17T00:00:00.000Z',
      updatedBy: 'test',
      body: 'Body text.',
    })
    const read = docs.readDocById(root, written.id)
    expect(read).toMatchObject({
      title: 'Round trip',
      links: [],
      tags: ['one', 'two'],
      appliesTo: ['SCHED-1'],
      body: 'Body text.',
    })
  })
})

describe('the index', () => {
  it('is rebuilt from disk and finds a document by its body', () => {
    docs.appendToDoc(root, 'project', 'project', {
      title: 'Project',
      body: 'The venues feed joins on venue_id.',
      by: 'A',
    })
    const count = indexSync.rebuildProjectIndex(projectId, root)
    expect(count).toBeGreaterThan(0)

    const hits = indexSync.searchContextDocs(projectId, 'venues feed')
    expect(hits.map((hit) => hit.scope)).toContain('project')
  })

  it('returns nothing rather than throwing on FTS syntax a user might type', () => {
    expect(() => indexSync.searchContextDocs(projectId, 'NEAR("x" -y)*')).not.toThrow()
    expect(indexSync.searchContextDocs(projectId, '"')).toEqual([])
  })
})

describe('selection', () => {
  const all = (): ReturnType<typeof docs.readAllDocs> => docs.readAllDocs(root)

  it('gives a session its project, its own sub-project and its own ticket', () => {
    const selected = injection.selectDocs(all(), {
      ticketKey: 'SCHED-5266',
      subProjectSlug: 'agenda',
    })
    const ids = selected.map((doc) => doc.id)
    expect(ids).toContain('contexts/project.md')
    expect(ids).toContain('contexts/subprojects/agenda.md')
    expect(ids).toContain('contexts/tickets/SCHED-5266.md')
  })

  it('does not give it a sibling ticket’s document', () => {
    docs.appendToDoc(root, 'ticket', 'SCHED-9999', { body: 'sibling', by: 'B' })
    const selected = injection.selectDocs(all(), { ticketKey: 'SCHED-5266' })
    expect(selected.map((doc) => doc.id)).not.toContain('contexts/tickets/SCHED-9999.md')
  })

  it('gives an unscoped topic to everyone and a scoped one only to its own', () => {
    docs.writeDoc(root, {
      id: 'contexts/topics/general.md',
      scope: 'topic',
      title: 'General',
      links: [],
      tags: [],
      appliesTo: [],
      updatedAt: '2026-12-17T00:00:00.000Z',
      updatedBy: 'A',
      body: 'everyone',
    })
    docs.writeDoc(root, {
      id: 'contexts/topics/narrow.md',
      scope: 'topic',
      title: 'Narrow',
      links: [],
      tags: [],
      appliesTo: ['SCHED-9999'],
      updatedAt: '2026-12-17T00:00:00.000Z',
      updatedBy: 'A',
      body: 'only one ticket',
    })

    const mine = injection.selectDocs(all(), { ticketKey: 'SCHED-5266' }).map((doc) => doc.id)
    expect(mine).toContain('contexts/topics/general.md')
    expect(mine).not.toContain('contexts/topics/narrow.md')

    const theirs = injection.selectDocs(all(), { ticketKey: 'SCHED-9999' }).map((doc) => doc.id)
    expect(theirs).toContain('contexts/topics/narrow.md')
  })
})

describe('proposals', () => {
  // A real session row: `context_proposals.session_id` is a foreign key, which is the point — a
  // proposal is attributed to the session that wrote it or it is attributed to nothing.
  let proposingSession = { id: '' }
  beforeAll(() => {
    proposingSession = createSession({ projectId, title: 'proposer' })
  })

  it('holds a project-scope write until it is accepted', () => {
    const before = docs.readDoc(root, 'project', 'project')?.body ?? ''
    const proposal = proposals.createProposal({
      projectId,
      sessionId: proposingSession.id,
      scope: 'project',
      key: 'project',
      title: 'Project',
      body: 'Tokens are regenerated with pnpm tokens.',
      reason: 'true for the repo regardless of what we build',
    })

    expect(docs.readDoc(root, 'project', 'project')?.body ?? '').toBe(before)
    expect(proposals.pendingProposalCount(projectId)).toBe(1)

    proposals.acceptProposal(proposal.id, root, proposingSession.id)
    expect(docs.readDoc(root, 'project', 'project')?.body).toContain('pnpm tokens')
    expect(proposals.pendingProposalCount(projectId)).toBe(0)
  })

  it('writes nothing when rejected', () => {
    const proposal = proposals.createProposal({
      projectId,
      sessionId: proposingSession.id,
      scope: 'topic',
      key: 'rejected-topic',
      title: 'Rejected',
      body: 'never written',
      reason: '',
    })
    proposals.rejectProposal(proposal.id)
    expect(docs.readDoc(root, 'topic', 'rejected-topic')).toBeNull()
    expect(proposals.pendingProposalCount(projectId)).toBe(0)
  })
})

describe('the picker', () => {
  it('adds a chosen document to the sub-project’s sessions, labelled by its project', async () => {
    const sub = insertSubProject({ projectId, title: 'Picker', key: null })
    const ticket = await createTicket({
      projectId,
      subProjectId: sub.id,
      title: 'Picker ticket',
      key: 'SCHED-7100',
      baseType: 'branch',
      createWorktree: true,
    })
    const session = createSession({ projectId, ticketId: ticket.id, title: 'picked' })

    // A topic no scope would give this ticket: it names another ticket in `appliesTo`.
    docs.writeDoc(root, {
      id: 'contexts/topics/borrowed.md',
      scope: 'topic',
      title: 'Borrowed',
      links: [],
      tags: [],
      appliesTo: ['SCHED-9999'],
      updatedAt: '2026-12-17T00:00:00.000Z',
      updatedBy: 'A',
      body: 'Only reachable through the picker.',
    })

    const before = new SessionContext(session)
    expect(before.firstTurnBlock().text).not.toContain('Only reachable through the picker.')

    extras.setExtras(sub.id, [{ sourceProjectId: projectId, docId: 'contexts/topics/borrowed.md' }])

    const after = new SessionContext(session)
    const block = after.firstTurnBlock()
    expect(block.text).toContain('Only reachable through the picker.')
    expect(block.injection.sources.map((source) => source.id)).toContain(
      'contexts/topics/borrowed.md',
    )
  })

  it('replaces the set rather than adding to it', () => {
    const sub = insertSubProject({ projectId, title: 'Replace', key: null })
    extras.setExtras(sub.id, [{ sourceProjectId: projectId, docId: 'contexts/project.md' }])
    extras.setExtras(sub.id, [{ sourceProjectId: projectId, docId: 'contexts/topics/borrowed.md' }])
    expect(extras.listExtras(sub.id).map((extra) => extra.docId)).toEqual([
      'contexts/topics/borrowed.md',
    ])
  })
})

describe('M3 definition of done', () => {
  it('shows ticket B what ticket A wrote, on B’s next turn', async () => {
    // Both tickets under one sub-project: `subproject` scope is exactly "a sibling sub-ticket must
    // know", so the two have to be siblings for the delivery to be the one under test.
    const sub = insertSubProject({ projectId, title: 'Agenda', key: null })
    const ticketB = await createTicket({
      projectId,
      subProjectId: sub.id,
      title: 'Agenda rows',
      key: 'SCHED-7002',
      baseType: 'branch',
      createWorktree: true,
    })

    const sessionB = createSession({ projectId, ticketId: ticketB.id, title: 'B' })
    const contextB = new SessionContext(sessionB)

    // B's first turn: it has seen whatever existed then, and nothing is pending.
    contextB.firstTurnBlock()
    expect(contextB.updateBlock()).toBe('')

    // A writes at sub-project scope — the scope whose test is "a sibling sub-ticket must know".
    docs.appendToDoc(root, 'subproject', sub.slug, {
      body: 'The all-day band is fixed at 48px; timed blocks are proportional below it.',
      by: 'SCHED-7001 session',
    })

    // B's next turn is told, without restarting the session.
    const update = contextB.updateBlock()
    expect(update).toContain('Context updated while you were working')
    expect(update).toContain('all-day band is fixed at 48px')

    // And only once: a turn that follows with nothing new adds nothing.
    expect(contextB.updateBlock()).toBe('')
  })
})
