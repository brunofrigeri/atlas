import { Node } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from '@tiptap/react'
import type { JSX } from 'react'
import { COMMAND_NODE, FILE_NODE } from '@shared/prompt-doc'

/**
 * The two things in a prompt that are *not* text: a file reference and a slash command.
 *
 * `atom: true` is the point of all this. An atom has no editable inside, so the caret steps over
 * the whole pill and backspace removes the whole reference — a path stays a path while you rewrite
 * the sentence around it, instead of decaying into characters that happen to still parse.
 *
 * `renderText` is how each one becomes the token the model reads; `docToPrompt` relies on the same
 * mapping, and the two must not drift.
 */

export const FileReference = Node.create({
  name: FILE_NODE,
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => ({ path: { default: '' } }),
  renderText: ({ node }) => `@${node.attrs.path}`,
  parseHTML: () => [{ tag: `span[data-${FILE_NODE}]` }],
  renderHTML: ({ node }) => ['span', { [`data-${FILE_NODE}`]: node.attrs.path }, `@${node.attrs.path}`],
  addNodeView: () => ReactNodeViewRenderer(FilePill),
})

export const SlashCommand = Node.create({
  name: COMMAND_NODE,
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => ({ name: { default: '' }, kind: { default: 'skill' } }),
  renderText: ({ node }) => `/${node.attrs.name}`,
  parseHTML: () => [{ tag: `span[data-${COMMAND_NODE}]` }],
  renderHTML: ({ node }) => [
    'span',
    { [`data-${COMMAND_NODE}`]: node.attrs.name },
    `/${node.attrs.name}`,
  ],
  addNodeView: () => ReactNodeViewRenderer(CommandPill),
})

/**
 * A file pill shows the basename, with the directory as the title.
 *
 * The full path in the pill would push a long prompt off the line, and `db.ts` is what the sentence
 * is about — the directory is there for when two files share a name, which is what the tooltip and
 * the sent text are for.
 */
function FilePill({ node }: ReactNodeViewProps): JSX.Element {
  const path = String(node.attrs.path ?? '')
  const base = path.slice(path.lastIndexOf('/') + 1)
  return (
    <NodeViewWrapper as="span" className="pill file" title={path}>
      <span className="pill-sigil">@</span>
      {base}
    </NodeViewWrapper>
  )
}

function CommandPill({ node }: ReactNodeViewProps): JSX.Element {
  return (
    <NodeViewWrapper as="span" className="pill command">
      <span className="pill-sigil">/</span>
      {String(node.attrs.name ?? '')}
    </NodeViewWrapper>
  )
}
