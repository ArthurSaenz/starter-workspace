import { describe, expect, it } from 'vitest'

import { createErrorDeduper, getErrorFingerprint } from '../error-dedupe.js'

const WINDOW_MS = 10_000

const errorAt = (message: string, frame: string): Error => {
  const error = new Error(message)

  error.stack = `Error: ${message}\n    at ${frame}\n    at caller (app.js:1:1)`

  return error
}

describe('getErrorFingerprint', () => {
  it('is equal for the same throw site and text', () => {
    expect(getErrorFingerprint(errorAt('boom', 'render (a.js:10:5)'))).toBe(
      getErrorFingerprint(errorAt('boom', 'render (a.js:10:5)')),
    )
  })

  it('differs by call site, so two places failing with the same text stay two errors', () => {
    expect(getErrorFingerprint(errorAt('boom', 'render (a.js:10:5)'))).not.toBe(
      getErrorFingerprint(errorAt('boom', 'submit (b.js:3:1)')),
    )
  })

  it('reads a Firefox/Safari `fn@file` frame too', () => {
    const error = new Error('boom')

    error.stack = 'render@a.js:10:5\nsubmit@b.js:3:1'

    expect(getErrorFingerprint(error)).toContain('render@a.js:10:5')
  })
})

describe('createErrorDeduper', () => {
  it('emits the first occurrence and swallows repeats inside the window, counting them', () => {
    const dedupe = createErrorDeduper({ windowMs: WINDOW_MS, maxFingerprints: 10 })

    expect(dedupe('a', 0)).toEqual({ isEmitted: true, suppressedRepeats: 0 })
    expect(dedupe('a', 1_000)).toEqual({ isEmitted: false, suppressedRepeats: 1 })
    expect(dedupe('a', 9_999)).toEqual({ isEmitted: false, suppressedRepeats: 2 })
  })

  it('emits again after the window and reports what it swallowed, then resets the count', () => {
    const dedupe = createErrorDeduper({ windowMs: WINDOW_MS, maxFingerprints: 10 })

    dedupe('a', 0)
    dedupe('a', 1)
    dedupe('a', 2)

    expect(dedupe('a', WINDOW_MS)).toEqual({ isEmitted: true, suppressedRepeats: 2 })
    expect(dedupe('a', WINDOW_MS * 2)).toEqual({ isEmitted: true, suppressedRepeats: 0 })
  })

  it('keeps distinct errors independent', () => {
    const dedupe = createErrorDeduper({ windowMs: WINDOW_MS, maxFingerprints: 10 })

    dedupe('a', 0)

    expect(dedupe('b', 1).isEmitted).toBe(true)
  })

  it('forgets the least recently emitted fingerprint past the bound, so memory stays flat', () => {
    const dedupe = createErrorDeduper({ windowMs: WINDOW_MS, maxFingerprints: 2 })

    dedupe('a', 0)
    dedupe('b', 1)
    dedupe('c', 2)

    // `a` was evicted, so it reads as new; `c` is still remembered
    expect(dedupe('a', 3).isEmitted).toBe(true)
    expect(dedupe('c', 4).isEmitted).toBe(false)
  })
})
