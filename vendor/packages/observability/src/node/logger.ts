import { Logger as PowertoolsLogger } from '@aws-lambda-powertools/logger'
import type { Context } from 'aws-lambda'

import { getActiveSpanContext } from './active-span.js'
import { ObservabilityBuffer } from './buffer.js'
import { SEVERITY_NUMBER, SIGNAL } from './interfaces.js'
import type { IObservabilityLogger, LogLevel, LogRecord, LoggerOptions } from './interfaces.js'
import type { LogExtra, LogExtraWithError, SdkPersistentKey, SdkPersistentKeys } from './logger-contract.js'
import { withoutPayload, writeToPowertools } from './powertools-adapter.js'
import { redactContext, scrubText } from './redact.js'
import { UNSERIALIZABLE, normalizeError, scrubErrorDetails, toSafeError, toText } from './safe-error.js'

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  DEBUG: 0,
  INFO: 1,
  WARN: 2,
  ERROR: 3,
  FATAL: 4,
}

/** Ceiling on the lake gating threshold — never above ERROR's weight, so a configured FATAL cannot drop ERROR rows. */
const MAX_GATING_WEIGHT = LEVEL_WEIGHT.ERROR

/**
 * LogRecord fields promoted from accumulated persistent keys to the top level. `awsRequestId` is what
 * handler-kit appends; it lands in `requestId`, which the lake and `v_error_logs` read — left in
 * `context` it kept that column NULL on every row.
 */
const PROMOTED_KEYS = new Set(['traceId', 'requestId', 'awsRequestId', 'method'])

/**
 * The top-level `LogRecord.context` keys besides `data`: what the SDK's own lines write (handler-kit),
 * the routing `severity`, and the one persistent key that is not promoted. A public log call cannot put
 * any other key at the top — the closed `LogExtra` type, and at runtime the fold into `data`.
 * None can hold PII: each is a number, a closed set, a code location, or free text that `scrubText` masks.
 */
export const SDK_CONTEXT_KEYS: readonly string[] = [
  'awsRequestId',
  // Stamped by the domain base class on every child logger (a method name, never caller data); without it
  // every service-layer line would lose the one key that says where it came from.
  'functionName',
  // What the handlers' `Lambda error` line carries: a status number and an enum NAME (never a message).
  // Without them that ERROR row reached the lake as `message="Lambda error"`, `error=NULL`, saying nothing.
  'httpErrorCode',
  'errorType',
  // The mapped error's message — free text, kept only because every context string goes through
  // `scrubText` (`redactContext`), like `error.message`. Not `message`: a Powertools reserved key, dropped
  // from the CloudWatch line with a WARN.
  'errorMessage',
  // A small integer ordinal that routes an ERROR line to an alert channel; how the lake tells a routed
  // summary from a real failure.
  'severity',
  // handler-kit's `Request end` line: a number and a closed set (`returned`/`thrown`).
  'durationMs',
  'outcome',
]

const SDK_CONTEXT_KEY_SET: ReadonlySet<string> = new Set(SDK_CONTEXT_KEYS)

// Any other persistent attribute is the caller's (`appendKeys` typed `any`) and would reach the lake
// unreviewed; Powertools' own Lambda-context fields live outside the persistent attributes.
const SDK_PERSISTENT_KEY_SET: ReadonlySet<string> = new Set<SdkPersistentKey>([
  'awsRequestId',
  'functionName',
  'traceId',
  'requestId',
  'method',
])

/** Public-call keys that stay at the top of the lake context; `error` and `payload` have their own fields. */
const PUBLIC_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set(['severity'])

/**
 * The person/payment class: keys blanked to `[denied]` at any depth, by exact name, case-insensitively.
 * Request carriers hold raw input; the rest is customer data. `email` and `phone` are listed although
 * `scrubText` masks them by shape: a shape check misses a contact in an unusual format. `clientDetails`
 * and `passengers` are denied whole because their items carry a bare `name`, and denying `name` itself
 * would blank every hotel and product name. Credentials need no entry: `isDeniedKey` matches them by fragment.
 */
export const DEFAULT_CONTEXT_DENY_LIST: readonly string[] = [
  'event',
  'body',
  'headers',
  'cookie',
  'cookies',
  'authorization',
  'password',
  'token',
  'apiKey',
  'firstName',
  'lastName',
  'fullName',
  'first_name',
  'last_name',
  'userName',
  'passengerName',
  'customerName',
  'clientDetails',
  'passengers',
  'dateOfBirth',
  'birthDate',
  'dob',
  'passport',
  'passports',
  'passportNumber',
  'passportIssued',
  'passportExpired',
  'personalIdNumber',
  'idNumber',
  'address',
  'fullAddress',
  'cityAddress',
  'sourceIp',
  'ip',
  'clientIp',
  'cardNumber',
  'expiry',
  'email',
  'emails',
  'phone',
]

/**
 * Lake-only renames to the OTel attribute name; CloudWatch keeps the original key. `functionName` holds
 * a code location (`AlpConnector - getData`) and read like the Lambda's own name, which is `service`.
 */
const CONTEXT_KEY_RENAMES: Readonly<Record<string, string>> = { functionName: 'code.function.name' }

const renameContextKeys = (context: Record<string, unknown>): void => {
  for (const [from, to] of Object.entries(CONTEXT_KEY_RENAMES)) {
    if (Object.hasOwn(context, from)) {
      context[to] = context[from]
      delete context[from]
    }
  }
}

/** Powertools levels that would silence `.error()` — and with it the prod `?ERROR` paging filter. */
const LEVELS_ABOVE_ERROR = new Set(['CRITICAL', 'SILENT'])

/**
 * The CloudWatch logger at the level the pre-release `new Logger({ serviceName })` had — Powertools'
 * own env resolution (`POWERTOOLS_LOG_LEVEL`, else INFO), never `OBS_LOG_LEVEL`, which is the LAKE
 * floor: feeding it here turned every non-prod stage's CloudWatch to DEBUG. Capped at ERROR so paging
 * survives any env value.
 */
const createCloudWatchLogger = (serviceName: string): PowertoolsLogger => {
  const powertools = new PowertoolsLogger({ serviceName })

  if (LEVELS_ABOVE_ERROR.has(powertools.getLevelName())) {
    powertools.setLogLevel('ERROR')
  }

  return powertools
}

/** Normalizes `extra` since callers inject this logger typed `any`: an `Error` has no enumerable own properties (so it would otherwise vanish silently), and a string/array would shred into meaningless index keys. Wrapping an `Error` as `{ error }` also routes it into `LogRecord.error`, not into `context`. */
const normalizeExtra = (extra: unknown): Record<string, unknown> | undefined => {
  if (extra === undefined || extra === null) {
    return undefined
  }

  if (extra instanceof Error) {
    return { error: extra }
  }

  if (typeof extra !== 'object' || Array.isArray(extra)) {
    return { extra }
  }

  return extra as Record<string, unknown>
}

/** Bounds the error walk; past either cap the value keeps its top-level-only treatment. */
const SAFE_ERROR_MAX_DEPTH = 4
const SAFE_ERROR_MAX_NODES = 500

interface ErrorWalk {
  visited: number
  readonly ancestors: WeakSet<object>
}

const isPlainObject = (value: object): boolean => {
  const prototype = Object.getPrototypeOf(value) as object | null

  return prototype === Object.prototype || prototype === null
}

const replaceInArray = (value: unknown[], depth: number, walk: ErrorWalk): unknown[] => {
  let copy: unknown[] | undefined

  for (let index = 0; index < value.length && walk.visited < SAFE_ERROR_MAX_NODES; index += 1) {
    const element = value[index]
    const next = replaceErrors(element, depth + 1, walk)

    if (next !== element) {
      copy ??= value.slice()
      copy[index] = next
    }
  }

  return copy ?? value
}

const replaceInObject = (value: object, depth: number, walk: ErrorWalk): object => {
  let copy: Record<string, unknown> | undefined

  for (const key of Object.keys(value)) {
    if (walk.visited >= SAFE_ERROR_MAX_NODES) {
      break
    }

    const member = (value as Record<string, unknown>)[key]
    const next = replaceErrors(member, depth + 1, walk)

    if (next !== member) {
      copy ??= { ...value }
      copy[key] = next
    }
  }

  return copy ?? value
}

/**
 * Copy-on-write: a branch with no Error keeps its reference, so the common line costs a walk, not a copy.
 * Only arrays and plain objects are entered; a class instance (Date, ObjectId) is left as it is.
 */
const replaceErrors = (value: unknown, depth: number, walk: ErrorWalk): unknown => {
  if (!value || typeof value !== 'object' || walk.visited >= SAFE_ERROR_MAX_NODES) {
    return value
  }

  walk.visited += 1

  // Proxy traps (`getPrototypeOf`, `ownKeys`, `get`) run user code; a throw leaves the branch as it was.
  try {
    if (value instanceof Error) {
      return toSafeError(value)
    }
    if (depth > SAFE_ERROR_MAX_DEPTH || walk.ancestors.has(value)) {
      return value
    }

    walk.ancestors.add(value)

    try {
      if (Array.isArray(value)) {
        return replaceInArray(value, depth, walk)
      }

      return isPlainObject(value) ? replaceInObject(value, depth, walk) : value
    } finally {
      walk.ancestors.delete(value)
    }
  } catch {
    return value
  }
}

/**
 * Every `Error` in `extra` becomes the safe shape (`toSafeError`) before EITHER sink sees it. Top-level
 * values always; below that, up to `SAFE_ERROR_MAX_DEPTH` and `SAFE_ERROR_MAX_NODES`, because Powertools
 * serialises a nested error's own properties too (an AxiosError's `config` under `data.err`).
 */
const withSafeErrors = (extra: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
  if (!extra) {
    return extra
  }

  const walk: ErrorWalk = { visited: 0, ancestors: new WeakSet([extra]) }
  let safe: Record<string, unknown> | undefined

  for (const [key, value] of Object.entries(extra)) {
    const next = value instanceof Error ? toSafeError(value) : replaceErrors(value, 1, walk)

    if (next !== value) {
      safe ??= { ...extra }
      safe[key] = next
    }
  }

  return safe ?? extra
}

/**
 * The folding rule, for callers typed `any`: a top-level key the closed type does not name lands in
 * `data`; `data` that is not a plain object is kept as `data.extra`. `data`'s own key wins a clash.
 */
const foldIntoData = (data: unknown, unknownKeys: readonly [string, unknown][]): unknown => {
  if (unknownKeys.length === 0) {
    return data
  }

  // Null prototype: a caller key `__proto__` would otherwise set the prototype and vanish.
  const folded = Object.create(null) as { extra?: unknown; [key: string]: unknown }

  if (data !== undefined) {
    try {
      if (data !== null && typeof data === 'object' && !Array.isArray(data) && isPlainObject(data)) {
        Object.assign(folded, data)
      } else {
        folded.extra = data
      }
    } catch {
      folded.extra = UNSERIALIZABLE
    }
  }

  for (const [key, value] of unknownKeys) {
    if (!Object.hasOwn(folded, key)) {
      folded[key] = value
    }
  }

  return folded
}

/**
 * Lake context = SDK keys + `data` + `severity`, before redaction. Folding is lake-only: the CloudWatch
 * line keeps the caller's shape, because metric filters and the alarm renderer read its top-level keys.
 */
const lakeContextOf = (
  persistent: Record<string, unknown>,
  extra: Record<string, unknown> | undefined,
  sdk: boolean,
): Record<string, unknown> => {
  const merged: { data?: unknown; [key: string]: unknown } = {}

  for (const [key, value] of Object.entries(persistent)) {
    if (!PROMOTED_KEYS.has(key) && SDK_PERSISTENT_KEY_SET.has(key)) {
      merged[key] = value
    }
  }

  let data: unknown
  const unknownKeys: [string, unknown][] = []

  for (const [key, value] of Object.entries(withoutPayload(extra) ?? {})) {
    if (key === 'data') {
      data = value
    } else if (PUBLIC_TOP_LEVEL_KEYS.has(key) || (sdk && SDK_CONTEXT_KEY_SET.has(key))) {
      merged[key] = value
    } else if (key !== 'error') {
      unknownKeys.push([key, value])
    }
  }

  const folded = foldIntoData(data, unknownKeys)

  if (folded !== undefined) {
    merged.data = folded
  }

  return merged
}

/** A record before the buffer stamps its envelope. */
type UnstampedLog = Omit<LogRecord, '_v' | 'eventId' | 'ingestTs'>

type SdkEmit = (logger: BufferedLogger<unknown>, level: LogLevel, message: string, extra: object) => void

/** Bound in `BufferedLogger`'s static block, the only place that may reach the private `#emit`. */
let sdkEmit: SdkEmit | undefined

/**
 * Writes every record through the composed Powertools logger exactly as the pre-release Powertools
 * `Logger` did — CloudWatch output is backward compatible on every stage, layer attached or not — and
 * ALSO pushes a redacted copy to the shared buffer for the lake. The lake is additive, never a
 * replacement for CloudWatch.
 */
export class BufferedLogger<TSeverity = number> implements IObservabilityLogger<TSeverity> {
  static {
    sdkEmit = (logger, level, message, extra) => {
      logger.#emit(level, message, extra, true)
    }
  }

  readonly #powertools: PowertoolsLogger
  readonly #buffer: ObservabilityBuffer
  readonly #service: string
  readonly #appendedKeys = new Set<string>()
  /** The person/payment names, applied at every depth; never mutated, so children share it. */
  readonly #redactionDenyList: readonly string[]
  /**
   * Resolves the current invocation's traceId so records join to that invocation's spans/metrics.
   * Optional so a standalone logger with no tracer still works.
   */
  readonly #getTraceId: (() => string | undefined) | undefined
  /** Absent ⇒ the field is omitted from every record, never written as `''`. */
  readonly #serviceVersion: string | undefined
  readonly #serviceNamespace: string | undefined
  /** Gates the LAKE copy only; CloudWatch is gated by the Powertools instance's own level. */
  #threshold: number
  /** The configured lake level, kept alongside `#threshold` so `getLevelName()` can return it verbatim. */
  #level: LogLevel

  constructor(
    options: LoggerOptions,
    buffer?: ObservabilityBuffer,
    powertools?: PowertoolsLogger,
    getTraceId?: () => string | undefined,
  ) {
    this.#getTraceId = getTraceId
    this.#service = options.serviceName
    this.#serviceVersion = options.serviceVersion
    this.#serviceNamespace = options.serviceNamespace
    this.#buffer = buffer ?? new ObservabilityBuffer()
    // Defaulted, not optional: every key under `data` reaches the lake, so a logger built without a
    // deny-list would write customer names there. An explicit `[]` turns off the names, not the credential class.
    this.#redactionDenyList = options.redactionDenyList ?? DEFAULT_CONTEXT_DENY_LIST
    this.#level = options.logLevel ?? 'DEBUG'
    this.#threshold = Math.min(LEVEL_WEIGHT[this.#level], MAX_GATING_WEIGHT)
    this.#powertools = powertools ?? createCloudWatchLogger(options.serviceName)
  }

  /** The shared buffer — exposed so the facade can drain logs + metrics together. */
  get buffer(): ObservabilityBuffer {
    return this.#buffer
  }

  /** Required by `ObservabilityLoggerContract` — the consumer's domain base class reads this to seed a child logger's level. */
  getLevelName(): LogLevel {
    return this.#level
  }

  debug(message: string, extra?: LogExtra<TSeverity>): void {
    this.#emit('DEBUG', message, extra)
  }

  info(message: string, extra?: LogExtra<TSeverity>): void {
    this.#emit('INFO', message, extra)
  }

  warn(message: string, extra?: LogExtraWithError<TSeverity>): void {
    this.#emit('WARN', message, extra)
  }

  error(message: string, extra?: LogExtraWithError<TSeverity>): void {
    this.#emit('ERROR', message, extra)
  }

  fatal(message: string, extra?: LogExtraWithError<TSeverity>): void {
    this.#emit('FATAL', message, extra)
  }

  appendKeys(keys: SdkPersistentKeys): void {
    for (const key of Object.keys(keys)) {
      this.#appendedKeys.add(key)
    }
    this.#powertools.appendPersistentKeys(keys)
  }

  resetKeys(): void {
    if (this.#appendedKeys.size > 0) {
      this.#powertools.removePersistentKeys([...this.#appendedKeys])
      this.#appendedKeys.clear()
    }
  }

  addContext(context: unknown): void {
    this.#powertools.addContext(context as Context)
  }

  createChild(options?: { logLevel?: LogLevel }): BufferedLogger<TSeverity> {
    const logLevel = options?.logLevel ?? this.#level
    // The child's CloudWatch level is inherited, not taken from `logLevel`: the domain base class passes the
    // parent's `getLevelName()` — the LAKE level — so honouring it would put the whole service layer's
    // CloudWatch on OBS_LOG_LEVEL again.
    const childPowertools = this.#powertools.createChild()

    return new BufferedLogger<TSeverity>(
      {
        serviceName: this.#service,
        logLevel,
        // Threaded, or every child-logger row reaches the lake with a NULL serviceVersion.
        ...(this.#serviceVersion ? { serviceVersion: this.#serviceVersion } : {}),
        ...(this.#serviceNamespace ? { serviceNamespace: this.#serviceNamespace } : {}),
        // Threaded, or a child built with `[]` would silently fall back to the default names, or vice versa.
        redactionDenyList: this.#redactionDenyList,
      },
      this.#buffer,
      childPowertools,
      // Threaded through, or a child logger's records would silently lose their trace correlation.
      this.#getTraceId,
    )
  }

  /**
   * Appended `traceId` wins, else the invocation's. Without the fallback the log↔span join breaks
   * unless every caller remembers `appendKeys({ traceId })`.
   */
  #resolveTraceId(appended: unknown): string | undefined {
    if (typeof appended === 'string' && appended) {
      return appended
    }

    const current = this.#getTraceId?.()

    return typeof current === 'string' && current ? current : undefined
  }

  // `rawExtra` is `unknown` on purpose — composition roots inject this logger typed `any`.
  #emit(level: LogLevel, message: string, rawExtra: unknown, sdk = false): void {
    // Telemetry must never throw into the handler it observes. Each sink is guarded separately so a
    // hostile payload that breaks the lake copy cannot also cost the CloudWatch line, or vice versa.
    let extra: Record<string, unknown> | undefined

    try {
      // Assigned only once sanitized: if this throws, CloudWatch gets the bare message, never the raw `extra`.
      extra = withSafeErrors(normalizeExtra(rawExtra))

      // `enabled` first: with no extension attached the record would only be discarded at the flush.
      if (this.#buffer.enabled && LEVEL_WEIGHT[level] >= this.#threshold) {
        this.#buffer.push(this.#toRecord(level, message, extra, sdk))
      }
    } catch {
      // lake copy lost; the stdout path below still runs
    }

    this.#writeThrough(level, message, extra)
  }

  #toRecord(level: LogLevel, message: string, extra: Record<string, unknown> | undefined, sdk: boolean): UnstampedLog {
    const keys = this.#powertools.getPersistentLogAttributes() as {
      traceId?: unknown
      method?: unknown
      requestId?: unknown
      awsRequestId?: unknown
      [key: string]: unknown
    }

    const errorSource = (extra as { error?: unknown } | undefined)?.error

    // Enforce the LogRecord.context PII contract: deny by key at any depth, then string scrubbing.
    const context = redactContext(lakeContextOf(keys, extra, sdk), undefined, this.#redactionDenyList)

    renameContextKeys(context)

    const record: UnstampedLog = {
      // Stated, not inferred: the transform routes on this rather than duck-typing `level` + `message`.
      signal: SIGNAL.Logs,
      service: this.#service,
      origin: 'backend',
      ts: new Date().toISOString(),
      level,
      // Derived from `level`, never passed in — the two cannot drift.
      severityNumber: SEVERITY_NUMBER[level],
      message: scrubText(typeof message === 'string' ? message : toText(message)),
    }

    const traceId = this.#resolveTraceId(keys.traceId)

    if (traceId) {
      record.traceId = traceId
    }

    // OTel's logs data model carries TraceId AND SpanId: the innermost span active where the log was
    // written, so a line inside a Mongo call joins to that call's span, not just the invocation.
    // OMITTED, not `undefined`: an explicit `undefined` fails `exactOptionalPropertyTypes` and would
    // cost a `"spanId":null` leaf per log line at rest.
    const spanId = getActiveSpanContext()?.spanId

    if (spanId) {
      record.spanId = spanId
    }

    // `scopeName` is deliberately NOT stamped here — reserved for a second producer (interfaces.ts).
    if (this.#serviceVersion) {
      record.serviceVersion = this.#serviceVersion
    }
    if (this.#serviceNamespace) {
      record.serviceNamespace = this.#serviceNamespace
    }

    const method = keys.method

    if (typeof method === 'string') {
      record.method = method
    }

    const requestId = keys.requestId ?? keys.awsRequestId

    if (typeof requestId === 'string') {
      record.requestId = requestId
    }

    // Normalize + scrub a passed `error` at any level — it must not vanish just because it's below ERROR.
    const error = normalizeError(errorSource)

    if (error) {
      record.error = scrubErrorDetails(error)
    }

    if (Object.keys(context).length > 0) {
      record.context = context
    }

    return record
  }

  /** Same shape as `PowertoolsLoggerAdapter` writes, so CloudWatch matches the pre-release Powertools logs and the prod `?ERROR` filters keep paging. */
  #writeThrough(level: LogLevel, message: unknown, extra: Record<string, unknown> | undefined): void {
    const text = typeof message === 'string' ? message : toText(message)

    try {
      writeToPowertools(this.#powertools, level, text, extra)
    } catch {
      // A throwing getter in `extra` must not cost the line itself.
      try {
        writeToPowertools(this.#powertools, level, text)
      } catch {
        // never fail the request over its own log line
      }
    }
  }
}

/**
 * The SDK's own lines (handler-kit): their keys (`httpErrorCode`, `durationMs`, …) stay at the top of
 * the lake context, which the closed `LogExtra` type gives no public caller. Not exported from `index.ts`.
 */
export const emitSdkLine = <TSeverity>(
  logger: BufferedLogger<TSeverity>,
  level: LogLevel,
  message: string,
  extra: object,
): void => {
  sdkEmit?.(logger as BufferedLogger<unknown>, level, message, extra)
}
