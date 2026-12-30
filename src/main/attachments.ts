import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { ATLAS_HOME } from './db'
import { requireSession } from './store/sessions'

/**
 * Files dropped or pasted into a message.
 *
 * The SDK takes a string, so an image reaches Claude the way it does in the CLI: as a path it then
 * reads. The only real question is *where* that path points, and the answer is deliberately not the
 * worktree. A dropped screenshot is not part of the work — committing it, or having to gitignore
 * it, would make every drop a small decision about the repository.
 *
 * They go to `~/.atlas` instead, beside the database and for the same reason (SPEC §2): deleting a
 * checkout must not delete what was done in it, and an attachment an earlier message points at
 * outlives the worktree that message was written in. It is also the answer that does not change
 * when atlas stops being a repo somebody is working in and becomes an application they installed.
 *
 * The cost of being outside the session's `cwd` is that the agent needs permission to read there;
 * `session-runner` hands it `additionalDirectories: [attachmentsRoot()]` so a drop does not become
 * an approval prompt. That is a standing grant over one directory atlas owns and only ever writes
 * drops into — not over the disk.
 *
 * Bytes are copied rather than the original path referenced. A path would break the moment the file
 * is moved or emptied from Downloads, and a clipboard image has no path to reference at all.
 */

/** One directory for every session's attachments, under `~/.atlas` (or wherever `ATLAS_HOME` is). */
export function attachmentsRoot(): string {
  return join(ATLAS_HOME, 'attachments')
}

/**
 * Write one dropped file and return the absolute path to hand the model.
 *
 * `requireSession` first: a drop onto a session that no longer exists has nowhere to go, and the
 * id comes from the renderer, so it is checked rather than trusted.
 */
export function saveAttachment(input: {
  sessionId: string
  name: string
  bytes: Uint8Array
}): string {
  const session = requireSession(input.sessionId)

  const dir = join(attachmentsRoot(), session.id)
  mkdirSync(dir, { recursive: true })

  const path = join(dir, uniqueIn(dir, safeName(input.name)))
  writeFileSync(path, input.bytes)
  return path
}

/**
 * A filename atlas is willing to write.
 *
 * The name arrives from a dropped file, which means it arrives from outside: it could be
 * `../../.ssh/authorized_keys` as easily as `screenshot.png`. Everything but a conservative
 * character set goes, separators included, so the result cannot climb out of the directory it is
 * joined to no matter what was dropped.
 *
 * Exported for its test: this is the one function here whose failure mode is a security bug rather
 * than a wrong pixel.
 */
export function safeName(name: string): string {
  const cleaned = name
    .split(/[/\\]/)
    .pop()!
    .replace(/[^A-Za-z0-9._-]/g, '-')
    // A leading dot would make it a hidden file, and a name of nothing but dots is `..`.
    .replace(/^\.+/, '')
  return cleaned || 'pasted'
}

/**
 * Keep an existing attachment rather than overwriting it.
 *
 * Two screenshots are both called `Screenshot.png` and the first one may already be part of a
 * conversation above — a drop must never change what an earlier message was pointing at.
 */
function uniqueIn(dir: string, name: string): string {
  if (!existsSync(join(dir, name))) return name
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length)
  for (let n = 2; ; n += 1) {
    const candidate = `${stem}-${n}${ext}`
    if (!existsSync(join(dir, candidate))) return candidate
  }
}
