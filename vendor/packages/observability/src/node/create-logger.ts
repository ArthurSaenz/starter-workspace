import type { Observability } from './facade.js'
import type { ObservabilityLoggerContract } from './logger-contract.js'
import { PowertoolsLoggerAdapter } from './powertools-adapter.js'

/**
 * The one construction site for a domain logger. With a facade it returns the facade's logger rather
 * than a fresh `BufferedLogger`, because a bare one owns a buffer nothing drains: `withObservability`
 * flushes only the facade's buffer. `check-createlogger-facade.mjs` is what stops a layer-attached
 * service from reaching the plain-Powertools fallback.
 */
export const createLogger = <TSeverity = number>(options: {
  serviceName: string
  observability?: Observability<TSeverity>
}): ObservabilityLoggerContract<TSeverity> => {
  return options.observability?.logger ?? new PowertoolsLoggerAdapter<TSeverity>({ serviceName: options.serviceName })
}
