import { useMemo, useState, type JSX } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { ProjectConfig, TicketSummary } from '@shared/types'
import { invoke } from '../bridge'
import { errorMessage } from '../data'
import { Modal } from './Modal'
import { ProgressLog, useWorktreeProgress } from './WorktreeProgress'

/** The slug the branch is built from: 2–4 kebab words, editable before the branch exists. */
function slugify(title: string): string {
  return (
    title
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9\s-]/g, '')
      .trim()
      .split(/[\s-]+/)
      .filter(Boolean)
      .slice(0, 4)
      .join('-') || ''
  )
}

function renderBranch(template: string, prefix: string, key: string, slug: string): string {
  return template
    .replaceAll('{prefix}', prefix)
    .replaceAll('{key}', key)
    .replaceAll('{slug}', slug)
    .replace(/-+$/, '')
}

/**
 * Create a sub-ticket, and usually its worktree.
 *
 * The branch name is shown as it is typed, because it is the thing that becomes real: a worktree
 * path, a remote branch, a PR head. Getting it wrong is not something to discover afterwards.
 */
export function NewTicketDialog({
  projectId,
  subProjectId,
  config,
  baseCandidates,
  onClose,
}: {
  projectId: string
  subProjectId: string | null
  config: ProjectConfig
  /** Sibling sub-tickets that can serve as a base — a dependent branch stacks on one of these. */
  baseCandidates: TicketSummary[]
  onClose: () => void
}): JSX.Element {
  const client = useQueryClient()
  const [key, setKey] = useState('')
  const [title, setTitle] = useState('')
  const [slugEdited, setSlugEdited] = useState(false)
  const [slug, setSlug] = useState('')
  const [baseTicketId, setBaseTicketId] = useState('')
  const [createWorktree, setCreateWorktree] = useState(true)
  const [existingBranch, setExistingBranch] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [runningTicketId, setRunningTicketId] = useState<string | null>(null)

  const steps = useWorktreeProgress(runningTicketId)
  const effectiveSlug = slugEdited ? slug : slugify(title)
  const branch = useMemo(
    () => renderBranch(config.branchTemplate, config.branchPrefix, key.trim() || 'KEY', effectiveSlug),
    [config.branchTemplate, config.branchPrefix, key, effectiveSlug],
  )

  async function create(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      // Two calls, not one: the sub-ticket is created first so the progress log has an id to
      // filter on, and so a worktree that fails leaves a real sub-ticket behind to retry from.
      const ticket = await invoke('tickets.create', {
        projectId,
        subProjectId,
        key: key.trim(),
        title: title.trim(),
        slug: effectiveSlug,
        baseType: baseTicketId ? 'ticket' : 'branch',
        baseBranch: baseTicketId ? null : config.defaultBranch,
        baseTicketId: baseTicketId || null,
        createWorktree: false,
      })

      if (createWorktree) {
        setRunningTicketId(ticket.id)
        await invoke('worktrees.create', { ticketId: ticket.id, existing: existingBranch })
      }

      await client.invalidateQueries({ queryKey: ['projects.get'] })
      await client.invalidateQueries({ queryKey: ['subProjects.get'] })
      onClose()
    } catch (caught) {
      setError(errorMessage(caught))
      await client.invalidateQueries({ queryKey: ['projects.get'] })
      await client.invalidateQueries({ queryKey: ['subProjects.get'] })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="New sub-ticket"
      subtitle="One branch, one worktree, one chat."
      onClose={onClose}
      footer={
        <>
          <span className="muted mono">{branch}</span>
          <span className="spacer" />
          <button className="btn sm" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary sm"
            disabled={!key.trim() || busy}
            onClick={() => void create()}
          >
            {busy ? 'Creating…' : createWorktree ? 'Create with worktree' : 'Create'}
          </button>
        </>
      }
    >
      {error && <div className="errbox">{error}</div>}

      <label className="field">
        <span>Key</span>
        <input
          type="text"
          value={key}
          placeholder="SCHED-5203"
          autoFocus
          onChange={(event) => setKey(event.target.value)}
        />
      </label>

      <label className="field">
        <span>Title</span>
        <input
          type="text"
          value={title}
          placeholder="Sources merge"
          onChange={(event) => setTitle(event.target.value)}
        />
      </label>

      <label className="field">
        <span>Branch slug</span>
        <input
          type="text"
          value={effectiveSlug}
          onChange={(event) => {
            setSlugEdited(true)
            setSlug(event.target.value)
          }}
        />
        <div className="hint">
          Branch: <code>{branch}</code>
        </div>
      </label>

      {baseCandidates.length > 0 && (
        <label className="field">
          <span>Base</span>
          <select value={baseTicketId} onChange={(event) => setBaseTicketId(event.target.value)}>
            <option value="">{config.defaultBranch} (the project default)</option>
            {baseCandidates.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.key} {candidate.title} — stack on its branch
              </option>
            ))}
          </select>
          <div className="hint">
            A sub-ticket based on another branches from that sub-ticket&rsquo;s local tip, and its
            pull request opens as a draft against that branch.
          </div>
        </label>
      )}

      <label className="check">
        <input
          type="checkbox"
          checked={createWorktree}
          onChange={(event) => setCreateWorktree(event.target.checked)}
        />
        <span>
          Create the worktree now
          <div className="muted" style={{ fontSize: 12 }}>
            Copies {config.copy.length} manifest {config.copy.length === 1 ? 'entry' : 'entries'}
            {config.postCreate.length > 0 ? `, then runs ${config.postCreate.join(' && ')}` : ''}
          </div>
        </span>
        <span />
      </label>

      {createWorktree && (
        <label className="check">
          <input
            type="checkbox"
            checked={existingBranch}
            onChange={(event) => setExistingBranch(event.target.checked)}
          />
          <span>
            The branch already exists
            <div className="muted" style={{ fontSize: 12 }}>
              Check out the existing branch instead of creating one.
            </div>
          </span>
          <span />
        </label>
      )}

      <ProgressLog steps={steps} />
    </Modal>
  )
}
