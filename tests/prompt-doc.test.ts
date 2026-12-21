import { describe, expect, it } from 'vitest'
import { COMMAND_NODE, docToPrompt, FILE_NODE, referencedFiles } from '../src/shared/prompt-doc'

/**
 * What the editor sends. The pills are a nicety; this is the contract — if a node serialises
 * wrongly, the model is quietly asked a different question than the one on screen.
 */

const doc = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        { type: COMMAND_NODE, attrs: { name: 'code-review' } },
        { type: 'text', text: ' look at ' },
        { type: FILE_NODE, attrs: { path: 'src/main/db.ts' } },
        { type: 'text', text: ' and ' },
        { type: FILE_NODE, attrs: { path: 'src/main/db.ts' } },
      ],
    },
  ],
}

describe('docToPrompt', () => {
  it('serialises pills back to the tokens claude expects', () => {
    expect(docToPrompt(doc)).toBe('/code-review look at @src/main/db.ts and @src/main/db.ts')
  })

  it('turns paragraphs and hard breaks into newlines', () => {
    expect(
      docToPrompt({
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'first' }] },
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'second' },
              { type: 'hardBreak' },
              { type: 'text', text: 'third' },
            ],
          },
        ],
      }),
    ).toBe('first\nsecond\nthird')
  })

  it('is empty for an empty editor rather than a stray newline', () => {
    expect(docToPrompt({ type: 'doc', content: [{ type: 'paragraph' }] })).toBe('')
    expect(docToPrompt(null)).toBe('')
  })

  it('keeps the words inside a node type it does not know', () => {
    // Losing a sentence silently is the worst thing this module could do.
    expect(
      docToPrompt({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'blockquote', content: [{ type: 'text', text: 'kept' }] }],
          },
        ],
      }),
    ).toBe('kept')
  })
})

describe('referencedFiles', () => {
  it('lists each referenced file once, in order', () => {
    expect(referencedFiles(doc)).toEqual(['src/main/db.ts'])
  })
})
