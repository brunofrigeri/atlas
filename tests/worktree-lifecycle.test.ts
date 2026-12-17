import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * The M1 definition of done (SPEC build order), run end to end against real git in a temp repo:
 * creating a sub-ticket reproduces `new-worktree.sh` plus the copy manifest, a clean merged ticket
 * removes itself unattended, and anything that would lose work holds instead.
 *
 * `ATLAS_HOME` is set before the modules load, so the store runs its real schema and real queries
 * against a throwaway database.
 */

const home = mkdtempSync(join(tmpdir(), 'atlas-home-'))
process.env.ATLAS_HOME = home

const { addProject, createTicket } = await import('../src/main/project-service')
const { inspectWorktree, markTicketDone, removeWorktree } = await import(
  '../src/main/worktree-service'
)
const { getWorktreeByTicket } = await import('../src/main/store/worktrees')
const { getTicket } = await import('../src/main/store/tickets')
const { listProjectSummaries } = await import('../src/main/store/projects')
const { listProjectTickets } = await import('../src/main/store/tickets')
const { createWorktree } = await import('../src/main/worktree-service')
const { closeDb } = await import('../src/main/db')
const { writeConfig, defaultConfig } = await import('../src/main/project-config')

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

let root = ''

/** The project under test — there is only ever one. */
function project() {
  const projects = listProjectSummaries()
  if (!projects[0]) throw new Error('no project yet')
  return projects[0]
}

function ticketByKey(key: string) {
  const found = listProjectTickets(project().id).find((ticket) => ticket.key === key)
  if (!found) throw new Error(`no sub-ticket ${key}`)
  return found
}

beforeAll(() => {
  // realpath: on macOS /var is a symlink to /private/var, and git reports the resolved path. The
  // project's stored root therefore has to be the resolved one too.
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'atlas-repo-')))
  const remote = join(workspace, 'remote.git')
  root = join(workspace, 'checkout')

  execFileSync('git', ['init', '--bare', '--initial-branch=develop', remote])
  execFileSync('git', ['clone', remote, root])
  git(root, 'config', 'user.email', 'test@atlas.local')
  git(root, 'config', 'user.name', 'atlas test')
  git(root, 'config', 'commit.gpgsign', 'false')

  writeFileSync(join(root, 'README.md'), '# fixture\n')
  // `.env` is ignored, which is exactly why it has to be copied into each worktree by hand.
  writeFileSync(join(root, '.gitignore'), '.env\n.env.*.local\n')
  writeFileSync(join(root, '.env'), 'TOKEN=from-main-checkout\n')
  writeFileSync(join(root, '.env.staging.local'), 'STAGING=1\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-m', 'init')
  git(root, 'push', '-u', 'origin', 'develop')
})

afterAll(() => {
  closeDb()
})

describe('worktree lifecycle', () => {
  it('adds the project, writing .atlas/config.json and excluding it from git', async () => {
    const added = await addProject({ root })

    expect(added.defaultBranch).toBe('develop')
    expect(added.remote).toBe('origin')
    expect(existsSync(join(root, '.atlas/config.json'))).toBe(true)
    expect(readFileSync(join(root, '.git/info/exclude'), 'utf8')).toContain('/.atlas/')

    // No lockfile in the fixture, so nothing is inferred to install.
    const config = JSON.parse(readFileSync(join(root, '.atlas/config.json'), 'utf8'))
    expect(config.postCreate).toEqual([])
    expect(config.copy).toContain('.env')
  })

  it('refuses a folder that is not a git repository', async () => {
    const notARepo = mkdtempSync(join(tmpdir(), 'atlas-plain-'))
    await expect(addProject({ root: notARepo })).rejects.toThrow(/not a git repository/)
  })

  it('creates a worktree from origin/develop with the manifest copied in', async () => {
    const ticket = await createTicket({
      projectId: project().id,
      subProjectId: null,
      key: 'SCHED-4711',
      title: 'Venue detail map',
      baseType: 'branch',
      createWorktree: true,
    })

    expect(ticket.branch).toBe('feature/SCHED-4711-venue-detail-map')

    const worktree = getWorktreeByTicket(ticket.id)!
    expect(worktree.state).toBe('ready')
    expect(worktree.path).toBe(join(root, '.worktrees/feature/SCHED-4711-venue-detail-map'))

    // The point of the whole app: the ignored files came along.
    expect(readFileSync(join(worktree.path, '.env'), 'utf8')).toBe('TOKEN=from-main-checkout\n')
    expect(readFileSync(join(worktree.path, '.env.staging.local'), 'utf8')).toBe('STAGING=1\n')
    expect(worktree.copiedFiles).toContain('.env')
    expect(worktree.copiedFiles).toContain('.env.staging.local')

    // And the branch started from the remote's develop, not from whatever was checked out.
    expect(git(worktree.path, 'rev-parse', 'HEAD')).toBe(git(root, 'rev-parse', 'origin/develop'))
    expect(getTicket(ticket.id)!.status).toBe('in_progress')
  })

  it('reports a freshly created worktree as clean', async () => {
    const ticket = ticketByKey('SCHED-4711')

    const dirt = await inspectWorktree(ticket.worktree!.id)

    // The copied files are ignored in the worktree too, so git never mentions them. The filter in
    // inspectWorktree is there for the files that *are* tracked and deliberately modified: the
    // overlays, which `apply.sh` leaves modified-but-uncommitted by design.
    expect(dirt.dirty).toBe(false)
    expect(dirt.files).toEqual([])
    expect(dirt.unpushedCommits).toBe(0)
    expect(dirt.rebaseInProgress).toBe(false)
  })

  it('does not count a stamped overlay as uncommitted work', async () => {
    const overlaySource = join(tmpdir(), `atlas-overlay-${Date.now()}.md`)
    writeFileSync(overlaySource, '# local override, not the committed version\n')

    const config = defaultConfig(root, { defaultBranch: 'develop', remote: 'origin' })
    writeConfig(root, {
      ...config,
      overlays: [{ from: overlaySource, to: 'README.md' }],
    })

    const ticket = await createTicket({
      projectId: project().id,
      subProjectId: null,
      key: 'SCHED-5100',
      title: 'Overlay',
      baseType: 'branch',
      createWorktree: true,
    })
    const worktree = getWorktreeByTicket(ticket.id)!

    expect(worktree.overlayApplied).toBe(true)
    expect(readFileSync(join(worktree.path, 'README.md'), 'utf8')).toContain('local override')

    const dirt = await inspectWorktree(worktree.id)
    expect(dirt.files).toEqual([])
    expect(dirt.ignoredFiles).toEqual(['README.md'])
    expect(dirt.dirty).toBe(false)

    writeConfig(root, config)
  })

  it('holds the removal when there is uncommitted work, naming what it found', async () => {
    const ticket = ticketByKey('SCHED-4711')
    const worktree = ticket.worktree!

    writeFileSync(join(worktree.path, 'README.md'), '# edited, not committed\n')
    const result = await removeWorktree({ worktreeId: worktree.id })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.hold.dirtyFiles).toEqual(['README.md'])
    expect(result.hold.reason).toContain('1 uncommitted change')
    expect(existsSync(worktree.path)).toBe(true)
    expect(getWorktreeByTicket(ticket.id)!.state).toBe('held')
    expect(getTicket(ticket.id)!.status).toBe('blocked')
    expect(getTicket(ticket.id)!.statusOverride).toBeNull()
  })

  it('holds the removal when commits were never pushed, naming the count', async () => {
    const ticket = ticketByKey('SCHED-4711')
    const worktree = ticket.worktree!

    git(worktree.path, 'add', '-A')
    git(worktree.path, 'commit', '-m', 'work nobody has seen')

    const dirt = await inspectWorktree(worktree.id)
    expect(dirt.dirty).toBe(false)
    expect(dirt.unpushedCommits).toBe(1)

    const result = await removeWorktree({ worktreeId: worktree.id })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.hold.unpushedCommits).toBe(1)
    expect(result.hold.reason).toContain('1 commit was never pushed')
    expect(existsSync(worktree.path)).toBe(true)
  })

  it('removes a clean, merged sub-ticket unattended on Mark done', async () => {
    const ticket = await createTicket({
      projectId: project().id,
      subProjectId: null,
      key: 'SCHED-5266',
      title: 'Account screen fix',
      baseType: 'branch',
      createWorktree: true,
    })
    const worktree = getWorktreeByTicket(ticket.id)!
    expect(existsSync(worktree.path)).toBe(true)

    // Nothing was committed on this branch, so its tip is still an ancestor of origin/develop:
    // the "merged, nothing to lose" case the gate is meant to let through.
    const result = await markTicketDone(ticket.id, 'manual')

    expect(result).toEqual({ ok: true, removedBranch: true })
    expect(existsSync(worktree.path)).toBe(false)
    expect(getWorktreeByTicket(ticket.id)).toBeNull()
    expect(getTicket(ticket.id)!.status).toBe('done')
    expect(git(root, 'branch', '--list', ticket.branch)).toBe('')
  })

  it('reports blocked, not done, when Mark done hits the gate', async () => {
    const ticket = await createTicket({
      projectId: project().id,
      subProjectId: null,
      key: 'SCHED-5207',
      title: 'Recommendations rail',
      baseType: 'branch',
      createWorktree: true,
    })
    const worktree = getWorktreeByTicket(ticket.id)!
    writeFileSync(join(worktree.path, 'scratch.txt'), 'not committed\n')

    const result = await markTicketDone(ticket.id, 'manual')

    expect(result?.ok).toBe(false)
    // "done · worktree held" would be two states in one string. The row shows the one that needs
    // a human, and no override is left behind to freeze it there.
    expect(getTicket(ticket.id)!.status).toBe('blocked')
    expect(getTicket(ticket.id)!.statusOverride).toBeNull()
    expect(getWorktreeByTicket(ticket.id)!.state).toBe('held')
  })

  it('force-removes only when asked, and then takes the branch with it', async () => {
    const ticket = await createTicket({
      projectId: project().id,
      subProjectId: null,
      key: 'SCHED-9999',
      title: 'Throwaway',
      baseType: 'branch',
      createWorktree: true,
    })
    const worktree = getWorktreeByTicket(ticket.id)!
    writeFileSync(join(worktree.path, 'README.md'), '# unsaved\n')
    git(worktree.path, 'add', '-A')
    git(worktree.path, 'commit', '-m', 'would be lost')

    expect((await removeWorktree({ worktreeId: worktree.id })).ok).toBe(false)

    const forced = await removeWorktree({ worktreeId: worktree.id, force: true })
    expect(forced.ok).toBe(true)
    expect(existsSync(worktree.path)).toBe(false)
  })

  it('refuses a second worktree for the same sub-ticket', async () => {

    const ticket = await createTicket({
      projectId: project().id,
      subProjectId: null,
      key: 'SCHED-7000',
      title: 'Twice over',
      baseType: 'branch',
      createWorktree: true,
    })

    await expect(createWorktree({ ticketId: ticket.id })).rejects.toThrow(/already has a worktree/)
  })

  it('runs the post-create commands in the new worktree', async () => {
    const config = defaultConfig(root, { defaultBranch: 'develop', remote: 'origin' })
    writeConfig(root, { ...config, postCreate: ['echo ran > post-create.txt'] })

    const ticket = await createTicket({
      projectId: project().id,
      subProjectId: null,
      key: 'SCHED-8000',
      title: 'Post create',
      baseType: 'branch',
      createWorktree: true,
    })
    const worktree = getWorktreeByTicket(ticket.id)!

    expect(readFileSync(join(worktree.path, 'post-create.txt'), 'utf8').trim()).toBe('ran')
    expect(getWorktreeByTicket(ticket.id)!.state).toBe('ready')
  })

  it('leaves the worktree broken, with the reason, when a post-create command fails', async () => {
    const config = defaultConfig(root, { defaultBranch: 'develop', remote: 'origin' })
    writeConfig(root, { ...config, postCreate: ['exit 3'] })

    await expect(
      createTicket({
        projectId: project().id,
        subProjectId: null,
        key: 'SCHED-8001',
        title: 'Bad install',
        baseType: 'branch',
        createWorktree: true,
      }),
    ).rejects.toThrow(/exit 3/)

    const ticket = ticketByKey('SCHED-8001')
    expect(ticket.worktree!.state).toBe('broken')
    expect(ticket.worktree!.error).toContain('exit 3')
    // The checkout is still there: a half-made worktree is something to look at, not to hide.
    expect(existsSync(ticket.worktree!.path)).toBe(true)
  })
})
