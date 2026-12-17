import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  clearCredentialCache,
  describeAuth,
  resolveSessionEnv,
  resolveValue,
} from '../src/main/agent/credentials'
import { looksLikeLiteralSecret } from '../src/main/project-config'

const cwd = process.cwd()

describe('resolveValue', () => {
  beforeEach(() => clearCredentialCache())
  afterEach(() => {
    delete process.env.ATLAS_TEST_TOKEN
  })

  it('passes a plain value through', async () => {
    expect(await resolveValue('1', { cwd })).toBe('1')
    expect(await resolveValue('us.anthropic.claude-opus-5', { cwd })).toBe(
      'us.anthropic.claude-opus-5',
    )
  })

  it('reads ${env:NAME}', async () => {
    process.env.ATLAS_TEST_TOKEN = 'from-env'
    expect(await resolveValue('${env:ATLAS_TEST_TOKEN}', { cwd })).toBe('from-env')
  })

  it('names the variable when ${env:NAME} is unset', async () => {
    await expect(resolveValue('${env:ATLAS_TEST_TOKEN}', { cwd })).rejects.toThrow(
      /ATLAS_TEST_TOKEN is not set/,
    )
  })

  it('reads ${file:…} and trims the trailing newline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'atlas-cred-'))
    const file = join(dir, 'token')
    writeFileSync(file, 'sk-from-file\n')
    expect(await resolveValue(`\${file:${file}}`, { cwd })).toBe('sk-from-file')
  })

  it('names the path when ${file:…} is missing', async () => {
    await expect(resolveValue('${file:/nope/atlas-token}', { cwd })).rejects.toThrow(/does not exist/)
  })

  it('runs ${cmd:…} once and reuses the result', async () => {
    let calls = 0
    const runner = async () => {
      calls += 1
      return `token-${calls}\n`
    }
    expect(await resolveValue('${cmd:print-token}', { cwd, runner })).toBe('token-1')
    expect(await resolveValue('${cmd:print-token}', { cwd, runner })).toBe('token-1')
    expect(calls).toBe(1)
  })

  it('refuses a ${cmd:…} that prints nothing', async () => {
    await expect(resolveValue('${cmd:silent}', { cwd, runner: async () => '  \n' })).rejects.toThrow(
      /printed nothing/,
    )
  })
})

describe('resolveSessionEnv', () => {
  beforeEach(() => clearCredentialCache())

  it('spreads process.env rather than replacing it', async () => {
    const { env } = await resolveSessionEnv({ FOO: 'bar' }, { cwd })
    expect(env.PATH).toBe(process.env.PATH)
    expect(env.FOO).toBe('bar')
  })

  it('leaves a failed variable unset and reports why', async () => {
    const { env, problems } = await resolveSessionEnv(
      { ANTHROPIC_API_KEY: '${env:ATLAS_DEFINITELY_UNSET}' },
      { cwd },
    )
    // Unset, not empty: an empty key still outranks the sign-in it would fall back to.
    expect('ANTHROPIC_API_KEY' in env).toBe(false)
    expect(problems).toEqual([
      { key: 'ANTHROPIC_API_KEY', reason: 'ATLAS_DEFINITELY_UNSET is not set in the environment' },
    ])
  })
})

describe('describeAuth', () => {
  it('follows Claude Code precedence: Bedrock outranks a token', () => {
    const auth = describeAuth({
      CLAUDE_CODE_USE_BEDROCK: '1',
      AWS_PROFILE: 'sxsw',
      ANTHROPIC_AUTH_TOKEN: 'ignored',
    })
    expect(auth.kind).toBe('bedrock')
    expect(auth.label).toBe('Amazon Bedrock — AWS profile sxsw')
  })

  it('ranks a bearer token above an API key', () => {
    expect(describeAuth({ ANTHROPIC_AUTH_TOKEN: 't', ANTHROPIC_API_KEY: 'k' }).kind).toBe(
      'auth-token',
    )
  })

  it('falls back to the machine sign-in', () => {
    expect(describeAuth({}).kind).toBe('inherited')
  })

  it('never puts a secret in the label', () => {
    const label = describeAuth({ ANTHROPIC_API_KEY: 'sk-ant-supersecret' }).label
    expect(label).not.toContain('supersecret')
  })
})

describe('looksLikeLiteralSecret', () => {
  it('accepts every indirection form', () => {
    expect(looksLikeLiteralSecret('${env:ANTHROPIC_API_KEY}')).toBe(false)
    expect(looksLikeLiteralSecret('${file:~/.claude/chronos-bedrock-token}')).toBe(false)
    expect(looksLikeLiteralSecret('${cmd:node scripts/claude-bedrock-env.mjs --print-token}')).toBe(
      false,
    )
  })

  it('still refuses a pasted key', () => {
    expect(looksLikeLiteralSecret('sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA')).toBe(true)
  })
})
