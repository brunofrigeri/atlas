import { describe, expect, it } from 'vitest'
import { ticketKeyOf } from '../src/shared/ticket-key'

describe('ticketKeyOf', () => {
  it('reads the key a slash command is run on', () => {
    expect(ticketKeyOf('/work SCHED-4717')).toBe('SCHED-4717')
    expect(ticketKeyOf('/sxsw-workstream SCHED-123 and then the PR')).toBe('SCHED-123')
  })

  it('reads a bare key at the front', () => {
    expect(ticketKeyOf('SCHED-4823 — pick this up where it stopped')).toBe('SCHED-4823')
    expect(ticketKeyOf('  ENG-7 ')).toBe('ENG-7')
  })

  it('ignores a key mentioned in passing: a reference is not a subject', () => {
    expect(ticketKeyOf('this is the same bug as SCHED-1200')).toBeNull()
    expect(ticketKeyOf('/work on the venue join, see SCHED-1200')).toBeNull()
  })

  it('is not fooled by things that only look like keys', () => {
    expect(ticketKeyOf('utf-8 encoding is wrong')).toBeNull()
    expect(ticketKeyOf('/clear')).toBeNull()
    expect(ticketKeyOf('')).toBeNull()
  })
})
