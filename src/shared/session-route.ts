/**
 * Where a session lives in the app, as a route.
 *
 * Shared on purpose. The renderer needs it to open a session from a list, and main needs it to hand
 * a catch-up session links it can cite — and a link that disagrees with the router is a link that
 * opens the wrong conversation, or nothing at all.
 */
export interface SessionPlacement {
  id: string
  projectId: string
  subProjectId?: string | null
  ticketId: string | null
}

/** The route the hierarchy would have used to reach this session (see the router in `App.tsx`). */
export function sessionRoute(session: SessionPlacement): string {
  const query = `?session=${session.id}`
  if (session.ticketId && session.subProjectId) {
    return `/p/${session.projectId}/s/${session.subProjectId}/t/${session.ticketId}${query}`
  }
  if (session.ticketId) return `/p/${session.projectId}/t/${session.ticketId}${query}`
  return `/p/${session.projectId}/sessions${query}`
}

/**
 * The same route as something a markdown link can hold.
 *
 * A hash link, because the app is a `createHashRouter` and because a relative link survives
 * `rehype-sanitize` untouched — no scheme to allow, and nothing that could become an `https://`
 * link to somewhere else.
 */
export function sessionLink(session: SessionPlacement): string {
  return `#${sessionRoute(session)}`
}
