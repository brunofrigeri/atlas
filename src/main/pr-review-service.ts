import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { PrReview, PullRequestRecord, ReviewChoice } from '@shared/types'
import { listSkills } from './agent/skills'
import { bus } from './bus'
import * as git from './git'
import { requireProject } from './store/projects'
import {
  getPullRequest,
  insertReview,
  listReviews,
  requireReview,
  skillCostHistory,
  updateReview,
} from './store/pull-requests'
import { getSession } from './store/sessions'
import { createSessionAt, sendToSession } from './session-service'
import { projectConfig } from './worktree-service'

/**
 * The review chooser and what it starts (SPEC §9).
 *
 * Both paths — a skill run unattended and an interactive session — run in an **ephemeral worktree
 * in plan mode**. Plan mode is the whole point: a review reads a proposed change, and a reviewer
 * that edits the code it is reviewing has stopped being a reviewer.
 *
 * Posting back to GitHub is deliberately not here. v1 writes findings to a file and leaves pressing
 * `Comment` to a person, because a review nobody read is not something to publish under their name.
 */

/** `.plans/pr-<n>-review.md`, relative — the same path inside the worktree and in the checkout. */
export function findingsRelPath(number: number): string {
  return join('.plans', `pr-${number}-review.md`)
}

/**
 * The chooser's options: every skill on disk, with the project's `reviewSkills` hoisted to the top
 * and the first of them preselected.
 *
 * Every skill rather than only the configured ones: the config says what is usually wanted, not
 * what is allowed, and a chooser that hides the skill someone wants is a chooser they work around.
 */
export function reviewChoices(projectId: string): ReviewChoice[] {
  const project = requireProject(projectId)
  const config = projectConfig(project.root)
  const history = skillCostHistory(projectId)
  const preferred = config.reviewSkills

  const choices: ReviewChoice[] = listSkills(project.root).map((skill) => {
    const past = history.get(skill.name)
    return {
      name: skill.name,
      description: skill.description,
      source: skill.source,
      isDefault: preferred[0] === skill.name,
      estimateUsd: past ? past.meanUsd : null,
      runs: past?.runs ?? 0,
    }
  })

  const rank = (name: string): number => {
    const index = preferred.indexOf(name)
    return index === -1 ? preferred.length : index
  }
  return choices.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
}

export interface StartReviewInput {
  projectId: string
  number: number
  mode: 'skill' | 'interactive'
  /** Required for `skill` mode; ignored for `interactive`. */
  skill?: string | null
}

/**
 * Starts a review. Returns as soon as the session exists — a skill run then proceeds on its own,
 * and the queue row follows it through the event stream.
 */
export async function startReview(input: StartReviewInput): Promise<PrReview> {
  const project = requireProject(input.projectId)
  const config = projectConfig(project.root)
  const pr = getPullRequest(input.projectId, input.number)
  if (!pr) throw new Error(`#${input.number} is not in the cache — refresh the queue first`)
  if (input.mode === 'skill' && !input.skill) throw new Error('pick a review skill first')

  const path = join(project.root, config.worktreeDir, 'reviews', `pr-${input.number}`)
  const review = insertReview({
    projectId: project.id,
    number: input.number,
    mode: input.mode,
    skill: input.mode === 'skill' ? (input.skill ?? null) : null,
    sessionId: null,
    worktreePath: path,
    findingsPath: findingsRelPath(input.number),
  })

  try {
    await checkoutPrHead(project.root, config.remote, input.number, path)

    const session = createSessionAt({
      projectId: project.id,
      cwd: path,
      title: `Review #${input.number}`,
      permissionMode: 'plan',
    })
    updateReview(review.id, { sessionId: session.id })

    // The interactive path stops here: the engineer opens the chat and asks their own questions.
    // Sending a prompt for them would spend a turn on a review they have not framed yet.
    if (input.mode === 'skill') {
      await sendToSession(session.id, skillPrompt(pr, input.skill ?? '', findingsRelPath(input.number)))
    }

    bus.emit({ type: 'review.changed', review: requireReview(review.id) })
    return requireReview(review.id)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const failed = updateReview(review.id, {
      state: 'failed',
      error: message,
      finishedAt: new Date().toISOString(),
    })
    // A worktree that was half-created is cleaned up here: unlike a sub-ticket's worktree there is
    // nothing in it anyone could want, so leaving it behind would only be litter.
    await discardWorktree(project.root, path)
    bus.emit({ type: 'review.changed', review: failed })
    return failed
  }
}

/**
 * Checks out exactly the revision that was proposed, at `refs/pull/<n>/head`.
 *
 * That ref rather than the head branch: a pull request from a fork has no branch in this remote,
 * and `refs/pull/<n>/head` is the one name that resolves for every PR regardless of where it came
 * from. The worktree is detached, so no local branch is left behind.
 */
async function checkoutPrHead(
  root: string,
  remote: string,
  number: number,
  path: string,
): Promise<void> {
  if (existsSync(path)) {
    throw new Error(`a review of #${number} is already checked out at ${path}`)
  }
  await git.fetch(root, remote, `refs/pull/${number}/head`)
  const sha = await git.revParse(root, 'FETCH_HEAD')
  if (!sha) throw new Error(`could not resolve the head of #${number}`)
  mkdirSync(dirname(path), { recursive: true })
  await git.addDetachedWorktree(root, path, sha)
}

/**
 * The prompt a skill review runs with.
 *
 * It names the skill rather than restating what the skill does: the skill is the review's method,
 * and duplicating its instructions here is how the two come apart. The one thing added is where to
 * write the findings, which the skill cannot know.
 */
function skillPrompt(pr: PullRequestRecord, skill: string, findings: string): string {
  return [
    `/${skill} ${pr.headRefName}`,
    '',
    `Reviewing pull request #${pr.number}: ${pr.title}`,
    `${pr.headRefName} → ${pr.baseRefName}, by ${pr.author || 'an unknown author'}.`,
    '',
    `This is a detached checkout of exactly that pull request's head, in plan mode: read and report,`,
    'do not change anything.',
    '',
    `Write the findings to \`${findings}\` as markdown — one section per finding, each with the file`,
    'and line it is about, and a short verdict at the top. Create the file if it does not exist.',
    'That file is the only output anyone will read.',
  ].join('\n')
}

/**
 * Collects the findings and takes the ephemeral worktree away.
 *
 * The findings are copied to the same relative path in the main checkout first, because the
 * worktree is about to stop existing and a review whose output died with its scratch directory is
 * a review that was never run.
 */
export async function finishReview(reviewId: string): Promise<PrReview> {
  const review = requireReview(reviewId)
  const project = requireProject(review.projectId)

  let error: string | null = null
  const from = join(review.worktreePath, review.findingsPath)
  const to = join(project.root, review.findingsPath)
  if (existsSync(from)) {
    try {
      mkdirSync(dirname(to), { recursive: true })
      copyFileSync(from, to)
    } catch (copyError) {
      error = copyError instanceof Error ? copyError.message : String(copyError)
    }
  } else {
    error = 'the review wrote no findings file'
  }

  await discardWorktree(project.root, review.worktreePath)
  const done = updateReview(reviewId, {
    state: error && !existsSync(to) ? 'failed' : 'done',
    error,
    finishedAt: new Date().toISOString(),
  })
  bus.emit({ type: 'review.changed', review: done })
  return done
}

/** Removes a review's worktree. Force, because a detached read-only checkout holds nothing. */
async function discardWorktree(root: string, path: string): Promise<void> {
  if (!existsSync(path)) return
  try {
    await git.removeWorktree(root, path, true)
  } catch {
    // Not a worktree git knows about — a half-created one. Remove the directory itself.
    try {
      rmSync(path, { recursive: true, force: true })
    } catch {
      /* leave it: a directory someone can delete beats a crash on a review that already ran */
    }
  }
  await git.pruneWorktrees(root).catch(() => undefined)
}

/** The findings a finished review produced, for the panel that shows them. */
export function readFindings(reviewId: string): string | null {
  const review = requireReview(reviewId)
  const project = requireProject(review.projectId)
  for (const path of [
    join(review.worktreePath, review.findingsPath),
    join(project.root, review.findingsPath),
  ]) {
    if (existsSync(path)) {
      try {
        return readFileSync(path, 'utf8')
      } catch {
        /* try the other copy */
      }
    }
  }
  return null
}

export function reviewsFor(projectId: string, number?: number): PrReview[] {
  return listReviews(projectId, number)
}

/**
 * Watches for an unattended review's session going quiet, and finishes the review when it does.
 *
 * `idle` after a turn is the only "it is done" the SDK gives: a `result` message arrives, the
 * runner sets the state, and that is the moment the findings file is as complete as it is going to
 * get. An interactive review is never finished this way — the engineer is still in it.
 */
export function startReviewWatch(): () => void {
  return bus.subscribe((event) => {
    if (event.type !== 'session.changed') return
    // The session can be gone by the time this runs — removing a session emits nothing, but a
    // close and a delete can interleave.
    const session = getSession(event.sessionId)
    if (!session) return
    if (session.state !== 'idle' && session.state !== 'error') return

    for (const review of listReviews(session.projectId)) {
      if (review.sessionId !== event.sessionId) continue
      if (review.state !== 'running' || review.mode !== 'skill') continue
      void finishReview(review.id).catch(() => {
        /* already recorded on the review row */
      })
    }
  })
}
