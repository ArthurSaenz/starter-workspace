import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { EMPTY_OTEL_CONTEXT, extractInboundW3cContext } from '../inbound-context.js'
import type { OtelContext } from '../inbound-context.js'
import { INBOUND_W3C_ONLY_ENV, installOtelTracerHook } from '../otel-bootstrap.js'
import type { OtelLambdaInstrumentationConfig } from '../otel-bootstrap.js'
import { EXEC_WRAPPER_ENV } from '../otel-env.js'
import { installContextManager } from './otel-context.js'

const SPAN_KEY = Symbol.for('OpenTelemetry Context Key SPAN')
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736'
const SPAN_ID = '00f067aa0ba902b7'
const SAMPLED = 1
const XRAY_FULL = 'Root=1-5759e988-bd862e3fe1be46a994272793;Parent=53995c3f42cd8ad8;Sampled=1'

interface ConfigureHolder {
  configureLambdaInstrumentation?: (config: OtelLambdaInstrumentationConfig) => OtelLambdaInstrumentationConfig
}

const spanContextOf = (context: OtelContext): unknown => {
  return (context.getValue(SPAN_KEY) as { spanContext?: () => unknown } | undefined)?.spanContext?.()
}

const lambdaConfigFor = (flag: string | undefined): OtelLambdaInstrumentationConfig => {
  const env: NodeJS.ProcessEnv = { [EXEC_WRAPPER_ENV]: '/opt/otel-handler' }

  if (flag !== undefined) {
    env[INBOUND_W3C_ONLY_ENV] = flag
  }

  installOtelTracerHook(env)

  const holder = globalThis as ConfigureHolder

  return holder.configureLambdaInstrumentation?.({}) ?? {}
}

afterEach(() => {
  const holder = globalThis as ConfigureHolder & { configureTracer?: unknown }

  delete holder.configureLambdaInstrumentation
  delete holder.configureTracer
})

describe('inbound W3C-only flag', () => {
  it("sets eventContextExtractor only for exactly 'true'", () => {
    expect(lambdaConfigFor('true').eventContextExtractor).toBe(extractInboundW3cContext)
    expect(lambdaConfigFor('false').eventContextExtractor).toBeUndefined()
    expect(lambdaConfigFor(undefined).eventContextExtractor).toBeUndefined()
    expect(lambdaConfigFor('TRUE ').eventContextExtractor).toBeUndefined()
  })

  it('keeps the response hook either way', () => {
    expect(lambdaConfigFor('true').responseHook).toBeTypeOf('function')
    expect(lambdaConfigFor(undefined).responseHook).toBeTypeOf('function')
  })
})

describe('inbound W3C-only context extractor', () => {
  let uninstall: () => void

  beforeEach(() => {
    uninstall = installContextManager()
  })

  afterEach(() => {
    uninstall()
  })

  it('parents on traceparent with a remote span context carrying the header ids and flags', () => {
    const context = extractInboundW3cContext({
      headers: { TraceParent: `00-${TRACE_ID}-${SPAN_ID}-01`, 'X-Amzn-Trace-Id': XRAY_FULL },
    })

    expect(spanContextOf(context)).toEqual({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: SAMPLED, isRemote: true })
  })

  it('carries an unsampled flag through', () => {
    const context = extractInboundW3cContext({ headers: { traceparent: `00-${TRACE_ID}-${SPAN_ID}-00` } })

    expect(spanContextOf(context)).toEqual(expect.objectContaining({ traceFlags: 0 }))
  })

  it.each([
    ['X-Amzn-only', { headers: { 'x-amzn-trace-id': XRAY_FULL } }],
    ['malformed traceparent', { headers: { traceparent: `00-${TRACE_ID}-zz-01` } }],
    ['no headers', {}],
    ['an SQS event', { Records: [{ messageAttributes: {} }] }],
    ['a non-object event', 42],
    ['an undefined event', undefined],
  ])('returns a usable context with no span for %s', (_label, event) => {
    const context = extractInboundW3cContext(event)

    expect(context).toBeDefined()
    expect(context.getValue(SPAN_KEY)).toBeUndefined()
  })

  it('never throws when the headers getter throws', () => {
    const event = {
      get headers(): never {
        throw new Error('hostile event')
      },
    }

    expect(() => {
      return extractInboundW3cContext(event)
    }).not.toThrow()
    expect(extractInboundW3cContext(event).getValue(SPAN_KEY)).toBeUndefined()
  })
})

describe('inbound W3C-only context extractor without the OTel API global', () => {
  it('returns the frozen empty context', () => {
    const context = extractInboundW3cContext({ headers: { traceparent: `00-${TRACE_ID}-${SPAN_ID}-01` } })

    expect(context).toBe(EMPTY_OTEL_CONTEXT)
    expect(Object.isFrozen(context)).toBe(true)
    expect(context.getValue(SPAN_KEY)).toBeUndefined()
    expect(context.setValue(SPAN_KEY, {})).toBe(context)
    expect(context.deleteValue(SPAN_KEY)).toBe(context)
  })
})
