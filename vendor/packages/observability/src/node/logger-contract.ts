// A structural copy of the consumer's domain logger contract, so this package imports nothing from the
// project that uses it. A consumer proves the two still match with a two-way assignability check in its
// own tests; a drift then fails that consumer's type check, not a call site at runtime.
//
// Two ladders exist behind the seam and no single union satisfies both: the Powertools ladder has no
// `FATAL` and rejects it as a child level, while the buffered logger reports `FATAL` from `getLevelName()`.
// So the READ side and the WRITE side are typed separately.

/** READ side. Superset of both ladders — every implementation's `getLevelName()` return is a subset. */
export type LogLevelName = 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL' | 'CRITICAL' | 'SILENT'

/** WRITE side. The intersection both implementations accept as a child level. */
export type ChildLogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'

export interface ObservabilityLoggerContract {
  debug: (message: string, extra?: Record<string, unknown>) => void
  info: (message: string, extra?: Record<string, unknown>) => void
  warn: (message: string, extra?: Record<string, unknown>) => void
  error: (message: string, extra?: Record<string, unknown>) => void
  /** REQUIRED. Powertools has no `fatal`, so the adapter supplies it — routed to `error`, never `critical`. */
  fatal: (message: string, extra?: Record<string, unknown>) => void

  appendKeys: (keys: Record<string, unknown>) => void
  resetKeys: () => void
  addContext: (context: unknown) => void
  createChild: (options?: { logLevel?: ChildLogLevel }) => ObservabilityLoggerContract
  getLevelName: () => LogLevelName
}
