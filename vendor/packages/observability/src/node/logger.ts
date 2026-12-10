import { Logger as PowertoolsLogger } from '@aws-lambda-powertools/logger'
import type { Context } from 'aws-lambda'

import { getActiveSpanContext } from './active-span.js'
import { ObservabilityBuffer } from './buffer.js'
import { SEVERITY_NUMBER, SIGNAL } from './interfaces.js'
import type { IObservabilityLogger, LogErrorDetails, LogLevel, LogRecord, LoggerOptions } from './interfaces.js'
import { withoutPayload, writeToPowertools } from './powertools-adapter.js'
import { redactContext, scrubText } from './redact.js'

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
 * The `LogRecord.context` keys every project admits: the ones this package writes itself. A project's
 * own keys go in `ObservabilityConfig.contextAllowList`, appended to these — adding one is a reviewed change.
 * None can hold PII: each is a number, a closed set, a code location, or free text that `scrubText` masks.
 */
export const BASE_CONTEXT_ALLOW_LIST: readonly string[] = [
  'awsRequestId',
  // Stamped by the domain base class on every child logger (a method name, never caller data); without it
  // every service-layer line would lose the one key that says where it came from.
  'functionName',
  // What the handlers' `Lambda error` line carries: a status number and an enum NAME (never a message).
  // Without them that ERROR row reached the lake as `message="Lambda error"`, `error=NULL`, saying nothing.
  'httpErrorCode',
  'errorType',
  // The same line's `retErr.message` — free text, admitted only because every context string goes through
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

/**
 * Keys blanked to `[denied]` at any depth, case-insensitively. Request carriers hold raw input;
 * the rest is customer data that no pattern can recognise (an email or a phone needs no entry here:
 * `scrubText` masks those by shape). `clientDetails` and `passengers` are denied whole because their
 * items carry a bare `name`, and denying `name` itself would blank every hotel and product name.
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

/**
 * Dropped at any depth of a non-Error cause: callers attach whole HTTP responses as `cause`
 * (alp-connector.ts), whose `data` held the supplier's access_token and whose `config` holds its headers.
 */
const HTTP_PAYLOAD_KEYS = new Set(['config', 'request', 'headers', 'data'])

const UNSERIALIZABLE = '[unserializable]'
const CYCLE = '[cycle]'

/** `String()` runs user code (`toString`, `Symbol.toPrimitive`) and throws on a null-prototype object. */
const toText = (value: unknown): string => {
  try {
    return String(value)
  } catch {
    return UNSERIALIZABLE
  }
}

/**
 * `JSON.stringify` throws on a cycle or a BigInt and returns `undefined` for a function/symbol — any of
 * which, unguarded, escaped `logger.error()` INTO the customer handler. The visited set also flags a
 * shared non-cyclic reference as `[cycle]`; acceptable for a diagnostic `cause` string.
 */
const stringifyCause = (cause: unknown): string => {
  try {
    const seen = new WeakSet<object>()

    const json = JSON.stringify(cause, (key, value: unknown) => {
      if (HTTP_PAYLOAD_KEYS.has(key)) {
        return undefined
      }
      if (typeof value === 'bigint') {
        return value.toString()
      }
      if (value && typeof value === 'object') {
        if (seen.has(value)) {
          return CYCLE
        }
        seen.add(value)
      }

      return value
    })

    return json ?? toText(cause)
  } catch {
    return toText(cause)
  }
}

/** Bounds a wrapper loop or a pathological chain; each level costs one `name: message` segment. */
const MAX_CAUSE_DEPTH = 3

/**
 * An `Error` cause is described by its name and message only, never `JSON.stringify`: an AxiosError's
 * `toJSON()` returns the request config, i.e. the supplier's Authorization header and the request body.
 */
const describeCause = (cause: unknown, depth: number): string => {
  if (typeof cause === 'string') {
    return cause
  }
  if (!(cause instanceof Error)) {
    return stringifyCause(cause)
  }

  const line = `${toText(cause.name)}: ${toText(cause.message)}`

  if (cause.cause === undefined || depth >= MAX_CAUSE_DEPTH) {
    return line
  }

  return `${line} <- ${describeCause(cause.cause, depth + 1)}`
}

const errorFromInstance = (error: Error): LogErrorDetails => {
  const details: LogErrorDetails = { name: toText(error.name), message: toText(error.message) }

  if (error.stack) {
    details.stack = toText(error.stack)
  }
  if (error.cause !== undefined) {
    details.cause = describeCause(error.cause, 1)
  }

  return details
}

/** Single choke point for scrubbing `error` fields — `cause` bypasses the context allow-list, so an unscrubbed one is unretractable from the 180-day lake. */
const scrubErrorDetails = (error: LogErrorDetails): LogErrorDetails => {
  error.message = scrubText(error.message)

  if (error.stack) {
    error.stack = scrubText(error.stack)
  }
  if (error.cause) {
    error.cause = scrubText(error.cause)
  }

  return error
}

const errorFromObject = (source: {
  name?: unknown
  message?: unknown
  cause?: unknown
  stack?: unknown
}): LogErrorDetails => {
  const details: LogErrorDetails = {
    name: typeof source.name === 'string' ? source.name : 'Error',
    message: typeof source.message === 'string' ? source.message : toText(source.message),
  }

  if (typeof source.cause === 'string') {
    details.cause = source.cause
  }
  if (typeof source.stack === 'string') {
    details.stack = source.stack
  }

  return details
}

/** Normalizes `extra` since callers inject this logger typed `any`: an `Error` has no enumerable own properties (so it would otherwise vanish silently), and a string/array would shred into meaningless index keys. Wrapping an `Error` as `{ error }` also routes it into `LogRecord.error`, bypassing the `context` allow-list. */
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

/** Getters and Proxy traps on a caller's error run user code; a throw here yields an identifiable placeholder rather than escaping into the handler. */
const normalizeError = (value: unknown): LogErrorDetails | undefined => {
  try {
    if (value instanceof Error) {
      return errorFromInstance(value)
    }
    if (value && typeof value === 'object' && 'message' in value) {
      return errorFromObject(value)
    }
  } catch {
    return { name: 'Error', message: UNSERIALIZABLE }
  }

  return undefined
}

interface HttpErrorDetails {
  httpStatus?: number
  httpMethod?: string
  httpUrl?: string
}

interface AxiosLikeError {
  isAxiosError?: unknown
  config?: { method?: unknown; url?: unknown; baseURL?: unknown }
  response?: { status?: unknown }
}

/** What a failed outbound call may say about itself: status, method, scrubbed URL. Headers and bodies stay out. */
const httpDetailsOf = (error: Error): HttpErrorDetails => {
  const source = error as AxiosLikeError

  if (source.isAxiosError !== true) {
    return {}
  }

  const details: HttpErrorDetails = {}
  const status = source.response?.status
  const { method, url, baseURL } = source.config ?? {}

  if (typeof status === 'number') {
    details.httpStatus = status
  }
  if (typeof method === 'string') {
    details.httpMethod = method.toUpperCase()
  }
  if (typeof url === 'string') {
    const absolute = /^https?:\/\//i.test(url) || typeof baseURL !== 'string' ? url : `${baseURL}${url}`

    details.httpUrl = scrubText(absolute)
  }

  return details
}

/**
 * Every top-level `Error` value in `extra` becomes the allow-listed, scrubbed shape before EITHER sink sees
 * it. Powertools serializes an error's own enumerable properties, and an AxiosError's include `config`
 * (supplier credentials, request body) — so the CloudWatch line must not receive the instance itself.
 */
const withSafeErrors = (extra: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
  if (!extra) {
    return extra
  }

  let safe: Record<string, unknown> | undefined

  for (const [key, value] of Object.entries(extra)) {
    if (value instanceof Error) {
      safe ??= { ...extra }
      safe[key] = {
        ...scrubErrorDetails(normalizeError(value) ?? { name: 'Error', message: UNSERIALIZABLE }),
        ...httpDetailsOf(value),
      }
    }
  }

  return safe ?? extra
}

/** A record before the buffer stamps its envelope. */
type UnstampedLog = Omit<LogRecord, '_v' | 'eventId' | 'ingestTs'>

/**
 * Writes every record through the composed Powertools logger exactly as the pre-release Powertools
 * `Logger` did — CloudWatch output is backward compatible on every stage, layer attached or not — and
 * ALSO pushes a redacted copy to the shared buffer for the lake. The lake is additive, never a
 * replacement for CloudWatch.
 */
export class BufferedLogger implements IObservabilityLogger {
  readonly #powertools: PowertoolsLogger
  readonly #buffer: ObservabilityBuffer
  readonly #service: string
  readonly #appendedKeys = new Set<string>()
  /** Always set: the caller's list or `BASE_CONTEXT_ALLOW_LIST` — a deny-list never removes it. Never mutated, so children share it. */
  readonly #redactionAllowList: readonly string[]
  /** Applied on top of the allow-list, at every depth; never a substitute for it. */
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
    // A deny-list used to REPLACE the allow-list, which made every facade consumer fail-open. The two
    // now compose: the allow-list stays fail-closed and the deny-list marks keys inside what survives.
    // Defaulted, not optional: a caller's allow-list may admit a free-form key such as `data`, so a
    // logger built without a deny-list would write customer names to the lake. An explicit `[]` still opts out.
    this.#redactionDenyList = options.redactionDenyList ?? DEFAULT_CONTEXT_DENY_LIST
    this.#redactionAllowList = options.redactionAllowList ?? BASE_CONTEXT_ALLOW_LIST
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

  debug(message: string, extra?: Record<string, unknown>): void {
    this.#emit('DEBUG', message, extra)
  }

  info(message: string, extra?: Record<string, unknown>): void {
    this.#emit('INFO', message, extra)
  }

  warn(message: string, extra?: Record<string, unknown>): void {
    this.#emit('WARN', message, extra)
  }

  error(message: string, extra?: Record<string, unknown>): void {
    this.#emit('ERROR', message, extra)
  }

  fatal(message: string, extra?: Record<string, unknown>): void {
    this.#emit('FATAL', message, extra)
  }

  appendKeys(keys: Record<string, unknown>): void {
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

  createChild(options?: { logLevel?: LogLevel }): IObservabilityLogger {
    const logLevel = options?.logLevel ?? this.#level
    // The child's CloudWatch level is inherited, not taken from `logLevel`: the domain base class passes the
    // parent's `getLevelName()` — the LAKE level — so honouring it would put the whole service layer's
    // CloudWatch on OBS_LOG_LEVEL again.
    const childPowertools = this.#powertools.createChild()

    return new BufferedLogger(
      {
        serviceName: this.#service,
        logLevel,
        // Threaded, or every child-logger row reaches the lake with a NULL serviceVersion.
        ...(this.#serviceVersion ? { serviceVersion: this.#serviceVersion } : {}),
        ...(this.#serviceNamespace ? { serviceNamespace: this.#serviceNamespace } : {}),
        // Both lists must be threaded, or a child would silently fall back to the deny-by-default
        // allow-list and strip context the caller configured it to capture.
        redactionAllowList: this.#redactionAllowList,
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
  #emit(level: LogLevel, message: string, rawExtra?: unknown): void {
    // Telemetry must never throw into the handler it observes. Each sink is guarded separately so a
    // hostile payload that breaks the lake copy cannot also cost the CloudWatch line, or vice versa.
    let extra: Record<string, unknown> | undefined

    try {
      // Assigned only once sanitized: if this throws, CloudWatch gets the bare message, never the raw `extra`.
      extra = withSafeErrors(normalizeExtra(rawExtra))

      // `enabled` first: with no extension attached the record would only be discarded at the flush.
      if (this.#buffer.enabled && LEVEL_WEIGHT[level] >= this.#threshold) {
        this.#buffer.push(this.#toRecord(level, message, extra))
      }
    } catch {
      // lake copy lost; the stdout path below still runs
    }

    this.#writeThrough(level, message, extra)
  }

  #toRecord(level: LogLevel, message: string, extra: Record<string, unknown> | undefined): UnstampedLog {
    const keys = this.#powertools.getPersistentLogAttributes() as {
      traceId?: unknown
      method?: unknown
      requestId?: unknown
      awsRequestId?: unknown
      [key: string]: unknown
    }

    const merged: Record<string, unknown> = {}

    for (const [key, value] of Object.entries(keys)) {
      if (!PROMOTED_KEYS.has(key)) {
        merged[key] = value
      }
    }

    const errorSource = (extra as { error?: unknown } | undefined)?.error

    // `payload` is skipped so an allow-list that admits the key cannot carry it into `context` either.
    for (const [key, value] of Object.entries(withoutPayload(extra) ?? {})) {
      if (key !== 'error') {
        merged[key] = value
      }
    }

    // Enforce the LogRecord.context PII contract: allow-list, then deny-list, then string scrubbing.
    const context = redactContext(merged, this.#redactionAllowList, this.#redactionDenyList)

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
