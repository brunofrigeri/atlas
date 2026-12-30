import { randomUUID } from 'node:crypto'
import {
  query,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type SlashCommand,
} from '@anthropic-ai/claude-agent-sdk'
import type {
  ApprovalAnswer,
  EffortLevel,
  ModelChoice,
  PendingApproval,
  PermissionMode,
  Session,
  TranscriptDraft,
  TranscriptEntry,
} from '@shared/types'
import { attachmentsRoot } from '../attachments'
import { bus } from '../bus'
import { readConfig } from '../project-config'
import { requireProject } from '../store/projects'
import {
  addTurnUsage,
  appendTranscript,
  setLiveContextTokens,
  findToolEntry,
  replaceTranscript,
  requireSession,
  updateSession,
} from '../store/sessions'
import { SessionContext } from '../context/session-context'
import { contextServer } from '../context/tools'
import { describeAuth, resolveSessionEnv } from './credentials'
import { allowsWithoutAsking } from '@shared/permission'
import { clipResult, questionsOf, summariseTool } from './tool-summary'

/**
 * One `SessionRunner` is one `claude` subprocess.
 *
 * The shape here follows from three facts about the SDK:
 *
 * - `query()` with a **streaming input generator** keeps the subprocess alive between turns. A
 *   string prompt would end the process after one turn, and with it the context, the cache and
 *   every tool's working state. So input goes through a queue the generator drains.
 * - `canUseTool` is awaited. An approval can therefore sit pending for as long as the human takes;
 *   the promise is parked in `pending`, and answering it resolves the call. Nothing times out.
 * - The message stream is the only source of truth for what happened. Everything the UI shows is
 *   derived from it here, in main, and written to the transcript as it arrives — not reconstructed
 *   later from the SDK's jsonl.
 */

const MAX_LIVE_SESSIONS = 8

type Emit = (sessionId: string) => void

interface QueuedMessage {
  message: SDKUserMessage
}

/** A promise-backed queue: the generator awaits it, `send` fills it. */
class InputQueue {
  private readonly items: QueuedMessage[] = []
  private waiting: ((item: QueuedMessage | null) => void) | null = null
  private closed = false

  push(item: QueuedMessage): void {
    if (this.closed) return
    if (this.waiting) {
      const resolve = this.waiting
      this.waiting = null
      resolve(item)
      return
    }
    this.items.push(item)
  }

  close(): void {
    this.closed = true
    this.waiting?.(null)
    this.waiting = null
  }

  async *drain(): AsyncGenerator<SDKUserMessage> {
    while (!this.closed) {
      const next = this.items.shift()
      if (next) {
        yield next.message
        continue
      }
      const awaited = await new Promise<QueuedMessage | null>((resolve) => {
        this.waiting = resolve
      })
      if (!awaited) return
      yield awaited.message
    }
  }
}

export class SessionRunner {
  readonly sessionId: string
  private readonly queue = new InputQueue()
  private readonly abort = new AbortController()
  private readonly pending = new Map<
    string,
    { approval: PendingApproval; resolve: (answer: ApprovalAnswer) => void }
  >()
  private stream: Query | null = null
  private pump: Promise<void> | null = null
  /** Text of the assistant turn being streamed, so a delta never hits the database. */
  private streaming = ''
  private authLabel = ''
  private context: SessionContext | null = null

  constructor(sessionId: string) {
    this.sessionId = sessionId
  }

  pendingApprovals(): PendingApproval[] {
    return [...this.pending.values()].map((entry) => entry.approval)
  }

  /**
   * The slash commands this session can actually run, asked of the subprocess itself.
   *
   * Claude Code owns this list — its own built-ins (`/status`, `/usage`, `/context`, …) plus every
   * skill, project command, plugin and MCP command it resolved in this working directory. atlas
   * must not keep a copy: a hardcoded list goes stale with each Claude Code release, and a scan of
   * `.claude/` only ever finds the half that is on disk.
   *
   * Null when the subprocess is not running — the caller falls back to the disk scan, which is all
   * that can be known before a session starts.
   */
  async supportedCommands(): Promise<SlashCommand[] | null> {
    if (!this.stream) return null
    try {
      return await this.stream.supportedCommands()
    } catch {
      // A subprocess that is shutting down answers nothing; the menu falls back rather than throws.
      return null
    }
  }

  /**
   * The models this session can run on, asked of the subprocess itself (`supportedModels()`).
   *
   * Null when nothing is running, for the same reason as `supportedCommands()`: which models exist,
   * and which effort levels each accepts, is Claude Code's answer and changes with its releases, so
   * a list kept here would go stale and offer models that no longer exist.
   */
  async supportedModels(): Promise<ModelChoice[] | null> {
    if (!this.stream) return null
    try {
      const models = await this.stream.supportedModels()
      return models.map((model) => ({
        value: model.value,
        displayName: model.displayName,
        description: model.description,
        // `supportsEffort: false` and "no levels listed" mean the same thing to a picker: nothing
        // to choose. Both collapse to an empty list rather than two states the UI must tell apart.
        efforts: model.supportsEffort ? ((model.supportedEffortLevels ?? []) as EffortLevel[]) : [],
      }))
    } catch {
      return null
    }
  }

  /**
   * Switch model and/or effort mid-session.
   *
   * Both are written to the row whether or not a subprocess is live: a session you set to Opus
   * before sending anything must start on Opus, and `start()` reads the row.
   */
  async setModel(model: string | null, effort: EffortLevel | null): Promise<void> {
    const before = requireSession(this.sessionId)
    updateSession(this.sessionId, { model, effort })
    try {
      await this.stream?.setModel(model ?? undefined)
      /*
       * Effort is a `query()` option and this SDK has no setter for it, so a change lands at the
       * next start rather than on the next turn. Saying so in the transcript is the honest thing:
       * silently keeping the old effort while the picker shows the new one is worse than a line.
       */
      if (this.stream && (effort ?? null) !== (before.effort ?? null)) {
        this.notice('info', `effort is now ${effort ?? 'the model default'}, from the next start`)
      }
    } catch (error) {
      // The row is already right, so the next start picks the change up; only this turn missed it.
      this.notice('warn', `the running session kept its model: ${String(error)}`)
    }
    bus.emit({ type: 'session.changed', sessionId: this.sessionId })
  }

  /**
   * Starts the subprocess. `resume` is passed when the session already has an SDK id, which is what
   * makes "kill mid-turn, restart, resume" the same code path as a first start.
   */
  async start(): Promise<void> {
    const session = requireSession(this.sessionId)
    const project = requireProject(session.projectId)
    const config = readConfig(project.root)

    this.context = new SessionContext(session)
    const resolved = await resolveSessionEnv(config?.env ?? {}, { cwd: project.root })
    this.authLabel = resolved.auth.label
    for (const problem of resolved.problems) {
      this.notice('warn', `${problem.key} could not be resolved: ${problem.reason}`)
    }

    const options: Options = {
      cwd: session.cwd,
      /*
       * Where dropped files live. They are kept outside the worktree on purpose (`attachments.ts`),
       * which means the agent would otherwise need an approval to read its own attachment — a
       * permission prompt for a file the human just dropped in front of it.
       *
       * One directory atlas owns and only ever writes drops into, so the grant is narrow: it adds
       * nothing the session could not already be handed by pasting a path.
       */
      additionalDirectories: [attachmentsRoot()],
      abortController: this.abort,
      // The SDK replaces the environment rather than extending it, so this must already be the
      // whole thing — `resolveSessionEnv` spreads `process.env` for exactly that reason.
      env: resolved.env,
      // The repo's own CLAUDE.md, agents, skills and hooks are the point of running in the repo.
      settingSources: ['user', 'project', 'local'],
      systemPrompt: { type: 'preset', preset: 'claude_code', append: this.appendPrompt(session) },
      mcpServers: { 'atlas-context': contextServer(this.context.target) },
      // The only way to add context to a session after it has started: the SDK ignores a changed
      // system prompt from the second request on, so a sibling's decision has to arrive here.
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [
              async () => {
                const update = this.context?.updateBlock() ?? ''
                if (!update) return { continue: true }
                return {
                  continue: true,
                  hookSpecificOutput: {
                    hookEventName: 'UserPromptSubmit' as const,
                    additionalContext: update,
                  },
                }
              },
            ],
          },
        ],
      },
      permissionMode: session.permissionMode,
      includePartialMessages: true,
      canUseTool: (name, input) => this.ask(name, input),
      // The subprocess's stderr is the only place a startup failure says anything — a bad
      // credential, a missing binary, a rejected flag. Without this the session just never speaks.
      stderr: (data) => console.error(`[claude ${this.sessionId.slice(0, 8)}]`, data.trimEnd()),
      ...(session.model ? { model: session.model } : {}),
      ...(session.effort ? { effort: session.effort } : {}),
      ...(session.role ? { agent: session.role } : {}),
      ...(session.sdkSessionId ? { resume: session.sdkSessionId } : {}),
    }

    this.stream = query({ prompt: this.queue.drain(), options })
    this.pump = this.consume(this.stream).catch((error: unknown) => {
      this.fail(error)
    })
  }

  private appendPrompt(session: Session): string {
    const lines = [
      'You are running inside atlas, a desktop workbench that gave you this worktree.',
      session.targetKind === 'project'
        ? 'This is a project session: it has no branch of its own, so prefer planning and reading over edits.'
        : 'This session owns one branch and one worktree. Work only inside it.',
    ]
    const context = this.context?.firstTurnBlock()
    if (context?.text) lines.push('', context.text)
    return lines.join('\n')
  }

  /**
   * Queue a prompt. The generator may be parked waiting for exactly this.
   *
   * `record` is what the transcript stores when that differs from what the model is sent — a
   * catch-up session's prompt carries a generated briefing in front of the question, and a
   * transcript that showed it would bury the one line the person actually typed.
   */
  send(text: string, options: { record?: string } = {}): void {
    const at = new Date().toISOString()
    const entry = appendTranscript(this.sessionId, { kind: 'user', text: options.record ?? text })
    bus.emit({ type: 'session.entry', sessionId: this.sessionId, entry })

    this.queue.push({
      message: {
        type: 'user',
        message: { role: 'user', content: text },
        parent_tool_use_id: null,
        session_id: requireSession(this.sessionId).sdkSessionId ?? '',
      } as SDKUserMessage,
    })

    this.setState('running', { at })
  }

  async interrupt(): Promise<void> {
    await this.stream?.interrupt()
    this.setState('interrupted')
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    await this.stream?.setPermissionMode(mode)
    updateSession(this.sessionId, { permissionMode: mode })
    bus.emit({ type: 'session.changed', sessionId: this.sessionId })
  }

  /** Resolves a parked `canUseTool`. Unknown ids are ignored: the session may have restarted. */
  answer(answer: ApprovalAnswer): boolean {
    const entry = this.pending.get(answer.approvalId)
    if (!entry) return false
    this.pending.delete(answer.approvalId)
    entry.resolve(answer)

    this.setState(this.pending.size > 0 ? 'awaiting_permission' : 'running')
    return true
  }

  async close(): Promise<void> {
    this.queue.close()
    this.abort.abort()
    for (const [, entry] of this.pending) {
      entry.resolve({ approvalId: '', decision: 'deny', message: 'the session was closed' })
      // And tell the screen, or the card outlives the process it was waiting for and goes on
      // offering buttons that answer nothing.
      bus.emit({
        type: 'session.approvalGone',
        sessionId: this.sessionId,
        approvalId: entry.approval.id,
      })
    }
    this.pending.clear()
    await this.pump?.catch(() => undefined)
    updateSession(this.sessionId, { state: 'closed', endedAt: new Date().toISOString() })
    bus.emit({ type: 'session.changed', sessionId: this.sessionId })
  }

  /* ------------------------------------------------------------ internals */

  private ask(
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<{ behavior: 'allow'; updatedInput?: Record<string, unknown> } | { behavior: 'deny'; message: string }> {
    const session = requireSession(this.sessionId)

    /*
     * The mode decides, before anything is drawn. Claude Code's own modes only stop *it* prompting:
     * a host that supplies `canUseTool` is asked about every tool call whatever the mode is, so
     * without this a session in `bypassPermissions` stopped at a card for every single tool — the
     * subprocess had stopped asking and atlas had started.
     *
     * Read per call, not captured at start, so switching the mode in the header takes effect on the
     * next tool rather than the next session.
     */
    if (allowsWithoutAsking(session.permissionMode, toolName)) {
      return Promise.resolve({ behavior: 'allow' as const })
    }

    const approval: PendingApproval = {
      id: randomUUID(),
      sessionId: this.sessionId,
      toolUseId: null,
      toolName,
      summary: summariseTool(toolName, input, session.cwd),
      input,
      askedAt: new Date().toISOString(),
      ...(toolName === 'AskUserQuestion' ? { questions: questionsOf(input) } : {}),
    }

    return new Promise((resolve) => {
      this.pending.set(approval.id, {
        approval,
        resolve: (answer) => {
          if (answer.decision === 'allow') {
            // `AskUserQuestion` is answered by filling in the tool's own input, which is how the
            // model receives the choice: allowing it unchanged would ask the user nothing.
            resolve(
              answer.answers
                ? { behavior: 'allow', updatedInput: { ...input, answers: answer.answers } }
                : { behavior: 'allow' },
            )
          } else {
            resolve({ behavior: 'deny', message: answer.message ?? 'denied in atlas' })
          }
        },
      })

      this.setState('awaiting_permission')
      bus.emit({ type: 'session.approval', sessionId: this.sessionId, approval })
    })
  }

  private async consume(stream: Query): Promise<void> {
    for await (const message of stream) {
      this.handle(message)
    }
    // The generator ended: the subprocess exited. Whatever state we were in, we are not live.
    const session = requireSession(this.sessionId)
    if (session.state === 'running' || session.state === 'awaiting_permission') {
      this.setState('interrupted')
    }
  }

  private handle(message: SDKMessage): void {
    switch (message.type) {
      case 'system':
        if (message.subtype === 'init') {
          // `apiKeySource` is the subprocess telling us which credential it actually picked —
          // worth recording, because it is the only confirmation that a per-project token took.
          updateSession(this.sessionId, { sdkSessionId: message.session_id })
          this.notice(
            'info',
            `${message.model} · ${this.credentialLine(message.apiKeySource)} · ${message.permissionMode}`,
          )
          bus.emit({ type: 'session.changed', sessionId: this.sessionId })
        }
        return

      case 'stream_event':
        this.handleDelta(message)
        return

      case 'assistant':
        this.handleAssistant(message)
        return

      case 'user':
        this.handleToolResults(message)
        return

      case 'result':
        this.handleResult(message)
        return

      default:
        return
    }
  }

  private handleDelta(message: Extract<SDKMessage, { type: 'stream_event' }>): void {
    const event = message.event as { type?: string; delta?: { type?: string; text?: string } }
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
      this.streaming += event.delta.text ?? ''
      // Deltas are events only. Persisting each one would write the same paragraph a hundred times.
      bus.emit({ type: 'session.delta', sessionId: this.sessionId, text: this.streaming })
    }
  }

  private handleAssistant(message: Extract<SDKMessage, { type: 'assistant' }>): void {
    const session = requireSession(this.sessionId)
    this.streaming = ''

    /*
     * The context window, as of this message. The billing totals land at `result`, which on a long
     * turn is many minutes and several approvals away — until then the session showed no usage at
     * all and read as one that had cost nothing.
     */
    const usage = message.message.usage as
      | { input_tokens?: number; cache_read_input_tokens?: number }
      | undefined
    const context = (usage?.input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0)
    if (context > 0) {
      bus.emit({
        type: 'session.usage',
        sessionId: this.sessionId,
        usage: setLiveContextTokens(this.sessionId, context),
      })
    }

    for (const block of message.message.content) {
      if (block.type === 'text' && block.text.trim()) {
        this.append({ kind: 'assistant', text: block.text })
      } else if (block.type === 'thinking' && block.thinking.trim()) {
        this.append({ kind: 'thinking', text: block.thinking })
      } else if (block.type === 'tool_use') {
        const input = (block.input ?? {}) as Record<string, unknown>
        this.append({
          kind: 'tool',
          toolUseId: block.id,
          name: block.name,
          summary: summariseTool(block.name, input, session.cwd),
          input,
          state: 'pending',
        })
      }
    }
  }

  /** A `user` message carries the tool results, which complete the rows we wrote as pending. */
  private handleToolResults(message: Extract<SDKMessage, { type: 'user' }>): void {
    const content = message.message.content
    if (typeof content === 'string') return

    for (const block of content) {
      if (block.type !== 'tool_result') continue
      const existing = findToolEntry(this.sessionId, block.tool_use_id)
      if (!existing) continue

      const updated: TranscriptEntry = {
        ...existing,
        state: block.is_error ? 'error' : 'ok',
        result: clipResult(block.content),
      }
      replaceTranscript(this.sessionId, updated)
      bus.emit({ type: 'session.entry', sessionId: this.sessionId, entry: updated })
    }
  }

  private handleResult(message: Extract<SDKMessage, { type: 'result' }>): void {
    this.streaming = ''
    const usage = message.usage as {
      input_tokens?: number
      output_tokens?: number
      cache_creation_input_tokens?: number
      cache_read_input_tokens?: number
    }

    const totals = addTurnUsage(this.sessionId, {
      inputTokens: usage.input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0,
      cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0,
      // Always the SDK's own figure: computing it from tokens would mean modelling Bedrock's
      // prices against first-party prices, and getting the bill wrong quietly (SPEC §10).
      costUsd: message.total_cost_usd ?? 0,
    })

    this.append({
      kind: 'result',
      ok: !message.is_error,
      text: message.subtype === 'success' ? message.result : message.subtype,
      costUsd: message.total_cost_usd ?? 0,
    })

    bus.emit({ type: 'session.usage', sessionId: this.sessionId, usage: totals })
    this.setState(this.pending.size > 0 ? 'awaiting_permission' : 'idle')
  }

  private fail(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    this.notice('error', message)
    updateSession(this.sessionId, { state: 'error', lastError: message })
    bus.emit({ type: 'session.changed', sessionId: this.sessionId })
  }

  private append(entry: TranscriptDraft): void {
    const written = appendTranscript(this.sessionId, entry)
    bus.emit({ type: 'session.entry', sessionId: this.sessionId, entry: written })
  }

  /**
   * What the session is authenticating with. `apiKeySource` is about Anthropic API keys only, so on
   * a cloud provider it says `none` — which is true of API keys and a lie about credentials. Where
   * it names something, it wins: it is the subprocess's own account of what it chose.
   */
  private credentialLine(apiKeySource: string): string {
    switch (apiKeySource) {
      case 'ANTHROPIC_API_KEY':
        return 'API key'
      case 'apiKeyHelper':
        return 'apiKeyHelper'
      case 'oauth':
      case '/login managed key':
        return 'this machine’s sign-in'
      case 'none':
        return this.authLabel || 'no credential'
      default:
        return apiKeySource
    }
  }

  private notice(level: 'info' | 'warn' | 'error', text: string): void {
    this.append({ kind: 'notice', level, text })
  }

  private setState(state: Session['state'], opts: { at?: string } = {}): void {
    void opts
    updateSession(this.sessionId, { state })
    bus.emit({ type: 'session.changed', sessionId: this.sessionId })
  }
}

/* ------------------------------------------------------------- registry */

const runners = new Map<string, SessionRunner>()

export function getRunner(sessionId: string): SessionRunner | null {
  return runners.get(sessionId) ?? null
}

export function liveRunnerCount(): number {
  return runners.size
}

export async function startRunner(sessionId: string): Promise<SessionRunner> {
  const existing = runners.get(sessionId)
  if (existing) return existing

  if (runners.size >= MAX_LIVE_SESSIONS) {
    throw new Error(
      `${MAX_LIVE_SESSIONS} sessions are already live. Close one before starting another — each is a real process with a real context.`,
    )
  }

  const runner = new SessionRunner(sessionId)
  runners.set(sessionId, runner)
  try {
    await runner.start()
  } catch (error) {
    runners.delete(sessionId)
    throw error
  }
  return runner
}

export async function stopRunner(sessionId: string): Promise<void> {
  const runner = runners.get(sessionId)
  if (!runner) return
  runners.delete(sessionId)
  await runner.close()
}

export async function stopAllRunners(): Promise<void> {
  await Promise.all([...runners.keys()].map((id) => stopRunner(id)))
}

/**
 * Answers an approval without being told which session it belongs to. The id is a uuid minted here,
 * so exactly one runner can hold it; asking the renderer to also send the session id would be one
 * more thing it could get wrong.
 */
export function answerApproval(answer: ApprovalAnswer): boolean {
  for (const runner of runners.values()) {
    if (runner.answer(answer)) return true
  }
  return false
}

/** Every pending approval across every live session — the `N pending` popover (SPEC §3). */
export function allPendingApprovals(): PendingApproval[] {
  return [...runners.values()].flatMap((runner) => runner.pendingApprovals())
}

export function pendingCount(sessionId: string): number {
  return runners.get(sessionId)?.pendingApprovals().length ?? 0
}
