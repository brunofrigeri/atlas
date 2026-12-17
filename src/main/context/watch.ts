import { existsSync, mkdirSync, watch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import { bus } from '../bus'
import { listProjectRoots } from '../store/projects'
import { ATLAS_DIR } from '../project-config'
import { CONTEXTS_DIR } from './docs'
import { rebuildProjectIndex } from './index-sync'

/**
 * Watches each project's `.atlas/contexts` so an edit made in an editor — these are markdown files
 * an engineer is meant to be able to open and fix — shows up without a restart (SPEC §8).
 *
 * `fs.watch` with `recursive` rather than a dependency: this is one directory of markdown per
 * project, and Electron ships the platform's own recursive watcher on macOS and Windows. On Linux
 * recursion is unsupported, so a nested change is missed there and the startup rebuild plus the
 * reader's refresh button are the fallback — a stale search index, never stale content, because
 * every read of a document's text goes to the file.
 *
 * Events are debounced per project: one save can fire several, and a rebuild is a whole project.
 */

const DEBOUNCE_MS = 300

const watchers = new Map<string, FSWatcher>()
const timers = new Map<string, NodeJS.Timeout>()

export function watchProject(projectId: string, root: string): void {
  if (watchers.has(projectId)) return
  const dir = join(root, ATLAS_DIR, CONTEXTS_DIR)
  // Created rather than skipped: a project with no documents yet is the normal case, and without
  // the directory there would be nothing to watch when the first one is written.
  if (!existsSync(dir)) {
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      return
    }
  }

  try {
    const watcher = watch(dir, { recursive: true }, (_event, file) => {
      if (file && !file.endsWith('.md')) return
      schedule(projectId, root)
    })
    watcher.on('error', () => stopWatchingProject(projectId))
    watchers.set(projectId, watcher)
  } catch {
    // A watch that cannot be established (a network mount, a file-descriptor limit) is not a
    // failure worth surfacing: the index is still correct as of startup.
  }
}

function schedule(projectId: string, root: string): void {
  clearTimeout(timers.get(projectId))
  timers.set(
    projectId,
    setTimeout(() => {
      timers.delete(projectId)
      try {
        rebuildProjectIndex(projectId, root)
        bus.emit({ type: 'context.changed', projectId, docId: '' })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        bus.emit({ type: 'error', at: new Date().toISOString(), scope: 'context.watch', message })
      }
    }, DEBOUNCE_MS),
  )
}

export function watchAllProjects(): void {
  for (const project of listProjectRoots()) watchProject(project.id, project.root)
}

export function stopWatchingProject(projectId: string): void {
  watchers.get(projectId)?.close()
  watchers.delete(projectId)
  clearTimeout(timers.get(projectId))
  timers.delete(projectId)
}

export function stopAllWatchers(): void {
  for (const projectId of [...watchers.keys()]) stopWatchingProject(projectId)
}
