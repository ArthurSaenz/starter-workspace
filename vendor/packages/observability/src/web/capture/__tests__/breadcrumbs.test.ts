import { describe, expect, it } from 'vitest'

import { createBreadcrumbRing } from '../breadcrumbs.js'

const crumb = (name: string) => {
  return { eventType: 'click', name, ts: '2026-03-19T14:05:00.000Z' }
}

describe('createBreadcrumbRing', () => {
  it('keeps only the newest `limit` crumbs, oldest first', () => {
    const ring = createBreadcrumbRing(3)

    for (const name of ['a', 'b', 'c', 'd', 'e']) ring.record(crumb(name))

    const names = ring.tail().map((item) => {
      return item.name
    })

    expect(names).toEqual(['c', 'd', 'e'])
  })

  it('returns a copy so a caller cannot mutate the ring', () => {
    const ring = createBreadcrumbRing(2)

    ring.record(crumb('a'))
    ring.tail().push(crumb('injected'))

    expect(ring.tail()).toHaveLength(1)
  })

  it('records nothing when the limit is zero (an explicit opt-out)', () => {
    const ring = createBreadcrumbRing(0)

    ring.record(crumb('a'))
    expect(ring.tail()).toEqual([])
  })

  it('clears on teardown', () => {
    const ring = createBreadcrumbRing(5)

    ring.record(crumb('a'))
    ring.clear()

    expect(ring.tail()).toEqual([])
  })
})
