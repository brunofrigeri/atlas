import type { JSX } from 'react'
import { useNavigate } from 'react-router-dom'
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
  const navigate = useNavigate()

  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeSanitize]}
        components={{
          /*
           * A link to somewhere inside atlas goes through the router. Catch-up sessions cite other
           * sessions as `#/p/…` hash links, and letting the browser take one would reload the whole
           * renderer to reach a screen that is already mounted — losing every live session's stream
           * on the way there.
           *
           * Anything else is left exactly as it was: an external link, handled by
           * `setWindowOpenHandler` in main, which allows `https://` and denies the rest.
           */
          a: ({ href, children: label, ...rest }) =>
            href?.startsWith('#/') ? (
              <a
                href={href}
                className="inlink"
                onClick={(event) => {
                  event.preventDefault()
                  navigate(href.slice(1))
                }}
                {...rest}
              >
                {label}
              </a>
            ) : (
              <a href={href} {...rest}>
                {label}
              </a>
            ),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  )
}
