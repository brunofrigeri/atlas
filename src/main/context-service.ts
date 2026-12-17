import type {
  ContextDoc,
  ContextDocSummary,
  ContextInjection,
  ContextProposal,
  ContextScope,
} from '@shared/types'
import { bus } from './bus'
import { appendToDoc, readAllDocs, readDocById } from './context/docs'
import { describeInjection, selectDocs } from './context/injection'
import { SessionContext } from './context/session-context'
import { requireSession } from './store/sessions'
import { listContextDocs, rebuildProjectIndex, reindexDoc, searchContextDocs } from './context/index-sync'
import { acceptProposal, listPendingProposals, rejectProposal } from './context/proposals'
import { listProjectRoots, requireProject } from './store/projects'

/**
 * The context layer as the renderer sees it (SPEC §8).
 *
 * Every read goes through the index and every write through `appendToDoc`, including an engineer's
 * own edit from the reader: the UI has no separate path that could leave the files and the index
 * disagreeing.
 */

export function listDocs(projectId: string, scope?: ContextScope): ContextDocSummary[] {
  return listContextDocs(projectId, scope)
}

export function getDoc(projectId: string, docId: string): ContextDoc | null {
  return readDocById(requireProject(projectId).root, docId)
}

export function searchDocs(projectId: string, query: string): ContextDocSummary[] {
  return searchContextDocs(projectId, query)
}

export function reindexProject(projectId: string): number {
  const project = requireProject(projectId)
  const count = rebuildProjectIndex(projectId, project.root)
  bus.emit({ type: 'context.changed', projectId, docId: '' })
  return count
}

/** Rebuilt on boot for every project: the files may have been edited while the app was closed. */
export function reindexAllProjects(): void {
  for (const project of listProjectRoots()) {
    try {
      rebuildProjectIndex(project.id, project.root)
    } catch (error) {
      // A project whose checkout is missing (an unplugged drive, a deleted folder) must not stop
      // the others from being indexed, and must not stop the app from starting.
      const message = error instanceof Error ? error.message : String(error)
      bus.emit({ type: 'error', at: new Date().toISOString(), scope: 'context.reindex', message })
    }
  }
}

export function appendDoc(input: {
  projectId: string
  scope: ContextScope
  key: string
  body: string
  title?: string
}): ContextDoc {
  const project = requireProject(input.projectId)
  const doc = appendToDoc(project.root, input.scope, input.key, {
    body: input.body,
    // Attribution the reader can act on: a paragraph someone typed is not a paragraph a model
    // proposed, and at project scope that difference is the whole reason proposals exist.
    by: 'engineer',
    ...(input.title ? { title: input.title } : {}),
  })
  reindexDoc(input.projectId, doc)
  bus.emit({ type: 'context.changed', projectId: input.projectId, docId: doc.id })
  return doc
}

/** What a session's next turn will be given — the chat's context inspector. */
export function injectionForSession(sessionId: string): ContextInjection {
  const session = requireSession(sessionId)
  const context = new SessionContext(session)
  return describeInjection(
    selectDocs(readAllDocs(context.target.projectRoot), context.target),
  )
}

/** Every project's documents, for the picker's cross-project list. */
export function allDocs(): ContextDocSummary[] {
  return listProjectRoots().flatMap((project) => listContextDocs(project.id))
}

export function proposals(projectId?: string): ContextProposal[] {
  return listPendingProposals(projectId)
}

export function accept(id: string): void {
  const pending = listPendingProposals().find((proposal) => proposal.id === id)
  if (!pending) return
  const project = requireProject(pending.projectId)
  acceptProposal(id, project.root, pending.sessionId || 'a session')
  bus.emit({ type: 'context.changed', projectId: pending.projectId, docId: '' })
}

export function reject(id: string): void {
  const pending = listPendingProposals().find((proposal) => proposal.id === id)
  rejectProposal(id)
  if (pending) bus.emit({ type: 'context.changed', projectId: pending.projectId, docId: '' })
}
