import { useEffect, useState, type JSX } from 'react'
import type { WorktreeProgress } from '@shared/types'
import { atlas } from '../bridge'

/**
 * Worktree creation can take a minute — the post-create install is usually `pnpm install`. The
 * steps are streamed, so the UI shows what is happening rather than a spinner that explains nothing.
 */
export function useWorktreeProgress(ticketId: string | null): WorktreeProgress[] {
  const [steps, setSteps] = useState<WorktreeProgress[]>([])

  useEffect(() => {
    setSteps([])
    if (!ticketId) return
    return atlas.subscribe((event) => {
      if (event.type !== 'worktree.progress') return
      if (event.progress.ticketId !== ticketId) return
      setSteps((current) => [...current, event.progress])
    })
  }, [ticketId])

  return steps
}

const STEP_LABEL: Record<WorktreeProgress['step'], string> = {
  fetch: 'fetch',
  add: 'worktree add',
  copy: 'copy manifest',
  overlays: 'overlays',
  'post-create': 'post-create',
  ready: 'ready',
  failed: 'failed',
}

export function ProgressLog({ steps }: { steps: WorktreeProgress[] }): JSX.Element | null {
  if (steps.length === 0) return null
  return (
    <div className="proglog">
      {steps.map((step, index) => (
        <div
          // Steps are append-only and never reordered, so the index is the identity here.
          key={`${step.step}-${index}`}
          className={step.status === 'start' ? '' : step.status}
        >
          {step.status === 'start' ? '▸' : step.status === 'ok' ? '✓' : step.status === 'warn' ? '!' : '✗'}{' '}
          {STEP_LABEL[step.step]}
          {step.detail ? ` — ${step.detail}` : ''}
        </div>
      ))}
    </div>
  )
}
