import { useEffect, useState, type JSX } from 'react'
import type { Capability, CapabilityDetail } from '@shared/types'
import { invoke } from '../bridge'
import { Markdown } from '../components/Markdown'
import { StatusGroup } from '../components/StatusGroup'
import { errorMessage, useCommandQuery } from '../data'
import { ago, usd } from '../format'

/**
 * Agents & skills (SPEC §11): what this project can call, read from disk and never owned.
 *
 * Per project, because a project's `.claude/agents` shadows the engineer's own — and the list has
 * to agree with the thing that will actually run. Unused capabilities stay listed and dimmed: the
 * point of the screen is to see what you have, and hiding the unused half answers a different
 * question.
 */
export function Skills(): JSX.Element {
  const { data: projects } = useCommandQuery('projects.list', undefined)
  const [projectId, setProjectId] = useState('')
  const [selected, setSelected] = useState<{ kind: Capability['kind']; name: string } | null>(null)

  const active = projectId || projects?.[0]?.id || ''
  const { data, error } = useCommandQuery('capabilities.list', { projectId: active }, {
    enabled: Boolean(active),
  })

  if (projects && projects.length === 0) {
    return (
      <div className="page">
        <div className="page-head">
          <h1>Agents &amp; skills</h1>
        </div>
        <div className="empty">
          Add a project first. These are read from its <span className="mono">.claude/</span>{' '}
          directory and from yours — atlas does not ship or own any of them.
        </div>
      </div>
    )
  }

  const kinds: Capability['kind'][] = ['agent', 'skill', 'command']
  const label: Record<Capability['kind'], string> = {
    agent: 'Agents',
    skill: 'Skills',
    command: 'Commands',
  }

  return (
    <div className="page">
      <div className="page-head">
        <h1>Agents &amp; skills</h1>
        <span className="spacer" />
        {projects && projects.length > 1 && (
          <select
            className="btn sm"
            value={active}
            onChange={(event) => {
              setProjectId(event.target.value)
              setSelected(null)
            }}
          >
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="page-sub">
        Read from <span className="mono">.claude/{'{agents,skills,commands}'}</span> in the repo, in
        your home directory, and in plugins. A project file shadows yours, which shadows a plugin’s —
        the same order the model resolves.
      </div>

      {error && <div className="errbox">{errorMessage(error)}</div>}

      {kinds.map((kind) => {
        const inKind = (data ?? []).filter((entry) => entry.kind === kind)
        if (inKind.length === 0) return null
        const used = inKind.filter((entry) => entry.runs > 0).length
        return (
          <div className="sect" key={kind}>
            <StatusGroup
              glyph={kind === 'agent' ? '◉' : kind === 'skill' ? '§' : '/'}
              glyphClass="s-new"
              label={label[kind]}
              count={inKind.length}
              note={kind === 'command' ? 'no run data — a command leaves no trace' : `${used} used`}
              defaultOpen
            >
              {inKind.map((entry) => (
                <CapabilityRow
                  key={`${entry.kind}:${entry.name}`}
                  capability={entry}
                  onOpen={() => setSelected({ kind: entry.kind, name: entry.name })}
                />
              ))}
            </StatusGroup>
          </div>
        )
      })}

      {selected && (
        <Detail
          projectId={active}
          kind={selected.kind}
          name={selected.name}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  )
}

/** Unused rows are dimmed and read `0 runs · never` (SPEC §11), not hidden. */
function CapabilityRow({
  capability,
  onOpen,
}: {
  capability: Capability
  onOpen: () => void
}): JSX.Element {
  const unused = capability.runs === 0
  return (
    <button className={unused ? 'row r-cap dim' : 'row r-cap'} onClick={onOpen}>
      <div>
        <div className="nm">
          {capability.kind === 'command' ? '/' : ''}
          {capability.name}
          {capability.source !== 'project' && (
            <span className="mono muted"> {capability.source}</span>
          )}
        </div>
        <div className="muted desc">{capability.description || 'no description'}</div>
      </div>
      <div className="muted">
        {capability.runs} {capability.runs === 1 ? 'run' : 'runs'}
        {capability.runsThisWeek > 0 && <span> · {capability.runsThisWeek} this week</span>}
      </div>
      <div className={capability.sessionSpendUsd > 0 ? 'usage' : 'usage muted'}>
        <span>{capability.sessionSpendUsd > 0 ? usd(capability.sessionSpendUsd) : '—'}</span>
      </div>
      <div className="muted">{capability.lastUsedAt ? ago(capability.lastUsedAt) : 'never'}</div>
      <div className="go">›</div>
    </button>
  )
}

/**
 * The detail: frontmatter table, rendered body, the override callout, and recent runs.
 *
 * Drawn inline below the list rather than as a modal — it is long, it contains an editor, and a
 * dialog you cannot scroll the list behind is the wrong shape for something you compare against its
 * neighbours.
 */
function Detail({
  projectId,
  kind,
  name,
  onClose,
}: {
  projectId: string
  kind: Capability['kind']
  name: string
  onClose: () => void
}): JSX.Element {
  const { data, error } = useCommandQuery('capabilities.get', { projectId, kind, name })
  const [editing, setEditing] = useState(false)

  if (error) return <div className="errbox">{errorMessage(error)}</div>
  if (!data) return <div className="sect"><div className="page-sub">Loading…</div></div>

  return (
    <div className="sect detail">
      <div className="sect-h">
        <h2>
          {kind === 'command' ? '/' : ''}
          {data.capability.name}
        </h2>
        <span className="mono">{data.capability.path}</span>
        <span className="spacer" />
        <button
          className="btn sm"
          onClick={() => void invoke('shell.reveal', { path: data.capability.path })}
        >
          Reveal
        </button>
        <button className="btn sm" onClick={() => setEditing((on) => !on)}>
          {editing ? 'Close editor' : 'Edit'}
        </button>
        <button className="btn sm" onClick={onClose}>
          Done
        </button>
      </div>

      <Override detail={data} />

      <div className="kv">
        {Object.entries(data.frontmatter).map(([key, value]) => (
          <Row key={key} k={key} v={value} />
        ))}
      </div>

      {editing ? (
        <Editor projectId={projectId} kind={kind} name={name} onSaved={() => setEditing(false)} />
      ) : (
        <Markdown>{data.body || '_This file has no body._'}</Markdown>
      )}

      {data.recentRuns.length > 0 && (
        <>
          <div className="block-h">Recent runs</div>
          {data.recentRuns.map((run) => (
            <div className="row r-run" key={`${run.sessionId}-${run.at}`}>
              <div className="nm">{run.title}</div>
              <div className="muted">{ago(run.at)}</div>
              <div className="usage">
                <span>{run.costUsd > 0 ? usd(run.costUsd) : '—'}</span>
              </div>
            </div>
          ))}
          {kind === 'skill' && (
            <div className="hint">
              Spend is the cost of the <b>sessions</b> this ran in, not of the skill itself — a
              session can run several, and the event stream carries no per-skill bill.
            </div>
          )}
        </>
      )}
    </div>
  )
}

function Row({ k, v }: { k: string; v: string }): JSX.Element {
  return (
    <>
      <div>{k}</div>
      <div className={k === 'description' ? '' : 'mono'}>{v}</div>
    </>
  )
}

/** The local-override callout (SPEC §11): what it shadows, and how it differs from the repo's copy. */
function Override({ detail }: { detail: CapabilityDetail }): JSX.Element | null {
  const { override } = detail
  const [showDiff, setShowDiff] = useState(false)
  if (!override.shadows && override.gitState === 'clean') return null
  if (!override.shadows && override.gitState === 'unknown') return null

  return (
    <div className="held">
      <div className="why">Local override</div>
      {override.shadows && (
        <div className="muted">
          This shadows the {override.shadows} copy at{' '}
          <span className="mono">{override.shadowedPath}</span>. The project’s file is the one that
          runs.
        </div>
      )}
      {override.gitState === 'untracked' && (
        <div className="muted">
          Not tracked by git — it exists only on this machine, so nobody else on the project has it.
        </div>
      )}
      {override.gitState === 'modified' && (
        <div className="muted">
          Tracked and modified: it differs from what the branch has, so a pull that touches this file
          will conflict with your copy.
        </div>
      )}
      {override.diff && (
        <>
          <button className="linkish" onClick={() => setShowDiff((on) => !on)}>
            {showDiff ? 'Hide diff' : 'Diff'}
          </button>
          {showDiff && <pre className="diff mono">{override.diff}</pre>}
        </>
      )}
    </div>
  )
}

/**
 * The editor. Writes the file in place with its frontmatter validated — validated, never
 * reformatted: the file belongs to the repo or the dotfiles, and a save that tidied someone's YAML
 * would show up as a spurious diff in their history.
 */
function Editor({
  projectId,
  kind,
  name,
  onSaved,
}: {
  projectId: string
  kind: Capability['kind']
  name: string
  onSaved: () => void
}): JSX.Element {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    invoke('capabilities.read', { projectId, kind, name })
      .then(setText)
      .catch((caught) => setError(errorMessage(caught)))
  }, [projectId, kind, name])

  async function save(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      await invoke('capabilities.write', { projectId, kind, name, text })
      onSaved()
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      {error && <div className="errbox">{error}</div>}
      <textarea
        className="doc-append editor"
        rows={24}
        value={text}
        spellCheck={false}
        onChange={(event) => setText(event.target.value)}
      />
      <div className="doc-append-actions">
        <span className="muted">
          Saved straight to disk. atlas does not version these files — the repo and your dotfiles
          already do.
        </span>
        <span className="spacer" />
        <button className="btn primary sm" disabled={busy || !text.trim()} onClick={() => void save()}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
    </div>
  )
}
