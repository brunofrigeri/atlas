import type { ApprovalQuestion } from '@shared/types'

/**
 * A tool call in one line.
 *
 * The transcript shows what a tool *did*, not the JSON it was handed: `Bash  pnpm test` reads at a
 * glance, `Bash {"command":"pnpm test","description":"…"}` does not. Pure, so the rules are
 * testable without starting a session.
 */

const MAX_SUMMARY = 120

function clip(text: string, max = MAX_SUMMARY): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function str(input: Record<string, unknown>, key: string): string | null {
  const value = input[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** `/Users/me/Desktop/Projects/atlas/src/main/x.ts` → `src/main/x.ts` when it is under `cwd`. */
export function relativise(path: string, cwd?: string): string {
  if (cwd && path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1)
  return path
}

export function summariseTool(
  name: string,
  input: Record<string, unknown>,
  cwd?: string,
): string {
  const path = str(input, 'file_path') ?? str(input, 'path') ?? str(input, 'notebook_path')

  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return clip(str(input, 'command') ?? '')
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'NotebookEdit':
      return path ? relativise(path, cwd) : ''
    case 'Glob':
      return clip(str(input, 'pattern') ?? '')
    case 'Grep': {
      const pattern = str(input, 'pattern') ?? ''
      const where = str(input, 'path')
      // A middle dot, not two spaces: `clip` collapses runs of whitespace, so a double-space
      // separator survives nowhere except the line of code that wrote it.
      return clip(where ? `${pattern} · in ${relativise(where, cwd)}` : pattern)
    }
    case 'WebFetch':
      return clip(str(input, 'url') ?? '')
    case 'WebSearch':
      return clip(str(input, 'query') ?? '')
    case 'Task':
    case 'Agent':
      return clip(str(input, 'description') ?? str(input, 'subagent_type') ?? '')
    case 'Skill':
      return clip(str(input, 'skill') ?? '')
    case 'TodoWrite':
      return `${Array.isArray(input.todos) ? input.todos.length : 0} items`
    case 'AskUserQuestion':
      return clip(questionsOf(input)[0]?.question ?? 'a question for you')
    default: {
      // An MCP or plugin tool: show whichever single string field it has, else nothing. Guessing
      // further would print a wall of JSON in a row that is one line tall.
      const only = Object.values(input).find((v) => typeof v === 'string' && v.length > 0)
      return typeof only === 'string' ? clip(only) : ''
    }
  }
}

/** Pulls `AskUserQuestion`'s own shape out of the opaque input, defensively. */
export function questionsOf(input: Record<string, unknown>): ApprovalQuestion[] {
  const raw = input.questions
  if (!Array.isArray(raw)) return []

  const questions: ApprovalQuestion[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const q = item as Record<string, unknown>
    const options = Array.isArray(q.options)
      ? q.options
          .filter((o): o is Record<string, unknown> => !!o && typeof o === 'object')
          .map((o) => ({
            label: typeof o.label === 'string' ? o.label : '',
            description: typeof o.description === 'string' ? o.description : '',
          }))
          .filter((o) => o.label !== '')
      : []
    if (options.length === 0) continue
    questions.push({
      header: typeof q.header === 'string' ? q.header : '',
      question: typeof q.question === 'string' ? q.question : '',
      options,
      multiSelect: q.multiSelect === true,
    })
  }
  return questions
}

/** A tool result, cut to something a transcript row can hold. */
export function clipResult(value: unknown, max = 2000): string {
  if (value === null || value === undefined) return ''
  const text =
    typeof value === 'string'
      ? value
      : (() => {
          try {
            return JSON.stringify(value)
          } catch {
            return String(value)
          }
        })()
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n… ${text.length - max} more characters`
}
