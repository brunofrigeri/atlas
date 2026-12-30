import { readFileSync } from 'node:fs'
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { execa } from 'execa'
import { COMMAND_PREFIX, type CommandName, type Commands } from '@shared/ipc'
import { DB_PATH, getSchemaVersion, openDb } from './db'
import { saveAttachment } from './attachments'
import { autoRebaseProject } from './auto-rebase'
import { openDraftPr, prStateOf, retargetPr } from './pr-service'
import { baseStatusesOf, baseStatusOf } from './base-status'
import { rebaseTicket, retargetTicket, undoRebase } from './rebase-service'
import { copyCandidates } from './project-config'
import {
  accept,
  allDocs,
  appendDoc,
  injectionForSession,
  getDoc,
  listDocs,
  proposals,
  reindexProject,
  reject,
  searchDocs,
} from './context-service'
import {
  addProject,
  createTicket,
  getProjectDetail,
  getSubProjectDetail,
  listProjects,
  refreshTicketStatuses,
  setProjectConfig,
  setTicketStatus,
} from './project-service'
import { countsOf, pollProject, queueOf } from './pr-poller'
import { todayOverview, writeLastSeen } from './today-service'
import { capabilityDetail, listCapabilities, writeCapability } from './capabilities'
import { runDiagnostics } from './diagnostics'
import {
  readFindings,
  reviewChoices,
  reviewsFor,
  startReview,
} from './pr-review-service'
import {
  deleteProject,
  listProjectRoots,
  requireProject,
  updateProject,
} from './store/projects'
import {
  deleteSubProject,
  insertSubProject,
  requireSubProject,
  updateSubProject,
} from './store/sub-projects'
import { listExtras, setExtras } from './context/extras'
import { answerApproval, getRunner } from './agent/session-runner'
import { listRoles } from './agent/roles'
import { sessionModels, setSessionModel } from './agent/models'
import { sessionCommands } from './agent/slash-commands'
import { suggestFiles } from './file-suggest'
import {
  closeSession,
  createSession,
  catchUpSession,
  renameSession,
  setDefaultPermissionMode,
  getSessionDetail,
  interruptSession,
  listSessions,
  pendingApprovals,
  removeSession,
  resumeSession,
  sendToSession,
} from './session-service'
import { listAllSessions, requireSession, updateSession } from './store/sessions'
import { getSetting, setSetting } from './store/settings'
import { setWatchedSession } from './notify'
import { checkForUpdate, installUpdate, updateStatus } from './updater'
import { deleteTicket, requireTicket, updateTicket } from './store/tickets'
import { requireWorktree } from './store/worktrees'
import {
  createWorktree,
  inspectWorktree,
  markTicketDone,
  projectConfig,
  pushAndRemove,
  reapplyWorktree,
  removeWorktree,
  unpushedCommitLog,
} from './worktree-service'
import { bus } from './bus'

const startedAt = new Date().toISOString()

/**
 * One handler per declared command. Typed against the shared `Commands` map, so a handler whose
 * argument or result drifts from the contract fails to compile rather than at runtime.
 */
type Handlers = { [N in CommandName]: (arg: Commands[N][0]) => Commands[N][1] | Promise<Commands[N][1]> }

const handlers: Handlers = {
  health: () => ({
    ok: true,
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
    dbPath: DB_PATH,
    schemaVersion: getSchemaVersion(),
    startedAt,
  }),

  'settings.get': ({ key }) => getSetting(key),

  'settings.set': ({ key, value }) => setSetting(key, value),
  'app.watching': ({ sessionId }) => setWatchedSession(sessionId),

  'update.status': () => updateStatus(),
  'update.check': () => checkForUpdate(),
  'update.install': () => installUpdate(),

  // ---------- projects ----------

  'projects.list': () => listProjects(),

  'projects.pickFolder': async () => {
    const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    const result = await (window
      ? dialog.showOpenDialog(window, {
          title: 'Add project',
          message: 'Pick the folder of a git repository',
          properties: ['openDirectory', 'createDirectory'],
          buttonLabel: 'Add project',
        })
      : dialog.showOpenDialog({ properties: ['openDirectory'] }))
    return result.canceled ? null : (result.filePaths[0] ?? null)
  },

  'projects.add': ({ root }) => addProject({ root }),
  'projects.get': ({ id }) => getProjectDetail(id),

  'projects.update': ({ id, patch }) => {
    const project = updateProject(id, patch)
    bus.emit({ type: 'project.changed', projectId: id })
    return project
  },

  'projects.remove': ({ id }) => {
    deleteProject(id)
    bus.emit({ type: 'project.changed', projectId: id })
  },

  'projects.config.set': ({ id, config }) => setProjectConfig(id, config),

  'projects.copyCandidates': ({ id }) => {
    const project = requireProject(id)
    return copyCandidates(project.root, projectConfig(project.root).copy)
  },

  // ---------- sub-projects ----------

  'subProjects.create': ({ projectId, title, key }) => {
    requireProject(projectId)
    const subProject = insertSubProject({ projectId, title, key })
    bus.emit({ type: 'project.changed', projectId })
    return subProject
  },

  'subProjects.get': ({ id }) => getSubProjectDetail(id),

  'subProjects.update': ({ id, patch }) => {
    const subProject = updateSubProject(id, patch)
    bus.emit({ type: 'project.changed', projectId: subProject.projectId })
    return subProject
  },

  'subProjects.remove': ({ id }) => {
    const subProject = requireSubProject(id)
    deleteSubProject(id)
    bus.emit({ type: 'project.changed', projectId: subProject.projectId })
  },

  // ---------- sub-tickets ----------

  'tickets.create': (input) => createTicket(input),

  'tickets.update': ({ id, patch }) => {
    const ticket = updateTicket(id, patch)
    bus.emit({ type: 'ticket.changed', ticketId: id, projectId: ticket.projectId })
    return ticket
  },

  'tickets.setStatus': ({ id, status }) => setTicketStatus(id, status),
  'tickets.refreshStatuses': ({ projectId }) => refreshTicketStatuses(projectId),
  'tickets.markDone': ({ id }) => markTicketDone(id, 'manual'),

  'tickets.baseStatus': async ({ id }) => {
    const ticket = requireTicket(id)
    const project = requireProject(ticket.projectId)
    return baseStatusOf(ticket, project.root, projectConfig(project.root))
  },
  'projects.baseStatuses': async ({ id }) => {
    const project = requireProject(id)
    return baseStatusesOf(id, project.root, projectConfig(project.root))
  },
  'projects.autoRebase': ({ id }) => autoRebaseProject(id),
  'tickets.rebase': ({ id }) => rebaseTicket(id),
  'tickets.retarget': ({ id }) => retargetTicket(id),
  'tickets.undoRebase': ({ id }) => undoRebase(id),
  'tickets.prState': ({ id }) => prStateOf(id),
  'tickets.openDraftPr': ({ id }) => openDraftPr(id),
  'tickets.retargetPr': ({ id }) => retargetPr(id),

  'tickets.remove': ({ id }) => {
    const ticket = requireTicket(id)
    // The DB row goes; the worktree on disk does not. Removing a sub-ticket is a bookkeeping
    // action, and silently deleting a checkout from under someone is not.
    deleteTicket(id)
    bus.emit({ type: 'ticket.changed', ticketId: id, projectId: ticket.projectId })
  },

  // ---------- worktrees ----------

  'worktrees.create': ({ ticketId, existing }) => createWorktree({ ticketId, existing }),
  'worktrees.inspect': ({ worktreeId }) => inspectWorktree(worktreeId),

  'worktrees.remove': ({ worktreeId, force, confirmPhrase }) => {
    if (force) {
      const worktree = requireWorktree(worktreeId)
      if (confirmPhrase !== worktree.branch) {
        throw new Error(
          `to force-remove, confirm with the branch name (${worktree.branch}) — this is the one path that passes --force`,
        )
      }
    }
    return removeWorktree({ worktreeId, force })
  },

  'worktrees.reapply': ({ worktreeId }) => reapplyWorktree(worktreeId),
  'worktrees.commits': ({ worktreeId }) => unpushedCommitLog(worktreeId),
  'worktrees.pushAndRemove': ({ worktreeId }) => pushAndRemove(worktreeId),

  'worktrees.openInEditor': async ({ path, projectId }) => {
    // The editor command comes from the project's own config; no shell and an argument array mean
    // a path with a space or a quote cannot turn into a second command.
    const editor = projectConfig(requireProject(projectId).root).editor || 'code'
    const result = await execa(editor, [path], { reject: false })
    if (result.exitCode !== 0) {
      // No CLI on PATH (VS Code's `code` is opt-in) — fall back to whatever the OS does with it.
      await shell.openPath(path)
    }
  },

  'shell.reveal': ({ path }) => {
    shell.showItemInFolder(path)
  },

  // Sessions
  'sessions.list': ({ projectId, ticketId }) => listSessions(projectId, ticketId ?? null),
  'sessions.create': (input) => createSession(input),
  'sessions.all': () => listAllSessions(),
  'sessions.rename': ({ id, title }) => renameSession(id, title),
  'sessions.catchUp': ({ projectId }) => catchUpSession(projectId),
  'sessions.setDefaultMode': ({ mode }) => setDefaultPermissionMode(mode),
  'sessions.get': ({ id }) => getSessionDetail(id),
  'sessions.send': ({ id, text }) => sendToSession(id, text),
  'sessions.attach': ({ sessionId, name, bytes }) => saveAttachment({ sessionId, name, bytes }),
  'sessions.interrupt': ({ id }) => interruptSession(id),
  'sessions.setPermissionMode': async ({ id, mode }) => {
    const runner = getRunner(id)
    if (runner) {
      await runner.setPermissionMode(mode)
      return
    }
    // Not running: record it so the next start uses it, rather than failing on a session the
    // engineer is setting up before the first prompt.
    updateSession(id, { permissionMode: mode })
  },
  'sessions.models': ({ sessionId, warm }) => sessionModels(sessionId, { warm }),
  'sessions.setModel': ({ id, model, effort }) => setSessionModel(id, model, effort),
  'sessions.answer': (answer) => answerApproval(answer),
  'sessions.resume': ({ id }) => resumeSession(id),
  'sessions.close': ({ id }) => closeSession(id),
  'sessions.remove': ({ id }) => removeSession(id),
  'sessions.pending': () => pendingApprovals(),
  'sessions.roles': ({ projectId }) => listRoles(requireProject(projectId).root),
  'sessions.files': ({ sessionId, query }) => suggestFiles(requireSession(sessionId).cwd, query),
  'sessions.commands': ({ sessionId, warm }) => sessionCommands(sessionId, { warm }),

  'context.list': ({ projectId, scope }) => listDocs(projectId, scope),
  'context.get': ({ projectId, docId }) => getDoc(projectId, docId),
  'context.search': ({ projectId, query }) => searchDocs(projectId, query),
  'context.reindex': ({ projectId }) => reindexProject(projectId),
  'context.append': (input) => appendDoc(input),
  'context.forSession': ({ sessionId }) => injectionForSession(sessionId),
  'context.proposals': ({ projectId }) => proposals(projectId),
  'context.extras': ({ subProjectId }) => listExtras(subProjectId),
  'context.setExtras': ({ subProjectId, picks }) => setExtras(subProjectId, picks),
  'context.allDocs': () => allDocs(),
  'context.accept': ({ id }) => accept(id),
  'context.reject': ({ id }) => reject(id),

  // Pull requests and reviews (SPEC §9)
  'prs.queue': ({ projectId, includeOther }) =>
    queueOf(projectId, { includeOther: includeOther ?? false }),
  'prs.refresh': ({ projectId }) => pollProject(projectId),
  'prs.counts': ({ projectId }) => countsOf(projectId),
  'prs.all': () => listProjectRoots().map((project) => queueOf(project.id, { includeOther: true })),
  'prs.reviewChoices': ({ projectId }) => reviewChoices(projectId),
  'prs.startReview': (input) => startReview(input),
  'prs.reviews': ({ projectId, number }) => reviewsFor(projectId, number),
  'prs.findings': ({ reviewId }) => readFindings(reviewId),

  // Today (SPEC §12)
  'today.overview': () => todayOverview(),
  'today.markSeen': () => writeLastSeen(),

  // Agents & skills (SPEC §11)
  'capabilities.list': ({ projectId }) => listCapabilities(projectId),
  'capabilities.get': ({ projectId, kind, name }) => capabilityDetail(projectId, kind, name),
  'capabilities.write': ({ projectId, kind, name, text }) =>
    writeCapability(projectId, kind, name, text),
  'capabilities.read': ({ projectId, kind, name }) => {
    const found = listCapabilities(projectId).find(
      (entry) => entry.kind === kind && entry.name === name,
    )
    if (!found) throw new Error(`no ${kind} called ${name}`)
    return readFileSync(found.path, 'utf8')
  },

  'diagnostics.run': () => runDiagnostics(),
}

export function registerCommands(): void {
  for (const name of Object.keys(handlers) as CommandName[]) {
    ipcMain.handle(COMMAND_PREFIX + name, async (_event, arg) => {
      try {
        return await (handlers[name] as (a: unknown) => unknown)(arg)
      } catch (error) {
        // Rethrow with the command name attached: an IPC rejection otherwise reaches the renderer
        // as a bare message with no indication of which call failed.
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`[${name}] ${message}`)
      }
    })
  }
}
