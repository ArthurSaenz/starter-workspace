// A structural copy of the consumer's domain logger contract, so this package imports nothing from the
// project that uses it. A consumer proves the two still match with a two-way assignability check in its
// own tests; a drift then fails that consumer's type check, not a call site at runtime.
//
// Two ladders exist behind the seam and no single union satisfies both: the Powertools ladder has no
// `FATAL` and rejects it as a child level, while the buffered logger reports `FATAL` from `getLevelName()`.
// So the READ side and the WRITE side are typed separately.
import type { PayloadEntry } from './payload.js'

/** READ side. Superset of both ladders — every implementation's `getLevelName()` return is a subset. */
export type LogLevelName = 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL' | 'CRITICAL' | 'SILENT'

/** WRITE side. The intersection both implementations accept as a child level. */
export type ChildLogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'

/** Named producer parts (a request, a response). Lake-only; both sinks drop it until the producer release. */
export type LogPayloadInput = Readonly<Record<string, PayloadEntry>>

/**
 * The closed argument of a log line. Caller keys go under `data`; a top-level key the type does not name
 * is a compile error. `TSeverity` is the project's alert-routing type (an ordinal), injected so this
 * package names no project's enum.
 */
export interface LogExtra<TSeverity = number> {
  data?: Record<string, unknown>
  severity?: TSeverity
  payload?: LogPayloadInput
}

/** `error` only from WARN up: an exception on an INFO line hides a failure below the paging filter. */
export interface LogExtraWithError<TSeverity = number> extends LogExtra<TSeverity> {
  error?: unknown
}

/** The persistent keys the SDK and its consumers append; any other appended key never reaches the lake. */
export type SdkPersistentKey = 'awsRequestId' | 'functionName' | 'traceId' | 'requestId' | 'method'

export type SdkPersistentKeys = Partial<Record<SdkPersistentKey, string>>

export interface ObservabilityLoggerContract<TSeverity = number> {
  debug: (message: string, extra?: LogExtra<TSeverity>) => void
  info: (message: string, extra?: LogExtra<TSeverity>) => void
  warn: (message: string, extra?: LogExtraWithError<TSeverity>) => void
  error: (message: string, extra?: LogExtraWithError<TSeverity>) => void
  /** REQUIRED. Powertools has no `fatal`, so the adapter supplies it — routed to `error`, never `critical`. */
  fatal: (message: string, extra?: LogExtraWithError<TSeverity>) => void

  appendKeys: (keys: SdkPersistentKeys) => void
  resetKeys: () => void
  addContext: (context: unknown) => void
  createChild: (options?: { logLevel?: ChildLogLevel }) => ObservabilityLoggerContract<TSeverity>
  getLevelName: () => LogLevelName
}
