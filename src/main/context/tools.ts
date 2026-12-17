import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { ContextScope } from '@shared/types'
import { bus } from '../bus'
import { appendToDoc, needsProposal, readDoc, SCOPE_TESTS } from './docs'
import { reindexDoc, searchContextDocs } from './index-sync'
import { createProposal } from './proposals'

/**
 * The three context tools a session gets, as an in-process MCP server.
 *
 * In-process on purpose: these tools write files in the repo the session is already working in and
 * rows in atlas's own database, so putting them behind a socket would mean a second process holding
 * the same database. `createSdkMcpServer` runs them in main, where the store already lives.
 *
 * Scope routing is enforced here, not trusted from the model: a `project`-scope write becomes a
 * proposal whatever the session believes it is doing.
 */

export interface ContextToolTarget {
  projectId: string
  projectRoot: string
  sessionId: string
  /** The session's own ticket and sub-project, so a write can default to the right document. */
  ticketKey: string | null
  subProjectSlug: string | null
  /** Named in `updatedBy`, so a reader can tell which session wrote a paragraph. */
  author: string
}

const SCOPES = ['ticket', 'subproject', 'project', 'topic'] as const

export function contextServer(target: ContextToolTarget): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({
    name: 'atlas-context',
    version: '1.0.0',
    instructions: [
      'Shared context for this repo, written by you and by sibling sessions working on other',
      'sub-tickets of the same sub-project. Read before you plan; write when you decide something',
      'that outlives your own turn.',
    ].join(' '),
    tools: [
      tool(
        'context_write',
        [
          'Record something another session would need to know. Choose the scope by its test:',
          ...SCOPES.map((scope) => `- ${scope}: ${SCOPE_TESTS[scope]}`),
          'ticket and subproject writes land immediately; project and topic become a proposal for',
          'the engineer. Appends — it never replaces what someone else wrote.',
        ].join('\n'),
        {
          scope: z.enum(SCOPES).describe('Which document this belongs in, by the tests above'),
          body: z
            .string()
            .min(1)
            .describe('Markdown. A decision and its reason, not a narration of what you did'),
          key: z
            .string()
            .optional()
            .describe(
              'Topic slug, or the ticket key / sub-project slug for another node. Defaults to your own',
            ),
          title: z.string().optional().describe('Title, used when the document is created'),
          reason: z
            .string()
            .optional()
            .describe('Why this belongs at project or topic scope — shown to the engineer'),
          appliesTo: z
            .array(z.string())
            .optional()
            .describe('For a topic: the ticket keys or sub-project slugs it applies to'),
        },
        async (args) => {
          const scope = args.scope as ContextScope
          const key = resolveKey(scope, args.key, target)
          if (!key) {
            return text(
              `This session has no ${scope} of its own, so \`key\` is required for that scope.`,
            )
          }

          if (needsProposal(scope)) {
            const proposal = createProposal({
              projectId: target.projectId,
              sessionId: target.sessionId,
              scope: scope as 'project' | 'topic',
              key,
              title: args.title ?? key,
              body: args.body,
              reason: args.reason ?? '',
            })
            bus.emit({ type: 'context.proposed', projectId: target.projectId, proposal })
            return text(
              `Proposed for ${scope} scope — the engineer sees it in the pending list. Nothing is written until they accept it.`,
            )
          }

          const doc = appendToDoc(target.projectRoot, scope, key, {
            body: args.body,
            by: target.author,
            ...(args.title ? { title: args.title } : {}),
            ...(args.appliesTo ? { appliesTo: args.appliesTo } : {}),
          })
          reindexDoc(target.projectId, doc)
          bus.emit({ type: 'context.changed', projectId: target.projectId, docId: doc.id })
          return text(`Written to ${doc.id}. Sibling sessions will see it on their next turn.`)
        },
      ),

      tool(
        'context_read',
        'Read one context document in full, by scope and key.',
        {
          scope: z.enum(SCOPES),
          key: z.string().optional().describe('Defaults to this session’s own ticket or sub-project'),
        },
        async (args) => {
          const scope = args.scope as ContextScope
          const key = resolveKey(scope, args.key, target)
          if (!key) return text(`No ${scope} key to read, and this session has none of its own.`)

          const doc = readDoc(target.projectRoot, scope, key)
          if (!doc) return text(`No ${scope} document for ${key} yet.`)
          return text(`# ${doc.title || doc.id}\nupdated ${doc.updatedAt} by ${doc.updatedBy}\n\n${doc.body}`)
        },
      ),

      tool(
        'context_search',
        'Search this project’s context documents. Use it before asking the engineer something that may already be written down.',
        { query: z.string().min(2) },
        async (args) => {
          const results = searchContextDocs(target.projectId, args.query, 10)
          if (results.length === 0) return text(`Nothing matches "${args.query}".`)
          return text(
            results
              .map((hit) => `- [${hit.scope}] ${hit.title || hit.id} (${hit.id})\n  ${hit.excerpt ?? ''}`)
              .join('\n'),
          )
        },
      ),
    ],
  })
}

/** A write with no key means "my own": the ticket when there is one, else the sub-project. */
function resolveKey(
  scope: ContextScope,
  given: string | undefined,
  target: ContextToolTarget,
): string | null {
  if (given) return given
  switch (scope) {
    case 'ticket':
      return target.ticketKey
    case 'subproject':
      return target.subProjectSlug
    case 'project':
      return 'project'
    case 'topic':
      // A topic is about a subject, so it has no sensible default — naming it is the point.
      return null
  }
}

function text(body: string): { content: { type: 'text'; text: string }[] } {
  return { content: [{ type: 'text', text: body }] }
}
