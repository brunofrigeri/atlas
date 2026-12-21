import type { JSX } from 'react'
import { Modal } from './Modal'

/**
 * The keyboard map, `⌘/`.
 *
 * It lists what actually works, and nothing else. A help sheet that promises a shortcut the build
 * does not have is worse than no help sheet: it sends someone looking for a bug in their own
 * fingers.
 */
const KEYS: { group: string; rows: [string, string][] }[] = [
  {
    group: 'Anywhere',
    rows: [
      ['⌘K', 'command palette — jump, resume, run'],
      ['⌘/', 'this map'],
      ['⌘[', 'back'],
      ['⌘1 … ⌘9', 'switch between this screen’s sessions'],
    ],
  },
  {
    group: 'In a chat',
    rows: [
      ['⌘↵', 'send'],
      ['Esc Esc', 'interrupt the turn — pressed twice, so a stray Esc never kills a turn'],
      ['A / D', 'approve or deny, while an approval is on screen'],
    ],
  },
  {
    group: 'In the palette',
    rows: [
      ['↑ ↓', 'move'],
      ['↵', 'run'],
      ['Esc', 'close'],
    ],
  },
]

export function KeyboardMap({ onClose }: { onClose: () => void }): JSX.Element {
  return (
    <Modal
      title="Keyboard"
      subtitle="Everything below works in this build."
      onClose={onClose}
      width={560}
    >
      {KEYS.map((section) => (
        <div key={section.group}>
          <div className="block-h">{section.group}</div>
          <div className="kv keys">
            {section.rows.map(([key, what]) => (
              <Row key={key} k={key} v={what} />
            ))}
          </div>
        </div>
      ))}
    </Modal>
  )
}

function Row({ k, v }: { k: string; v: string }): JSX.Element {
  return (
    <>
      <div className="mono">{k}</div>
      <div>{v}</div>
    </>
  )
}
