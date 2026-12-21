import type { JSX } from 'react'
import ReactMarkdown from 'react-markdown'
import rehypeSanitize from 'rehype-sanitize'
import remarkGfm from 'remark-gfm'

/**
 * The one markdown renderer (SPEC §2).
 *
 * Everything it renders was written by a model or read off disk, so both of the SPEC's layers
 * apply: `rehype-sanitize` here, and `nodeIntegration: false` + `sandbox: true` on the window. Raw
 * HTML is disabled — `react-markdown` ignores it unless `rehype-raw` is added, and it will not be.
 *
 * Links open in the real browser: `setWindowOpenHandler` in main sends `https://` to
 * `shell.openExternal` and denies everything else, so an `<a>` here cannot navigate the renderer.
 */
export function Markdown({ children }: { children: string }): JSX.Element {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeSanitize]}>
        {children}
      </ReactMarkdown>
    </div>
  )
}
