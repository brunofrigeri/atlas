import { describe, expect, it } from 'vitest'
import { allowsWithoutAsking } from '../src/shared/permission'

/**
 * Which tool calls atlas runs without asking.
 *
 * This is the whole of what a permission mode *means* in atlas, because supplying `canUseTool`
 * makes the host the permission authority: the SDK asks about every tool call whatever
 * `permissionMode` says, so a mode that is not honoured here is a mode that does nothing.
 */
describe('allowsWithoutAsking', () => {
  it('asks for everything in the two asking modes', () => {
    for (const tool of ['Bash', 'Edit', 'Write', 'Read', 'WebFetch']) {
      expect(allowsWithoutAsking('default', tool)).toBe(false)
      expect(allowsWithoutAsking('plan', tool)).toBe(false)
    }
  })

  it('runs everything in bypass — which is the point of bypass', () => {
    for (const tool of ['Bash', 'Edit', 'Write', 'Read', 'WebFetch', 'SomeMcpTool']) {
      expect(allowsWithoutAsking('bypassPermissions', tool)).toBe(true)
    }
  })

  it('runs only edits in acceptEdits', () => {
    for (const tool of ['Edit', 'MultiEdit', 'Write', 'NotebookEdit']) {
      expect(allowsWithoutAsking('acceptEdits', tool)).toBe(true)
    }
    for (const tool of ['Bash', 'WebFetch', 'Task']) {
      expect(allowsWithoutAsking('acceptEdits', tool)).toBe(false)
    }
  })

  it('always stops for AskUserQuestion, in every mode', () => {
    // It is not a permission: it is the model asking the person something, and allowing it without
    // an answer hands back an empty one.
    for (const mode of ['default', 'plan', 'acceptEdits', 'bypassPermissions'] as const) {
      expect(allowsWithoutAsking(mode, 'AskUserQuestion')).toBe(false)
    }
  })
})
