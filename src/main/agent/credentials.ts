import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { expandHome } from '../project-config'

/**
 * Per-project credentials for the `claude` subprocess a session runs in.
 *
 * atlas never calls the model API itself: every session is one `claude` process with its own `cwd`
 * and its own environment, so "a different token depending on the project" is just a different
 * `env` on the spawn. What the process then *does* with that environment is Claude Code's
 * documented authentication precedence, which this module mirrors in `describeAuth` so the UI can
 * say which credential a project will use before a session spends anything:
 *
 *   1. cloud provider        CLAUDE_CODE_USE_BEDROCK / _VERTEX / _FOUNDRY (+ that cloud's own creds)
 *   2. ANTHROPIC_AUTH_TOKEN  Authorization: Bearer — gateways, Bedrock proxies, short-lived tokens
 *   3. ANTHROPIC_API_KEY     x-api-key — a Console key
 *   4. apiKeyHelper          a script in Claude Code's own settings (see the note below)
 *   5. CLAUDE_CODE_OAUTH_TOKEN  `claude setup-token`, for unattended runs
 *   6. Anthropic profile / federation (ANTHROPIC_PROFILE, ant auth login)
 *   7. the machine's own `/login`
 *
 * Two rules this file exists to enforce:
 *
 * - **Values never live in `config.json`.** `project-config.ts` refuses literal secrets; every value
 *   indirects through `${env:NAME}`, `${file:path}` or `${cmd:…}`, and is resolved here, in main, at
 *   session start. Nothing resolved here is ever written to SQLite or sent to the renderer.
 * - **The environment is spread, not replaced.** The Agent SDK's `env` option replaces the
 *   subprocess environment wholesale, so a project that sets one variable would otherwise lose
 *   `PATH` and every credential it did not set.
 *
 * One thing outside our control, worth knowing: with `settingSources` loading a repo's own
 * `.claude/settings.json`, that file's `env` block can override what we pass. That is Claude Code's
 * behaviour, not a bug here — a repo that pins its own model or endpoint wins, which is usually what
 * the repo wanted.
 */

const run = promisify(execFile)

export type AuthKind =
  | 'bedrock'
  | 'vertex'
  | 'foundry'
  | 'auth-token'
  | 'api-key'
  | 'oauth-token'
  | 'profile'
  | 'inherited'

export interface AuthDescription {
  kind: AuthKind
  /** One line for the UI. Names the mechanism and, where it is not a secret, the selector. */
  label: string
}

export interface ResolvedEnv {
  /** Ready to spread into the SDK's `env`. Contains secrets — never log, never persist, never IPC. */
  env: Record<string, string>
  auth: AuthDescription
  /** Variables that could not be resolved, by name and reason. The session may still start. */
  problems: { key: string; reason: string }[]
}

/** How long a `${cmd:…}` result is reused before the command runs again. */
const CMD_TTL_MS = 5 * 60 * 1000

interface CachedToken {
  value: string
  at: number
}
const cmdCache = new Map<string, CachedToken>()

export function clearCredentialCache(): void {
  cmdCache.clear()
}

export type CommandRunner = (command: string, cwd: string) => Promise<string>

/**
 * `${cmd:…}` is atlas's `apiKeyHelper`: a command that prints a token on stdout. It runs through
 * the shell on purpose — the scripts people already have are shell one-liners (`aws sso ...`,
 * `cat ~/.config/…`, `op read op://…`) — and only ever from a value the engineer typed into their
 * own project's config.
 */
const defaultRunner: CommandRunner = async (command, cwd) => {
  const { stdout } = await run('/bin/sh', ['-c', command], {
    cwd,
    timeout: 20_000,
    maxBuffer: 1024 * 1024,
    // A login helper that opens a browser would hang a session start forever.
    env: { ...process.env, CLAUDE_CODE_NONINTERACTIVE: '1' },
  })
  return stdout
}

/**
 * Resolves one `config.json` value. A bare string is taken literally (that is how
 * `CLAUDE_CODE_USE_BEDROCK=1` and model pins are written); the three placeholder forms indirect.
 */
export async function resolveValue(
  raw: string,
  opts: { cwd: string; runner?: CommandRunner },
): Promise<string> {
  const match = /^\$\{(env|file|cmd):([\s\S]+)\}$/.exec(raw.trim())
  if (!match) return raw

  const [, kind, argument] = match
  const arg = (argument ?? '').trim()

  if (kind === 'env') {
    const value = process.env[arg]
    if (value === undefined || value === '') throw new Error(`${arg} is not set in the environment`)
    return value
  }

  if (kind === 'file') {
    const path = expandHome(arg)
    if (!existsSync(path)) throw new Error(`${path} does not exist`)
    // Trimmed: a token file written by `echo` ends in a newline, and a newline in a header value is
    // rejected by fetch with an error that names neither the variable nor the file.
    const value = readFileSync(path, 'utf8').trim()
    if (!value) throw new Error(`${path} is empty`)
    return value
  }

  const cached = cmdCache.get(arg)
  if (cached && Date.now() - cached.at < CMD_TTL_MS) return cached.value

  const runner = opts.runner ?? defaultRunner
  const out = (await runner(arg, opts.cwd)).trim()
  if (!out) throw new Error(`\`${arg}\` printed nothing`)
  cmdCache.set(arg, { value: out, at: Date.now() })
  return out
}

/**
 * Builds the environment for one session: `process.env`, then the project's own values resolved on
 * top. A value that fails to resolve is reported and left unset rather than set to an empty string —
 * an empty `ANTHROPIC_API_KEY` is worse than an absent one, because it still outranks the sign-in
 * it would otherwise fall back to.
 */
export async function resolveSessionEnv(
  projectEnv: Record<string, string>,
  opts: { cwd: string; runner?: CommandRunner },
): Promise<ResolvedEnv> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }

  const problems: { key: string; reason: string }[] = []
  for (const [key, raw] of Object.entries(projectEnv)) {
    try {
      env[key] = await resolveValue(raw, opts)
    } catch (error) {
      delete env[key]
      problems.push({ key, reason: (error as Error).message })
    }
  }

  return { env, auth: describeAuth(env), problems }
}

/** Which credential the subprocess will actually use, by name only. Never reads a secret's value. */
export function describeAuth(env: Record<string, string | undefined>): AuthDescription {
  const set = (key: string) => typeof env[key] === 'string' && env[key] !== ''

  if (set('CLAUDE_CODE_USE_BEDROCK')) {
    const where = env.AWS_PROFILE
      ? `AWS profile ${env.AWS_PROFILE}`
      : env.AWS_BEARER_TOKEN_BEDROCK
        ? 'a Bedrock bearer token'
        : 'the ambient AWS credentials'
    return { kind: 'bedrock', label: `Amazon Bedrock — ${where}` }
  }
  if (set('CLAUDE_CODE_USE_VERTEX')) {
    return { kind: 'vertex', label: `Vertex AI — project ${env.ANTHROPIC_VERTEX_PROJECT_ID ?? '?'}` }
  }
  if (set('CLAUDE_CODE_USE_FOUNDRY')) return { kind: 'foundry', label: 'Microsoft Foundry' }

  if (set('ANTHROPIC_AUTH_TOKEN')) {
    const base = env.ANTHROPIC_BASE_URL
    return {
      kind: 'auth-token',
      label: base ? `Bearer token → ${base}` : 'Bearer token (ANTHROPIC_AUTH_TOKEN)',
    }
  }
  if (set('ANTHROPIC_API_KEY')) return { kind: 'api-key', label: 'API key (ANTHROPIC_API_KEY)' }
  if (set('CLAUDE_CODE_OAUTH_TOKEN')) {
    return { kind: 'oauth-token', label: 'Long-lived OAuth token (claude setup-token)' }
  }
  if (set('ANTHROPIC_PROFILE')) {
    return { kind: 'profile', label: `Anthropic profile ${env.ANTHROPIC_PROFILE}` }
  }

  return {
    kind: 'inherited',
    label: env.CLAUDE_CONFIG_DIR
      ? `This machine's sign-in (${env.CLAUDE_CONFIG_DIR})`
      : "This machine's `claude` sign-in",
  }
}
