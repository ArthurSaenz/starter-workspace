/** Node subpath barrel, separate from `./web` — keeps backend-only deps out of the frontend module graph. */

export { getActiveTraceparent } from './active-span.js'
export { matchesServiceSegment, SERVICE_SEGMENT, toAtRestRecord, toFlatStringMap } from './at-rest.js'
export { createLogger } from './create-logger.js'
export { Observability } from './facade.js'
export {
  createHandlerKit,
  type HandlerKit,
  type HandlerKitContext,
  type HandlerKitOptions,
  type LambdaFn,
  type MappedError,
  type TaskOnError,
  type TaskOptions,
} from './handler-kit.js'
export { withObservability } from './handler.js'
// Explicit, not `export *`: this names what consumers actually import (the collector, the transform
// and the metasearch seam test are the only ones outside this package), so a type added to
// `interfaces.ts` is not public until it is listed here.
export {
  type CollectorPayload,
  type CollectorResult,
  type FrontendEvent,
  type InteractionRecord,
  type InteractionType,
  INTERNAL_METRIC,
  type LogErrorDetails,
  type LogLevel,
  type LogRecord,
  METRIC_KIND,
  METRIC_TEMPORALITY,
  METRIC_UNIT,
  type MetricKind,
  type MetricRecord,
  type MetricUnit,
  SCHEMA_VERSION,
  SEVERITY_NUMBER,
  SIGNAL,
  type SignalType,
} from './interfaces.js'
export { handOverRecords } from './local-transport.js'
export type {
  LogExtra,
  LogExtraWithError,
  LogPayloadInput,
  ObservabilityLoggerContract,
  SdkPersistentKey,
  SdkPersistentKeys,
} from './logger-contract.js'
export { BufferedLogger, DEFAULT_CONTEXT_DENY_LIST, SDK_CONTEXT_KEYS } from './logger.js'
export { installOtelTracerHook } from './otel-bootstrap.js'
export {
  type CachedModeResolver,
  type CachedModeResolverOptions,
  createCachedModeResolver,
  parsePayloadMode,
  type PayloadMode,
} from './payload-mode.js'
export type { PayloadBodyKind, PayloadEntry } from './payload.js'
export { boundRecordSize, type CollectorRecord } from './record-size.js'
export { redactContext, scrubText, stripUrlQuery } from './redact.js'
