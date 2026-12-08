import { describe, expect, it } from 'vitest'

import { createLogger } from '../create-logger.js'
import { Observability } from '../facade.js'

describe('createLogger', () => {
  // Identity, not shape: a fresh BufferedLogger would own a buffer nothing drains, so every
  // DEBUG/INFO/WARN would be discarded with a green deploy and no error.
  it('returns the facade logger when given the facade', () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    expect(createLogger({ serviceName: 'orders', observability: obs })).toBe(obs.logger)
  })

  it('returns the plain Powertools adapter when there is no facade', () => {
    expect(createLogger({ serviceName: 'orders' }).constructor.name).toBe('PowertoolsLoggerAdapter')
  })
})
