import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { copyIntoWorktree, matchPattern } from '../src/main/copy-manifest'

describe('matchPattern', () => {
  it('matches an exact path', () => {
    expect(matchPattern('.env', '.env')).toBe(true)
    expect(matchPattern('.env', '.env.local')).toBe(false)
  })

  it('matches everything under a trailing-slash directory', () => {
    expect(matchPattern('credentials/', 'credentials/')).toBe(true)
    expect(matchPattern('credentials/', 'credentials/debug.keystore')).toBe(true)
    expect(matchPattern('credentials/', 'credential')).toBe(false)
  })

  it('expands * within one path segment only', () => {
    expect(matchPattern('.env.*.local', '.env.staging.local')).toBe(true)
    expect(matchPattern('.env.*.local', '.env.local')).toBe(false)
    // A `*` must not swallow a slash: `.claude/*` is one level, not the whole tree.
    expect(matchPattern('.claude/*', '.claude/settings.local.json')).toBe(true)
    expect(matchPattern('.claude/*', '.claude/agents/sxsw-implementer.md')).toBe(false)
  })

  it('treats regex characters in a pattern as literal text', () => {
    expect(matchPattern('.env', 'aenv')).toBe(false)
    expect(matchPattern('file(1).txt', 'file(1).txt')).toBe(true)
  })
})

const temps: string[] = []
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-copy-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  // Temp dirs are left for inspection on failure; the OS clears them.
  temps.length = 0
})

describe('copyIntoWorktree', () => {
  it('copies files and directories, creating parents', () => {
    const root = temp()
    const worktree = temp()
    writeFileSync(join(root, '.env'), 'TOKEN=1')
    mkdirSync(join(root, '.claude'), { recursive: true })
    writeFileSync(join(root, '.claude/settings.local.json'), '{}')
    mkdirSync(join(root, 'credentials'), { recursive: true })
    writeFileSync(join(root, 'credentials/debug.keystore'), 'key')

    const result = copyIntoWorktree(
      root,
      worktree,
      ['.env', '.claude/settings.local.json', 'credentials/'],
      new Set(),
    )

    expect(result.copied).toEqual(['.env', '.claude/settings.local.json', 'credentials/'])
    expect(readFileSync(join(worktree, '.env'), 'utf8')).toBe('TOKEN=1')
    expect(readFileSync(join(worktree, '.claude/settings.local.json'), 'utf8')).toBe('{}')
    expect(readFileSync(join(worktree, 'credentials/debug.keystore'), 'utf8')).toBe('key')
  })

  it('preserves the mode, so an executable stays executable', () => {
    const root = temp()
    const worktree = temp()
    writeFileSync(join(root, 'run.sh'), '#!/bin/sh\n')
    chmodSync(join(root, 'run.sh'), 0o755)

    copyIntoWorktree(root, worktree, ['run.sh'], new Set())

    expect(statSync(join(worktree, 'run.sh')).mode & 0o111).toBeTruthy()
  })

  it('skips a path that git already tracks in the worktree', () => {
    // Overwriting a tracked file would stamp the main checkout's uncommitted edits onto the new
    // branch — silently, and only noticed at the first diff.
    const root = temp()
    const worktree = temp()
    writeFileSync(join(root, 'config.ts'), 'main checkout version')
    writeFileSync(join(worktree, 'config.ts'), 'branch version')

    const result = copyIntoWorktree(root, worktree, ['config.ts'], new Set(['config.ts']))

    expect(result.copied).toEqual([])
    expect(result.skipped).toEqual([{ path: 'config.ts', reason: 'tracked in the worktree' }])
    expect(readFileSync(join(worktree, 'config.ts'), 'utf8')).toBe('branch version')
  })

  it('reports a path that vanished instead of failing the whole copy', () => {
    const root = temp()
    const worktree = temp()
    writeFileSync(join(root, '.env'), 'TOKEN=1')

    const result = copyIntoWorktree(root, worktree, ['.env', 'gone.txt'], new Set())

    expect(result.copied).toEqual(['.env'])
    expect(result.skipped).toEqual([{ path: 'gone.txt', reason: 'gone from the main checkout' }])
  })
})
