import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { execa } from 'execa'
import { app } from 'electron'
import type { Diagnostic } from '@shared/types'
import { resolveSessionEnv } from './agent/credentials'
import { DB_PATH, getSchemaVersion } from './db'
import * as gh from './gh'
import { readConfig } from './project-config'
import { listProjectSummaries } from './store/projects'

/**
 * The preflight behind the error states (M5).
 *
 * Every row answers one question that, when the answer is wrong, produces a failure somewhere far
 * away from its cause: a session that dies on start, a PR queue that is permanently empty, a
 * worktree command that fails on a git that is too old. Each row therefore carries the *fix*, not
 * just the verdict — a diagnostic that only says "missing" leaves the reader exactly where they
 * were.
 *
 * Nothing here prints a credential. The credential rows name the mechanism, which is the same rule
 * the chat header follows.
 */

export async function runDiagnostics(): Promise<Diagnostic[]> {
  const rows: Diagnostic[] = []

  rows.push({
    id: 'db',
    label: 'Database',
    status: getSchemaVersion() > 0 ? 'ok' : 'error',
    detail: `${DB_PATH} · schema ${getSchemaVersion()}`,
    fix:
      getSchemaVersion() > 0
        ? null
        : 'No migration has run. Quit and reopen; if it persists, the file may be from a newer build.',
  })

  rows.push(sdkRow())
  rows.push(await gitRow())

  // Per project: credentials and `gh`. Both are per project by design — a different token per
  // project is the whole point of the `env` block (SPEC §5).
  for (const project of listProjectSummaries()) {
    rows.push(await credentialRow(project.id, project.name, project.root))
    rows.push(await ghRow(project.name, project.root))
  }

  return rows
}

/**
 * The SDK is a library here, not a binary on `PATH` — but it ships the `claude` executable it
 * spawns, and a half-installed `node_modules` is the one way that goes missing.
 */
function sdkRow(): Diagnostic {
  // Several places it can legitimately live: inside the asar in a packaged app (Electron mounts it
  // transparently, so `existsSync` works), unpacked next to it if it ever gains a native binary,
  // and `node_modules` in development. Checking one of them and reporting "missing" for the other
  // two would be a diagnostic that lies in exactly the build people ship.
  const candidates = [
    join(app.getAppPath(), 'node_modules'),
    join(process.resourcesPath ?? '', 'app.asar.unpacked', 'node_modules'),
    join(process.cwd(), 'node_modules'),
  ]
  const pkg = candidates
    .map((base) => join(base, '@anthropic-ai', 'claude-agent-sdk', 'package.json'))
    .find((path) => existsSync(path))

  if (!pkg) {
    return {
      id: 'sdk',
      label: 'Claude Agent SDK',
      status: 'error',
      detail: `not found in ${candidates.join(', ')}`,
      fix: 'Run `pnpm install`. Sessions cannot start without it; everything else still works.',
    }
  }
  let version = 'unknown'
  try {
    version = (JSON.parse(readFileSync(pkg, 'utf8')) as { version?: string }).version ?? 'unknown'
  } catch {
    /* an unreadable package.json is still an installed SDK */
  }
  return { id: 'sdk', label: 'Claude Agent SDK', status: 'ok', detail: version, fix: null }
}

async function gitRow(): Promise<Diagnostic> {
  try {
    const { stdout, exitCode } = await execa('git', ['--version'], { reject: false })
    if (exitCode !== 0) throw new Error(stdout)
    return { id: 'git', label: 'git', status: 'ok', detail: stdout.trim(), fix: null }
  } catch {
    return {
      id: 'git',
      label: 'git',
      status: 'error',
      detail: 'not on PATH',
      fix: 'Install the Xcode command line tools: `xcode-select --install`.',
    }
  }
}

/**
 * Which credential a project's sessions would use, by mechanism only, plus anything in its `env`
 * that did not resolve.
 *
 * This runs the project's `${cmd:…}` helpers, which is the point: a token helper that has expired
 * answers here, on a screen someone opened deliberately, rather than on the first turn of a session
 * they were about to pay for.
 */
async function credentialRow(
  projectId: string,
  name: string,
  root: string,
): Promise<Diagnostic> {
  try {
    const config = readConfig(root)
    const resolved = await resolveSessionEnv(config?.env ?? {}, { cwd: root })
    if (resolved.problems.length > 0) {
      return {
        id: `credentials:${projectId}`,
        label: `Credentials — ${name}`,
        status: 'warn',
        detail: resolved.problems.map((problem) => `${problem.key}: ${problem.reason}`).join('; '),
        fix: 'Fix the `env` entries in `.atlas/config.json`. A session will still start, using whatever is inherited.',
      }
    }
    const inherited = resolved.auth.kind === 'inherited'
    return {
      id: `credentials:${projectId}`,
      label: `Credentials — ${name}`,
      // Inherited is not a problem, but it is worth naming: it means this project is using whatever
      // the shell that launched atlas had, which is not reproducible from the project's own config.
      status: inherited ? 'warn' : 'ok',
      detail: resolved.auth.label,
      fix: inherited
        ? 'Nothing is set per project, so sessions use the environment atlas was launched with. Set `env` in `.atlas/config.json` to pin it.'
        : null,
    }
  } catch (error) {
    return {
      id: `credentials:${projectId}`,
      label: `Credentials — ${name}`,
      status: 'error',
      detail: error instanceof Error ? error.message : String(error),
      fix: 'Check `.atlas/config.json` — it exists but could not be read.',
    }
  }
}

async function ghRow(name: string, root: string): Promise<Diagnostic> {
  const available = await gh.isAvailable(root)
  return {
    id: `gh:${name}`,
    label: `GitHub CLI — ${name}`,
    // A warning, never an error: pull requests degrade to `unavailable` and nothing else cares.
    status: available ? 'ok' : 'warn',
    detail: available ? 'installed and signed in' : 'not installed, or not signed in',
    fix: available
      ? null
      : 'Install `gh` and run `gh auth login`. Without it the review queue reads `unavailable`; everything else works.',
  }
}
