import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import type { ContextDoc, ContextScope } from '@shared/types'
import { ATLAS_DIR } from '../project-config'

/**
 * Context documents on disk (SPEC §8). **Files are the truth; SQLite is the index.** This module is
 * the only one that reads or writes them, and it never consults the database — the index is built
 * *from* here, never the other way round, so a document someone edits in their editor is as real as
 * one a session wrote.
 *
 * Layout under `<repo>/.atlas/`:
 *
 *   contexts/project.md              one per project
 *   contexts/subprojects/<slug>.md   one per sub-project
 *   contexts/tickets/<KEY>.md        one per sub-ticket
 *   contexts/topics/<slug>.md        subject-based, belonging to no node
 */

export const CONTEXTS_DIR = 'contexts'

/** The one-line test for each scope, given to every session in its system prompt (SPEC §8). */
export const SCOPE_TESTS: Record<ContextScope, string> = {
  ticket: 'true only while I build this sub-ticket',
  subproject: 'a sibling sub-ticket must know',
  project: 'true for the repo regardless of what we build',
  topic: 'true about a subject, and outlives this project',
}

/** Writes to these scopes need a human to accept them first (SPEC §8). */
export const PROPOSAL_SCOPES: ContextScope[] = ['project', 'topic']

export function needsProposal(scope: ContextScope): boolean {
  return PROPOSAL_SCOPES.includes(scope)
}

/**
 * `My Agenda, v2!` → `my-agenda-v2`. A slug is a filename, so it must survive a round trip through
 * one: no spaces, no punctuation, no leading or trailing dashes.
 */
export function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return slug || 'untitled'
}

export function docPath(root: string, scope: ContextScope, key: string): string {
  const base = join(root, ATLAS_DIR, CONTEXTS_DIR)
  switch (scope) {
    case 'project':
      return join(base, 'project.md')
    case 'subproject':
      return join(base, 'subprojects', `${slugify(key)}.md`)
    case 'ticket':
      // A ticket key is already a filename-safe identifier (SCHED-5203) and is what an engineer
      // greps for, so it keeps its case rather than being slugged into obscurity.
      return join(base, 'tickets', `${key}.md`)
    case 'topic':
      return join(base, 'topics', `${slugify(key)}.md`)
  }
}

/** `contexts/tickets/SCHED-5203.md` — the id the index and the renderer use. */
export function docId(root: string, path: string): string {
  // `relative`, not a prefix slice: `join(root, ATLAS_DIR, '')` has no trailing separator, so
  // slicing by its length left every id starting with a slash — and `readDocById` then joined a
  // path that only worked by accident.
  const id = relative(join(root, ATLAS_DIR), path)
  return id.split(sep).join('/')
}

/* ------------------------------------------------------------ frontmatter */

const FRONTMATTER_KEYS = ['id', 'scope', 'title', 'tags', 'links', 'appliesTo', 'updatedAt', 'updatedBy'] as const

/**
 * Markdown with YAML frontmatter, parsed and written by hand.
 *
 * Deliberately not a YAML library: these eight keys are strings and flat string lists, and a parser
 * that accepted anchors, nested maps and multi-line scalars would have to decide what to do with
 * them — which is: ignore them. What this does do is survive a file a human edited badly, because
 * a malformed document must still be readable rather than disappearing from the index.
 */
export function parseDoc(text: string, fallback: { id: string; scope: ContextScope }): ContextDoc {
  const { frontmatter, body } = split(text)

  const scope = frontmatter.scope
  return {
    id: frontmatter.id || fallback.id,
    scope: isScope(scope) ? scope : fallback.scope,
    title: frontmatter.title ?? '',
    tags: list(frontmatter.tags),
    links: list(frontmatter.links),
    appliesTo: list(frontmatter.appliesTo),
    updatedAt: frontmatter.updatedAt ?? '',
    updatedBy: frontmatter.updatedBy ?? '',
    body,
  }
}

export function serialiseDoc(doc: ContextDoc): string {
  const lines = ['---']
  lines.push(`id: ${doc.id}`)
  lines.push(`scope: ${doc.scope}`)
  lines.push(`title: ${quote(doc.title)}`)
  if (doc.tags.length) lines.push(`tags: [${doc.tags.map(quote).join(', ')}]`)
  if (doc.links.length) lines.push(`links: [${doc.links.map(quote).join(', ')}]`)
  if (doc.appliesTo.length) lines.push(`appliesTo: [${doc.appliesTo.map(quote).join(', ')}]`)
  lines.push(`updatedAt: ${doc.updatedAt}`)
  lines.push(`updatedBy: ${quote(doc.updatedBy)}`)
  lines.push('---', '')
  return `${lines.join('\n')}${doc.body.replace(/\s*$/, '')}\n`
}

function quote(value: string): string {
  // Quoted only when it has to be: `title: My Agenda` reads better than `title: "My Agenda"`, and
  // these files are meant to be edited by hand.
  return /^[\w][\w .,'()/-]*$/.test(value) ? value : JSON.stringify(value)
}

function split(text: string): { frontmatter: Record<string, string>; body: string } {
  if (!text.startsWith('---')) return { frontmatter: {}, body: text.trim() }
  const end = text.indexOf('\n---', 3)
  if (end === -1) return { frontmatter: {}, body: text.trim() }

  const frontmatter: Record<string, string> = {}
  for (const line of text.slice(3, end).split('\n')) {
    const match = /^([a-zA-Z]+):\s*(.*)$/.exec(line)
    if (!match) continue
    const [, key, raw] = match
    if (!key || raw === undefined) continue
    if ((FRONTMATTER_KEYS as readonly string[]).includes(key)) frontmatter[key] = raw.trim()
  }

  const bodyStart = text.indexOf('\n', end + 1)
  return { frontmatter, body: bodyStart === -1 ? '' : text.slice(bodyStart + 1).trim() }
}

/** `[a, "b c"]` or `a, b` — both forms appear once a human has edited the file. */
function list(raw: string | undefined): string[] {
  if (!raw) return []
  const inner = raw.trim().replace(/^\[|\]$/g, '')
  return inner
    .split(',')
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean)
}

function isScope(value: string | undefined): value is ContextScope {
  return value === 'project' || value === 'subproject' || value === 'ticket' || value === 'topic'
}

/* ---------------------------------------------------------------- reading */

export function readDoc(root: string, scope: ContextScope, key: string): ContextDoc | null {
  const path = docPath(root, scope, key)
  if (!existsSync(path)) return null
  try {
    return parseDoc(readFileSync(path, 'utf8'), { id: docId(root, path), scope })
  } catch {
    return null
  }
}

export function readDocById(root: string, id: string): ContextDoc | null {
  const path = join(root, ATLAS_DIR, id)
  if (!existsSync(path)) return null
  try {
    return parseDoc(readFileSync(path, 'utf8'), { id, scope: scopeOfId(id) })
  } catch {
    return null
  }
}

/** The scope a path implies, for a file whose frontmatter has lost or never had one. */
export function scopeOfId(id: string): ContextScope {
  if (id.includes('/subprojects/')) return 'subproject'
  if (id.includes('/tickets/')) return 'ticket'
  if (id.includes('/topics/')) return 'topic'
  return 'project'
}

/** Every context document in a project, read from disk. The index is built from exactly this. */
export function readAllDocs(root: string): ContextDoc[] {
  const base = join(root, ATLAS_DIR, CONTEXTS_DIR)
  if (!existsSync(base)) return []

  const docs: ContextDoc[] = []
  for (const path of walk(base)) {
    if (!path.endsWith('.md')) continue
    const id = docId(root, path)
    try {
      docs.push(parseDoc(readFileSync(path, 'utf8'), { id, scope: scopeOfId(id) }))
    } catch {
      // A file that cannot be read is skipped, not fatal: one bad document must not empty the
      // index for a whole project.
    }
  }
  return docs.sort((a, b) => a.id.localeCompare(b.id))
}

function walk(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(path))
    else out.push(path)
  }
  return out
}

/* ---------------------------------------------------------------- writing */

/**
 * Appends to a document, creating it when it does not exist yet. Append, not replace: a sub-project
 * document is the running record of what its sub-tickets learned, and a session that rewrote it
 * would silently drop what a sibling wrote while it was working.
 */
export function appendToDoc(
  root: string,
  scope: ContextScope,
  key: string,
  input: { title?: string; body: string; by: string; tags?: string[]; appliesTo?: string[] },
): ContextDoc {
  const path = docPath(root, scope, key)
  const existing = readDoc(root, scope, key)

  const doc: ContextDoc = {
    id: docId(root, path),
    scope,
    title: input.title ?? existing?.title ?? key,
    tags: unique([...(existing?.tags ?? []), ...(input.tags ?? [])]),
    links: existing?.links ?? [],
    appliesTo: unique([...(existing?.appliesTo ?? []), ...(input.appliesTo ?? [])]),
    updatedAt: new Date().toISOString(),
    updatedBy: input.by,
    body: existing?.body ? `${existing.body}\n\n${input.body.trim()}` : input.body.trim(),
  }

  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, serialiseDoc(doc), 'utf8')
  return doc
}

/** Replaces a document wholesale. Used by the editor in the document reader, never by a session. */
export function writeDoc(root: string, doc: ContextDoc): ContextDoc {
  const path = join(root, ATLAS_DIR, doc.id)
  const updated = { ...doc, updatedAt: new Date().toISOString() }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, serialiseDoc(updated), 'utf8')
  return updated
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))]
}

/** `contexts/topics/festival-time.md` → `festival-time`, for a heading. */
export function keyOfId(id: string): string {
  return basename(id, '.md')
}
