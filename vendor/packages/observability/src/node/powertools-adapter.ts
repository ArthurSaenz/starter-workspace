import { Logger as PowertoolsLogger } from '@aws-lambda-powertools/logger'
import type { Context } from 'aws-lambda'

import type { LogLevel } from './interfaces.js'
import type {
  ChildLogLevel,
  LogExtra,
  LogExtraWithError,
  LogLevelName,
  ObservabilityLoggerContract,
  SdkPersistentKey,
  SdkPersistentKeys,
} from './logger-contract.js'

type PowertoolsMethod = 'debug' | 'info' | 'warn' | 'error'

/** FATAL rides `.error()`, never `.critical()`: the prod `?ERROR` filter matches the literal token, so a `"level":"CRITICAL"` line would never page. */
const POWERTOOLS_METHOD: Record<LogLevel, PowertoolsMethod> = {
  DEBUG: 'debug',
  INFO: 'info',
  WARN: 'warn',
  ERROR: 'error',
  FATAL: 'error',
}

/**
 * `LogRecord.payload` is lake-only by design, and its column ships one release before any producer, so
 * no sink may carry an author's `payload` yet. An extra left empty becomes `undefined`, so the line keeps
 * the one-argument shape.
 */
const PAYLOAD_KEY = 'payload'

export const withoutPayload = (extra: object | undefined): Record<string, unknown> | undefined => {
  if (!extra || !Object.hasOwn(extra, PAYLOAD_KEY)) {
    return extra as Record<string, unknown> | undefined
  }

  const rest: Record<string, unknown> = { ...extra }

  Reflect.deleteProperty(rest, PAYLOAD_KEY)

  return Object.keys(rest).length > 0 ? rest : undefined
}

// Any other persistent attribute is the caller's (`appendKeys` typed `any`) and would reach every later
// line unreviewed; Powertools' own Lambda-context fields live outside the persistent attributes.
export const SDK_PERSISTENT_KEY_SET: ReadonlySet<string> = new Set<SdkPersistentKey>([
  'awsRequestId',
  'functionName',
  'traceId',
  'requestId',
  'method',
])

/** Powertools stamps an appended key on every later line, children's included, so the filter runs before it. */
export const pickSdkPersistentKeys = (keys: unknown): SdkPersistentKeys => {
  const picked: Record<string, unknown> = {}

  try {
    for (const [key, value] of Object.entries(keys as object)) {
      if (SDK_PERSISTENT_KEY_SET.has(key)) {
        picked[key] = value
      }
    }
  } catch {
    // A null or hostile argument appends nothing rather than throwing into the caller.
  }

  return picked as SdkPersistentKeys
}

/**
 * The one place a log line reaches the vendor logger, shared by the plain adapter and `BufferedLogger`'s
 * stdout write-through so CloudWatch output cannot diverge between them.
 *
 * `extra` is dropped rather than forwarded as `undefined`: the vendor parameter is a rest tuple, so an
 * explicit `undefined` is not a legal argument. `lakeLevel` goes AFTER the spread: with the spread last,
 * a caller-supplied `extra.lakeLevel` would silently override the true severity.
 */
export const writeToPowertools = (
  powertools: PowertoolsLogger,
  level: LogLevel,
  message: string,
  rawExtra?: object,
): void => {
  const method = POWERTOOLS_METHOD[level]
  const extra = withoutPayload(rawExtra)
  const attributes = level === 'FATAL' ? { ...extra, lakeLevel: 'FATAL' } : extra

  if (attributes) {
    powertools[method](message, attributes)

    return
  }

  powertools[method](message)
}

/**
 * `ObservabilityLoggerContract` over a bare vendor logger, for a service with no observability facade. Three impedance
 * mismatches are absorbed here, and only here:
 *  - the log methods take a REST TUPLE (`[Error | string] | LogAttributes[]`), which no single
 *    optional `Record<string, unknown>` parameter is assignable to in either direction;
 *  - there is no `fatal` — the vendor's nearest severity is `critical`, which does NOT page;
 *  - `createChild` rejects `FATAL` as a level, while the buffered logger reports it.
 */
export class PowertoolsLoggerAdapter<TSeverity = number> implements ObservabilityLoggerContract<TSeverity> {
  readonly #pt: PowertoolsLogger
  readonly #service: string

  constructor(options: { serviceName: string }, powertools?: PowertoolsLogger) {
    this.#service = options.serviceName
    this.#pt = powertools ?? new PowertoolsLogger({ serviceName: options.serviceName })
  }

  debug(message: string, extra?: LogExtra<TSeverity>): void {
    writeToPowertools(this.#pt, 'DEBUG', message, extra)
  }

  info(message: string, extra?: LogExtra<TSeverity>): void {
    writeToPowertools(this.#pt, 'INFO', message, extra)
  }

  warn(message: string, extra?: LogExtraWithError<TSeverity>): void {
    writeToPowertools(this.#pt, 'WARN', message, extra)
  }

  error(message: string, extra?: LogExtraWithError<TSeverity>): void {
    writeToPowertools(this.#pt, 'ERROR', message, extra)
  }

  fatal(message: string, extra?: LogExtraWithError<TSeverity>): void {
    writeToPowertools(this.#pt, 'FATAL', message, extra)
  }

  appendKeys(keys: SdkPersistentKeys): void {
    this.#pt.appendKeys(pickSdkPersistentKeys(keys))
  }

  resetKeys(): void {
    this.#pt.resetKeys()
  }

  addContext(context: unknown): void {
    this.#pt.addContext(context as Context)
  }

  createChild(options?: { logLevel?: ChildLogLevel }): ObservabilityLoggerContract<TSeverity> {
    // Called with no argument when no level is given: `exactOptionalPropertyTypes` rejects an explicit
    // `logLevel: undefined`, and the vendor treats a missing option and an absent one differently only
    // in that the former is not a legal call.
    const child = options?.logLevel ? this.#pt.createChild({ logLevel: options.logLevel }) : this.#pt.createChild()

    return new PowertoolsLoggerAdapter<TSeverity>({ serviceName: this.#service }, child)
  }

  /**
   * Returned unchanged. The vendor's `Uppercase<LogLevel>` is the 7-value half of its 14-value union
   * and is already a subset of `LogLevelName`, so narrowing here would be a no-op — and naming one
   * load-bearing invites a future reader to preserve it.
   */
  getLevelName(): LogLevelName {
    return this.#pt.getLevelName()
  }
}
