import { describe, expect, it } from 'vitest'

import { INTERNAL_METRIC, WEB_VITAL_METRIC } from '../records.js'

// OTel metric naming: lowercase dot-separated segments, at least two, `_` inside a segment.
const METRIC_NAME_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/

describe('first-party metric names', () => {
  it.each(Object.values({ ...INTERNAL_METRIC, ...WEB_VITAL_METRIC }))('%s follows the OTel convention', (name) => {
    expect(name).toMatch(METRIC_NAME_PATTERN)
  })

  it('rejects the camelCase spelling the convention replaced', () => {
    expect('observabilityBufferDropped').not.toMatch(METRIC_NAME_PATTERN)
    expect('LCP').not.toMatch(METRIC_NAME_PATTERN)
  })
})
