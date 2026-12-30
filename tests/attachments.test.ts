import { describe, expect, it } from 'vitest'
import { basename, isAbsolute, join } from 'node:path'
import { safeName } from '../src/main/attachments'

/**
 * The filename of a dropped file comes from outside atlas, and it is joined to a directory path.
 * That makes this the one piece of the attachment code whose failure mode is a written file
 * somewhere nobody asked for, rather than a wrong pixel.
 */
describe('safeName', () => {
  it('keeps an ordinary filename as it is', () => {
    expect(safeName('Screenshot 2026-12-29.png')).toBe('Screenshot-2026-12-29.png')
  })

  it('cannot climb out of the directory it is joined to', () => {
    for (const hostile of [
      '../../.ssh/authorized_keys',
      '..\\..\\windows\\system32\\drivers\\etc\\hosts',
      '/etc/passwd',
      '....//....//escaped.txt',
      '..',
    ]) {
      const safe = safeName(hostile)
      expect(safe).not.toContain('/')
      expect(safe).not.toContain('\\')
      expect(isAbsolute(safe)).toBe(false)
      // The real test: joined to a directory, it still *is* in that directory.
      const joined = join('/tmp/atlas/attachments/s1', safe)
      expect(joined.startsWith('/tmp/atlas/attachments/s1/')).toBe(true)
      expect(basename(joined)).toBe(safe)
    }
  })

  it('never produces a hidden file, or nothing at all', () => {
    expect(safeName('.bashrc')).toBe('bashrc')
    // A clipboard image arrives with no name; `///` leaves nothing behind either.
    expect(safeName('')).toBe('pasted')
    expect(safeName('///')).toBe('pasted')
  })
})
