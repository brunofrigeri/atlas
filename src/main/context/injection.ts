import type { ContextDoc, ContextInjection, ContextScope } from '@shared/types'
import { readAllDocs, readDocById, SCOPE_TESTS } from './docs'

/**
 * What a session is given, and when (SPEC §8).
 *
 * Two deliveries, for one hard reason: **the SDK ignores system-prompt changes after the first
 * request.** So the first turn carries the documents in the system prompt, and everything that
 * changes afterwards arrives through the `UserPromptSubmit` hook's `additionalContext`. A session
 * that only did the first would never learn what a sibling discovered while it was working.
 */

/** Documents a session is entitled to, before the picker adds anything. */
export function selectDocs(
  docs: ContextDoc[],
  target: { ticketKey?: string | null; subProjectSlug?: string | null },
): ContextDoc[] {
  const selected: ContextDoc[] = []

  const project = docs.find((doc) => doc.scope === 'project')
  if (project) selected.push(project)

  if (target.subProjectSlug) {
    const sub = docs.find(
      (doc) => doc.scope === 'subproject' && doc.id.endsWith(`/${target.subProjectSlug}.md`),
    )
    if (sub) selected.push(sub)
  }

  if (target.ticketKey) {
    const ticket = docs.find(
      (doc) => doc.scope === 'ticket' && doc.id.endsWith(`/${target.ticketKey}.md`),
    )
    if (ticket) selected.push(ticket)
  }

  // A topic with no `appliesTo` is about a subject in general and goes to everyone; one that names
  // tickets or sub-projects goes only to those. Without that distinction every topic a project ever
  // accumulates would be loaded into every session.
  for (const doc of docs) {
    if (doc.scope !== 'topic') continue
    if (doc.appliesTo.length === 0 || matches(doc.appliesTo, target)) selected.push(doc)
  }

  return selected
}

function matches(
  appliesTo: string[],
  target: { ticketKey?: string | null; subProjectSlug?: string | null },
): boolean {
  return appliesTo.some(
    (entry) => entry === target.ticketKey || entry === target.subProjectSlug,
  )
}

export interface ExtraSource {
  /** `<project name>` when the source comes from another project (read-only text, SPEC §8). */
  origin?: string
  doc: ContextDoc
}

/**
 * The context block for the system prompt. Every document is labelled with its scope and when it was
 * last written, because a session that cannot tell a decision from last month from one from ten
 * minutes ago will treat them as equally settled.
 */
export function renderContextBlock(docs: ContextDoc[], extras: ExtraSource[] = []): string {
  if (docs.length === 0 && extras.length === 0) return ''

  const parts = ['# Project context', '', 'Written by you and your siblings in earlier sessions.', '']
  for (const doc of docs) {
    parts.push(heading(doc), '', doc.body, '')
  }
  for (const extra of extras) {
    // Cross-project sources are text, never `additionalDirectories`: the session must not be able
    // to edit another project's repo because someone ticked a box to read one of its documents.
    parts.push(
      `${heading(extra.doc)} — from ${extra.origin ?? 'another project'}, read-only`,
      '',
      extra.doc.body,
      '',
    )
  }
  return parts.join('\n').trimEnd()
}

function heading(doc: ContextDoc): string {
  const when = doc.updatedAt ? ` · updated ${doc.updatedAt.slice(0, 10)}` : ''
  return `## [${doc.scope}] ${doc.title || doc.id}${when}`
}

/**
 * The routing rules, handed to the session so it can decide where to write. This is the whole of
 * atlas's instruction to the model about context, and it is deliberately four lines and a rule:
 * anything longer gets skimmed.
 */
export function renderRoutingRules(scopes: ContextScope[] = ['ticket', 'subproject', 'project', 'topic']): string {
  const lines = [
    '# Writing context',
    '',
    'Use `context_write` when you learn something another session would need. Choose the scope by its test:',
    '',
  ]
  for (const scope of scopes) {
    lines.push(`- **${scope}** — ${SCOPE_TESTS[scope]}`)
  }
  lines.push(
    '',
    'Writes to `ticket` and `subproject` land immediately. Writes to `project` and `topic` become a',
    'proposal for the engineer to accept, so say plainly what you are proposing and why.',
    '',
    'Write a decision and its reason, not a narration of what you did. One paragraph beats a page:',
    'everything here is loaded into every session that comes after you.',
  )
  return lines.join('\n')
}

/** The inspector's account of what a turn was given. */
export function describeInjection(docs: ContextDoc[], extras: ExtraSource[] = []): ContextInjection {
  const all = [...docs, ...extras.map((extra) => extra.doc)]
  return {
    sources: all.map((doc) => ({
      id: doc.id,
      scope: doc.scope,
      title: doc.title || doc.id,
      size: doc.body.length,
    })),
    totalChars: all.reduce((total, doc) => total + doc.body.length, 0),
  }
}

/**
 * What changed since a session last saw its context — the payload for `UserPromptSubmit`.
 *
 * Per document, against the `updatedAt` the session was actually shown, rather than against one
 * "last seen" clock. A single clock loses a sibling's write that lands in the same millisecond as
 * the turn that preceded it — `updatedAt > since` is false for an equal timestamp, and the document
 * is then never delivered at all. Comparing per document also means a write is delivered exactly
 * once without any dependence on clock resolution.
 *
 * Compared by `updatedAt`, not by a diff: these documents are append-only in practice, and the
 * session needs to be told *that* a sibling wrote something and what it says, not which bytes moved.
 */
export function changedSince(
  root: string,
  seen: Map<string, string>,
  target: { ticketKey?: string | null; subProjectSlug?: string | null },
): ContextDoc[] {
  return selectDocs(readAllDocs(root), target).filter(
    (doc) => seen.get(doc.id) !== doc.updatedAt,
  )
}

export function renderUpdateBlock(docs: ContextDoc[]): string {
  if (docs.length === 0) return ''
  const parts = [
    '# Context updated while you were working',
    '',
    'A sibling session wrote this after your turn started. Take it as current.',
    '',
  ]
  for (const doc of docs) parts.push(heading(doc), '', doc.body, '')
  return parts.join('\n').trimEnd()
}

/** Cross-project extras, resolved by `<projectRoot>::<docId>` pairs from the picker. */
export function resolveExtras(
  pairs: { projectId: string; projectName: string; root: string; docId: string }[],
): ExtraSource[] {
  const extras: ExtraSource[] = []
  for (const pair of pairs) {
    const doc = readDocById(pair.root, pair.docId)
    if (doc) extras.push({ origin: pair.projectName, doc })
  }
  return extras
}
