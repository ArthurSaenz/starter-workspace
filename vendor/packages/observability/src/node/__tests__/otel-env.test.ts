import { describe, expect, it } from 'vitest'

import { EXEC_WRAPPER_ENV, expectsOtelLayer } from '../otel-env.js'

describe('expectsOtelLayer', () => {
  it('is false when no exec wrapper is set', () => {
    expect(expectsOtelLayer({})).toBe(false)
  })

  it('is false for an unrelated exec wrapper', () => {
    expect(expectsOtelLayer({ [EXEC_WRAPPER_ENV]: '/opt/some-other-wrapper' })).toBe(false)
  })

  it('is true for the upstream otel-handler', () => {
    expect(expectsOtelLayer({ [EXEC_WRAPPER_ENV]: '/opt/otel-handler' })).toBe(true)
  })
})
