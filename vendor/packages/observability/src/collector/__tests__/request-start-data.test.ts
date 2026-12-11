import { describe, expect, it } from 'vitest'

import { collectorStartData } from '../request-start-data.js'

describe('collectorStartData', () => {
  it.each(['cors', 'no-cors', 'navigate', 'same-origin', 'websocket'])('passes the known mode %s through', (mode) => {
    expect(collectorStartData({ headers: { 'sec-fetch-mode': mode } })).toEqual({ secFetchMode: mode })
  })

  it('reads the header in any casing', () => {
    expect(collectorStartData({ headers: { 'Sec-Fetch-Mode': 'no-cors' } })).toEqual({ secFetchMode: 'no-cors' })
  })

  it.each([
    ['an unknown value', 'free text from the caller'],
    ['a different casing of a known value', 'NO-CORS'],
  ])('folds %s into other', (_label, mode) => {
    expect(collectorStartData({ headers: { 'sec-fetch-mode': mode } })).toEqual({ secFetchMode: 'other' })
  })

  it.each([
    ['the header is absent', { headers: {} }],
    ['the event has no headers', {}],
    ['the event is undefined', undefined],
  ])('omits the field when %s', (_label, event) => {
    expect(collectorStartData(event)).toEqual({})
  })
})
