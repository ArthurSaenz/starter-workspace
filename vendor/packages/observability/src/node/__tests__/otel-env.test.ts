import { describe, expect, it } from 'vitest'

import { EXEC_WRAPPER_ENV, isOtelLayerExpected } from '../otel-env.js'

describe('isOtelLayerExpected', () => {
  it('is false when no exec wrapper is set', () => {
    expect(isOtelLayerExpected({})).toBe(false)
  })

  it('is false for an unrelated exec wrapper', () => {
    expect(isOtelLayerExpected({ [EXEC_WRAPPER_ENV]: '/opt/some-other-wrapper' })).toBe(false)
  })

  it('is true for the upstream otel-handler', () => {
    expect(isOtelLayerExpected({ [EXEC_WRAPPER_ENV]: '/opt/otel-handler' })).toBe(true)
  })
})
