import process from 'node:process'
import { afterEach, beforeEach } from 'vitest'

import { EXEC_WRAPPER_ENV } from '../otel-env.js'

/**
 * Not a suite — a helper. Puts the enclosing `describe` in the layer-attached mode, so CloudWatch
 * backward compatibility is proven there too, not only off-gate where the lake has no receiver.
 */
export const useLayerExpected = (): void => {
  let previous: string | undefined

  beforeEach(() => {
    previous = process.env[EXEC_WRAPPER_ENV]
    process.env[EXEC_WRAPPER_ENV] = '/opt/otel-handler'
  })

  afterEach(() => {
    if (previous === undefined) {
      delete process.env[EXEC_WRAPPER_ENV]
    } else {
      process.env[EXEC_WRAPPER_ENV] = previous
    }
  })
}
