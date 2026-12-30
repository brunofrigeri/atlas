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

/**
 * One level of list nesting, in the prompt text. Two spaces, which is what every markdown parser
 * reads as "inside the item above" without being wide enough to push a nested sentence off the line.
 */
const NEST = '  '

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
  return (
    blocksOf(doc, 0)
      .join('\n')
      // Whitespace nobody meant: a line that ends in spaces, and more than one blank line in a row.
      .replace(/[ \t]+$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  )
}

/**
 * The block structure of the document, as lines of markdown.
 *
 * Lists are the reason this is not a flat join. A bullet list in the composer *is* a bullet list in
 * the message, so it has to leave as one — the alternative, which this module used to do, is to
 * flatten the items into bare sentences and silently drop the structure the writer put there.
 *
 * `depth` is list nesting only. Indentation is reconstructed here, from the shape of the document,
 * rather than carried over from the editor: whatever tabs and spaces someone pressed while writing,
 * what the model receives is indentation that means something.
 */
function blocksOf(node: PromptNode, depth: number): string[] {
  switch (node.type) {
    case 'doc':
      return (node.content ?? []).flatMap((child) => blocksOf(child, depth))
    case 'bulletList':
    case 'orderedList':
      return itemsOf(node, depth)
    default:
      // A paragraph is one line — except for the `hardBreak`s inside it, which are lines too.
      return dedent(inlineOf(node)).split('\n')
  }
}

function itemsOf(list: PromptNode, depth: number): string[] {
  const ordered = list.type === 'orderedList'
  const start = Number(list.attrs?.start ?? 1)
  const pad = NEST.repeat(depth)
  const out: string[] = []

  ;(list.content ?? []).forEach((item, index) => {
    const marker = ordered ? `${start + index}. ` : '- '
    // Continuation lines line up under the item's text, not under its bullet: that is what keeps a
    // two-sentence bullet one bullet rather than two.
    const hanging = ' '.repeat(marker.length)
    let first = true

    for (const child of item.content ?? []) {
      if (child.type === 'bulletList' || child.type === 'orderedList') {
        // A nested list indents itself; prefixing it again here would double the indentation.
        out.push(...blocksOf(child, depth + 1))
        continue
      }
      for (const line of blocksOf(child, depth)) {
        out.push(`${pad}${first ? marker : hanging}${line}`)
        first = false
      }
    }

    // An item someone opened and left empty is still a line they made.
    if (first) out.push(`${pad}${marker}`)
  })

  return out
}

/**
 * Drop the indentation a line was written with.
 *
 * Tab and Shift+Tab move you through a list; pressed anywhere else they put real whitespace in the
 * document, and so does pasting indented text. None of it should reach the model as leading
 * whitespace — four accidental spaces in front of a sentence is a code block to a markdown reader.
 * The indentation that *does* survive is the kind `itemsOf` puts back.
 */
function dedent(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/^[ \t]+/, ''))
    .join('\n')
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
