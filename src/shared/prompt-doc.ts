/**
 * The composer's document, and the one thing that matters about it: what text the model receives.
 *
 * A file reference and a slash command are *nodes* in the editor, not runs of characters, so they
 * survive editing around them — that is the whole reason for the editor. But the SDK takes a
 * string, so every node has to say what it serialises to, and this module is where that happens.
 *
 * Kept pure and out of the renderer so it can be tested without mounting an editor: a prompt that
 * serialises wrongly is a prompt that silently asks the model the wrong question.
 */

export const FILE_NODE = 'fileReference'
export const COMMAND_NODE = 'slashCommand'

/** The slice of TipTap's JSON this module needs. Narrower than `JSONContent` on purpose. */
export interface PromptNode {
  type?: string
  text?: string
  attrs?: Record<string, unknown>
  content?: PromptNode[]
}

/**
 * The prompt as the model will see it.
 *
 * Paragraphs become newlines, because a paragraph break in the composer is a line break in the
 * message — TipTap models `Shift+Enter` as a `hardBreak` inside a paragraph and `Enter` as a new
 * paragraph, and the model should not have to care which one you pressed.
 */
export function docToPrompt(doc: PromptNode | null | undefined): string {
  if (!doc) return ''
  return blocksOf(doc).join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

function blocksOf(node: PromptNode): string[] {
  if (node.type === 'paragraph' || node.type === 'doc') {
    const inner = (node.content ?? []).flatMap((child) =>
      child.type === 'paragraph' ? blocksOf(child) : [inlineOf(child)],
    )
    return node.type === 'doc' ? inner : [inner.join('')]
  }
  return [inlineOf(node)]
}

function inlineOf(node: PromptNode): string {
  switch (node.type) {
    case 'text':
      return node.text ?? ''
    case 'hardBreak':
      return '\n'
    case FILE_NODE:
      return `@${String(node.attrs?.path ?? '')}`
    case COMMAND_NODE:
      return `/${String(node.attrs?.name ?? '')}`
    default:
      // An unknown node still has children worth keeping: dropping them would lose the user's words
      // silently, and a prompt that quietly loses a sentence is the worst failure here.
      return (node.content ?? []).map(inlineOf).join('')
  }
}

/**
 * Every file a prompt points at, in order, de-duplicated.
 *
 * Not used to build the prompt — the `@path` in the text is what the model reads, exactly as in
 * `claude`. This is for the composer to show what it is about to send.
 */
export function referencedFiles(doc: PromptNode | null | undefined): string[] {
  const out: string[] = []
  const walk = (node: PromptNode): void => {
    if (node.type === FILE_NODE) {
      const path = String(node.attrs?.path ?? '')
      if (path && !out.includes(path)) out.push(path)
    }
    for (const child of node.content ?? []) walk(child)
  }
  if (doc) walk(doc)
  return out
}
