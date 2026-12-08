import { AsyncLocalStorage } from 'node:async_hooks'

const API_GLOBAL_KEY = Symbol.for('opentelemetry.js.api.1')
const SPAN_KEY = Symbol.for('OpenTelemetry Context Key SPAN')

/** Immutable key/value context, the shape `@opentelemetry/api`'s BaseContext has. */
class FakeContext {
  readonly #values: ReadonlyMap<symbol, unknown>

  constructor(values: ReadonlyMap<symbol, unknown> = new Map()) {
    this.#values = values
  }

  getValue(key: symbol): unknown {
    return this.#values.get(key)
  }

  setValue(key: symbol, value: unknown): FakeContext {
    return new FakeContext(new Map(this.#values).set(key, value))
  }
}

/** Registers what the layer registers in Lambda: an AsyncLocalStorage context manager on the API's global. */
export const installContextManager = (): (() => void) => {
  const storage = new AsyncLocalStorage<FakeContext>()
  const root = new FakeContext()
  const holder = globalThis as Record<symbol, unknown>

  holder[API_GLOBAL_KEY] = {
    version: '1.9.1',
    context: {
      active: () => {
        return storage.getStore() ?? root
      },
      with: <T>(context: FakeContext, run: () => T): T => {
        return storage.run(context, run)
      },
    },
  }

  return () => {
    delete holder[API_GLOBAL_KEY]
  }
}

export const withActiveSpan = <T>(traceId: string, spanId: string, run: () => T): T => {
  const manager = (
    globalThis as Record<symbol, { context: { active: () => FakeContext; with: <R>(c: FakeContext, r: () => R) => R } }>
  )[API_GLOBAL_KEY]?.context

  if (!manager) {
    throw new Error('installContextManager() first')
  }

  const span = {
    spanContext: () => {
      return { traceId, spanId, traceFlags: 1 }
    },
  }

  return manager.with(manager.active().setValue(SPAN_KEY, span), run)
}

const SINK_GLOBAL_KEY = Symbol.for('observability/node/otel/sink')

/** The span-sink registry lives on `globalThis` (so it survives a duplicated module copy), hence `vi.resetModules()` cannot clear it. */
export const clearOtelSink = (): void => {
  delete (globalThis as Record<symbol, unknown>)[SINK_GLOBAL_KEY]
}

const SPAN_BUDGET_GLOBAL_KEY = Symbol.for('observability/node/otel/span-budget')

/** The span budget reads its env once and keeps its state on `globalThis`; clearing it makes the next use re-read the env. */
export const clearSpanBudget = (): void => {
  delete (globalThis as Record<symbol, unknown>)[SPAN_BUDGET_GLOBAL_KEY]
}

const SPAN_START_SECONDS = 1_700_000_000
const MS_PER_SECOND = 1000
const NANOS_PER_MS = 1e6

export const MONGODB_SCOPE = '@opentelemetry/instrumentation-mongodb'
export const AWS_SDK_SCOPE = '@opentelemetry/instrumentation-aws-sdk'
export const HTTP_SCOPE = '@opentelemetry/instrumentation-http'
export const LAMBDA_SCOPE = '@opentelemetry/instrumentation-aws-lambda'

const OTEL_STATUS_ERROR = 2

export interface FakeSpanOptions {
  name?: string
  scope?: string
  durationMs?: number
  error?: boolean
  kind?: number
}

/** A finished span in the structural `OtelReadableSpan` shape the layer hands to `onEnd`. */
export const fakeSpan = (options: FakeSpanOptions = {}) => {
  const { name = 'mongodb.find', scope = MONGODB_SCOPE, durationMs = 1, error = false, kind = 2 } = options

  return {
    name,
    kind,
    spanContext: () => {
      return { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }
    },
    instrumentationScope: { name: scope },
    startTime: [SPAN_START_SECONDS, 0] as const,
    endTime: [
      SPAN_START_SECONDS + Math.floor(durationMs / MS_PER_SECOND),
      (durationMs % MS_PER_SECOND) * NANOS_PER_MS,
    ] as const,
    ...(error ? { status: { code: OTEL_STATUS_ERROR } } : {}),
  }
}
