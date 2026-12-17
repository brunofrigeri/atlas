import type { ContextInjection, Session } from '@shared/types'
import { requireProject } from '../store/projects'
import { getSubProject } from '../store/sub-projects'
import { getTicket } from '../store/tickets'
import { readAllDocs } from './docs'
import { extraSources } from './extras'
import type { ExtraSource } from './injection'
import {
  changedSince,
  describeInjection,
  renderContextBlock,
  renderRoutingRules,
  renderUpdateBlock,
  selectDocs,
} from './injection'
import type { ContextToolTarget } from './tools'

/**
 * Binds a session to its place in the context tree, and keeps track of what it has already been
 * shown.
 *
 * The bookkeeping lives here rather than in `SessionRunner` because it is the part that must survive
 * a restart in spirit if not in memory: a resumed session is shown everything again, which is the
 * safe direction — a repeated paragraph costs tokens, a missed one costs a wrong decision.
 */
export class SessionContext {
  readonly target: ContextToolTarget
  /** Document id → the `updatedAt` this session has been shown. */
  private readonly seen = new Map<string, string>()
  /** The sub-project whose picker choices apply, when the session belongs to one. */
  private readonly subProjectId: string | null

  constructor(session: Session) {
    const project = requireProject(session.projectId)
    const ticket = session.ticketId ? getTicket(session.ticketId) : null
    const subProject = ticket?.subProjectId ? getSubProject(ticket.subProjectId) : null
    this.subProjectId = subProject?.id ?? null

    this.target = {
      projectId: project.id,
      // Documents live in the project's main checkout, not in the worktree: a worktree is thrown
      // away, and context written in one must outlive it. The session's `cwd` is the worktree.
      projectRoot: project.root,
      sessionId: session.id,
      ticketKey: ticket?.key ?? null,
      subProjectSlug: subProject?.slug ?? null,
      author: ticket ? `${ticket.key} session` : 'project session',
    }
  }

  /** The system-prompt half: everything the session is entitled to, plus how to write. */
  firstTurnBlock(): { text: string; injection: ContextInjection } {
    const docs = selectDocs(readAllDocs(this.target.projectRoot), this.target)
    for (const doc of docs) this.seen.set(doc.id, doc.updatedAt)

    // The picker's extras ride along in the system prompt only. They are deliberately not tracked
    // in `seen`: a document from another project is a reference someone chose, not a sibling's
    // running commentary, and re-sending it every time it changes is not what was asked for.
    const extras = this.extras()
    const block = renderContextBlock(docs, extras)
    const text = [block, renderRoutingRules()].filter(Boolean).join('\n\n')
    return { text, injection: describeInjection(docs, extras) }
  }

  extras(): ExtraSource[] {
    return this.subProjectId ? extraSources(this.subProjectId) : []
  }

  /**
   * The `UserPromptSubmit` half: what siblings wrote since the last turn.
   *
   * Returns `''` when nothing changed — an empty `additionalContext` would still cost a cache miss
   * on a prompt prefix that otherwise would have hit.
   */
  updateBlock(): string {
    const fresh = changedSince(this.target.projectRoot, this.seen, this.target)
    if (fresh.length === 0) return ''
    for (const doc of fresh) this.seen.set(doc.id, doc.updatedAt)
    return renderUpdateBlock(fresh)
  }
}
