/** Bounded ring buffer of recent user actions, attached to an error as a compact tail; a convenience, not the reconstruction mechanism (that's the `viewId` join). */

export interface Breadcrumb {
  eventType: string
  name: string
  ts: string
}

export interface BreadcrumbRing {
  record: (crumb: Breadcrumb) => void
  /** Oldest → newest. A copy: callers must not mutate the ring. */
  tail: () => Breadcrumb[]
  clear: () => void
}

const MIN_LIMIT = 0

export const createBreadcrumbRing = (limit: number): BreadcrumbRing => {
  const bounded = Math.max(limit, MIN_LIMIT)
  let crumbs: Breadcrumb[] = []

  const record = (crumb: Breadcrumb): void => {
    if (bounded === MIN_LIMIT) return
    crumbs.push(crumb)
    if (crumbs.length > bounded) crumbs = crumbs.slice(crumbs.length - bounded)
  }

  const tail = (): Breadcrumb[] => {
    return [...crumbs]
  }

  const clear = (): void => {
    crumbs = []
  }

  return { record, tail, clear }
}
