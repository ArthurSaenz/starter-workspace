import type { Context } from 'aws-lambda'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'

import { toAtRestRecord } from '../at-rest.js'
import { ObservabilityBuffer } from '../buffer.js'
import { createLogger } from '../create-logger.js'
import type { LogRecord } from '../interfaces.js'
import type { LogExtra, LogExtraWithError, ObservabilityLoggerContract } from '../logger-contract.js'
import { BufferedLogger } from '../logger.js'
import { redactPayload } from '../payload.js'
import { PowertoolsLoggerAdapter } from '../powertools-adapter.js'
import { redactContext } from '../redact.js'
import { captureStderr } from './capture-stderr.js'

const SAFE_ERROR_KEYS = ['name', 'message', 'cause', 'stack', 'httpStatus', 'httpMethod', 'httpUrl']
const SAFE_ERROR_NODE_CAP = 500
const LONG_ARRAY_LENGTH = 10_000
const HTTP_BAD_GATEWAY = 502

const powertoolsDouble = () => {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    getPersistentLogAttributes: vi.fn(() => {
      return {}
    }),
  }
}

const drainOne = (buffer: ObservabilityBuffer): LogRecord => {
  const [record] = buffer.drain() as LogRecord[]

  if (!record) {
    throw new Error('no record drained')
  }

  return record
}

/** Every credential an outbound client error carries, each marked so a leak is one substring away. */
class AxiosLikeError extends Error {
  override name = 'AxiosError'
  readonly isAxiosError = true
  readonly config = {
    method: 'post',
    url: 'https://api.example.com/v1/book',
    headers: { Authorization: 'Bearer LEAK-AUTH-HEADER' },
    data: '{"secret":"LEAK-REQUEST-BODY"}',
  }

  readonly request = { _header: 'LEAK-RAW-REQUEST' }
  readonly response = { status: HTTP_BAD_GATEWAY, headers: { 'set-cookie': 'LEAK-COOKIE' }, data: 'LEAK-RESPONSE' }
  readonly headers = { authorization: 'LEAK-HEADERS' }

  constructor() {
    super('Request failed with status code 502')
    this.stack = 'AxiosError: Request failed with status code 502\n    at call (/var/task/x.js:1:1)'
  }
}

// The real Powertools logger writes to stdout/stderr; the lines are not under test here unless captured.
beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  vi.spyOn(process.stderr, 'write').mockReturnValue(true)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('the closed argument type', () => {
  it('rejects an unknown top-level key and `error` below WARN; accepts error, data and severity from WARN', () => {
    const logger = new BufferedLogger({ serviceName: 'svc.js' }, new ObservabilityBuffer())
    const contract: ObservabilityLoggerContract = logger
    const error = new Error('boom')

    // @ts-expect-error -- caller keys go under `data`
    logger.info('x', { orderId: 1 })
    // @ts-expect-error -- the same on the contract a domain class holds
    contract.info('x', { orderId: 1 })
    // @ts-expect-error -- `error` only from WARN up
    logger.info('x', { error })
    // @ts-expect-error -- the same on debug
    contract.debug('x', { error })

    logger.error('x', { error, data: { orderId: 1 }, severity: 2 })
    contract.warn('x', { error, data: { orderId: 1 }, severity: 2 })
    contract.fatal('x', { error })

    expectTypeOf<ObservabilityLoggerContract['info']>().parameter(1).toEqualTypeOf<LogExtra | undefined>()
    expectTypeOf<ObservabilityLoggerContract['error']>().parameter(1).toEqualTypeOf<LogExtraWithError | undefined>()
    expect(logger.getLevelName()).toBe('DEBUG')
  })

  it('types payload as named entries and appendKeys as the SDK persistent keys', () => {
    const logger = new BufferedLogger({ serviceName: 'svc.js' }, new ObservabilityBuffer())

    logger.info('x', { payload: { response: { kind: 'json', status: 200, body: { ok: true } } } })
    // @ts-expect-error -- a payload entry is a `PayloadEntry`, never a bare value
    logger.info('x', { payload: { response: 'raw' } })

    logger.appendKeys({ awsRequestId: 'req-1', functionName: 'Repo - find' })
    // @ts-expect-error -- any other key would reach the lake unreviewed
    logger.appendKeys({ customerId: 'c-1' })

    expect(logger.getLevelName()).toBe('DEBUG')
  })

  it('threads TSeverity through createLogger and the adapter', () => {
    const SEVERITY = { Low: 1, High: 2 } as const

    type Severity = (typeof SEVERITY)[keyof typeof SEVERITY]

    const plain = createLogger<Severity>({ serviceName: 'svc.js' })
    const adapter = new PowertoolsLoggerAdapter<Severity>({ serviceName: 'svc.js' }, powertoolsDouble() as never)

    expectTypeOf(plain).toEqualTypeOf<ObservabilityLoggerContract<Severity>>()
    expectTypeOf(adapter.createChild).returns.toEqualTypeOf<ObservabilityLoggerContract<Severity>>()

    adapter.error('routed', { severity: SEVERITY.High })
    // @ts-expect-error -- 3 is not a member of the project's severity type
    adapter.error('routed', { severity: 3 })

    expect(plain.getLevelName()).toBeDefined()
  })
})

describe('the folding rule (callers typed `any`)', () => {
  // Lake-only: the CloudWatch line keeps the caller's shape, so its metric filters and alarm renderer
  // read the same keys as before.
  it('folds { orderId: 1, data: { a: 1 } } into context.data; CloudWatch keeps the caller shape', () => {
    const powertools = powertoolsDouble()
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js' }, buffer, powertools as never)

    logger.info('x', { orderId: 1, data: { a: 1 } } as never)

    const record = drainOne(buffer)
    // Destructured, not indexed — `dot-notation` and `noPropertyAccessFromIndexSignature` disagree on a string map.
    const { data: atRestData } = (toAtRestRecord(record) as { context?: Record<string, string> }).context ?? {}

    expect(record.context).toEqual({ data: { a: 1, orderId: 1 } })
    expect(atRestData).toBe('{"a":1,"orderId":1}')
    expect(powertools.info).toHaveBeenCalledWith('x', { orderId: 1, data: { a: 1 } })
  })

  it('wraps a data value that is not a plain object as data.extra', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js' }, buffer, powertoolsDouble() as never)

    logger.info('x', { data: 'free text', orderId: 1 } as never)
    logger.info('x', { data: [1, 2], orderId: 1 } as never)

    const [text, list] = buffer.drain() as LogRecord[]

    expect(text?.context).toEqual({ data: { extra: 'free text', orderId: 1 } })
    expect(list?.context).toEqual({ data: { extra: [1, 2], orderId: 1 } })
  })

  it('leaves error and severity at the top level', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js' }, buffer, powertoolsDouble() as never)

    logger.error('x', { error: new Error('boom'), severity: 3, orderId: 1 } as never)

    const record = drainOne(buffer)

    expect(record.error).toMatchObject({ name: 'Error', message: 'boom' })
    expect(record.context).toEqual({ severity: 3, data: { orderId: 1 } })
  })
})

describe('persistent keys', () => {
  it('admits no appended key outside the SDK set, and nothing from a Lambda context', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js' }, buffer)

    const lambdaContext = {
      functionName: 'orders-api',
      functionVersion: '$LATEST',
      invokedFunctionArn: 'arn:aws:lambda:eu-west-1:123456789012:function:orders-api',
      memoryLimitInMB: '128',
      awsRequestId: 'req-1',
      getRemainingTimeInMillis: () => {
        return 1000
      },
    } as unknown as Context

    logger.appendKeys({ foo: 'x' } as never)
    logger.addContext(lambdaContext)
    logger.info('x')

    expect(drainOne(buffer).context).toBeUndefined()
  })

  it('keeps an appended functionName, renamed to code.function.name', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js' }, buffer)

    logger.appendKeys({ functionName: 'Repo - find' })
    logger.info('x')

    expect(drainOne(buffer).context).toEqual({ 'code.function.name': 'Repo - find' })
  })
})

describe('deny matching (context and payload, one classifier)', () => {
  const CREDENTIAL_KEYS = ['client_secret', 'access_token', 'x-api-token', 'creditCardToken', 'dataToken']

  it.each(CREDENTIAL_KEYS)('denies %s under data at any depth', (key) => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js' }, buffer)

    logger.info('x', { data: { [key]: 'LEAK', nested: { list: [{ [key]: 'LEAK' }] } } })

    const record = drainOne(buffer)

    expect(record.context).toEqual({ data: { [key]: '[denied]', nested: { list: [{ [key]: '[denied]' }] } } })
    expect(JSON.stringify(record)).not.toContain('LEAK')
  })

  it('keeps the pagination and accounting exceptions and a hotel name', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js' }, buffer)
    const kept = { pageToken: 'p-2', next_token: 'n-3', tokenCount: 42, tokenType: 'Bearer', name: 'Royal Beach' }

    logger.info('x', { data: kept })

    expect(drainOne(buffer).context).toEqual({ data: kept })
  })

  it('denies the same keys in a payload entry', () => {
    const body = { client_secret: 'LEAK', 'x-api-token': 'LEAK', pageToken: 'p-2', name: 'Royal Beach', ip: 'LEAK' }
    const { response = '' } = redactPayload({ response: { kind: 'json', body } })

    expect(JSON.parse(response)).toEqual({
      body: {
        client_secret: '[denied]',
        'x-api-token': '[denied]',
        pageToken: 'p-2',
        name: 'Royal Beach',
        ip: '[denied]',
      },
    })
  })
})

describe('errors at any depth', () => {
  const keysOf = (value: unknown): string[] => {
    return Object.keys(value as object)
  }

  it('shows a nested AxiosError under data.err in neither sink beyond the safe shape', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js' }, buffer)

    const lines = captureStderr(() => {
      logger.error('booking call failed', { data: { err: new AxiosLikeError() } })
    })

    const line = JSON.parse(lines[0] ?? '{}') as { data?: { err?: unknown } }
    const record = drainOne(buffer)
    const { data: lakeData } = record.context ?? {}
    const lakeError = (lakeData as { err?: unknown } | undefined)?.err

    for (const err of [line.data?.err, lakeError]) {
      expect(err).toMatchObject({
        name: 'AxiosError',
        message: 'Request failed with status code 502',
        httpStatus: HTTP_BAD_GATEWAY,
        httpMethod: 'POST',
        httpUrl: 'https://api.example.com/v1/book',
      })
      expect(SAFE_ERROR_KEYS).toEqual(expect.arrayContaining(keysOf(err)))
    }

    expect(lines[0]).not.toContain('LEAK')
    expect(JSON.stringify(record)).not.toContain('LEAK')
  })

  it('stops the walk at the node cap on a 10,000-element data array, without throwing', () => {
    let reads = 0

    const items = Array.from({ length: LONG_ARRAY_LENGTH }, (_, index) => {
      return { index }
    })

    const counted = new Proxy(items, {
      get: (target, property, receiver) => {
        if (typeof property === 'string' && /^\d+$/.test(property)) {
          reads += 1
        }

        return Reflect.get(target, property, receiver) as unknown
      },
    })

    // No lake copy and no serialising sink: every element read below is the error walk's own.
    const logger = new BufferedLogger(
      { serviceName: 'svc.js' },
      new ObservabilityBuffer({
        isEnabled: () => {
          return false
        },
      }),
      powertoolsDouble() as never,
    )

    expect(() => {
      logger.error('bulk', { data: { items: counted } })
    }).not.toThrow()
    expect(reads).toBeLessThanOrEqual(SAFE_ERROR_NODE_CAP)
  })

  it('replaces an Error before the cap; past it the lake copy still gets the safe shape', () => {
    const powertools = powertoolsDouble()
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js' }, buffer, powertools as never)

    const items: unknown[] = Array.from({ length: LONG_ARRAY_LENGTH }, (_, index) => {
      return { index }
    })

    items[0] = new AxiosLikeError()
    items[LONG_ARRAY_LENGTH - 1] = new AxiosLikeError()

    logger.error('bulk', { data: { items } })

    const written = powertools.error.mock.calls[0]?.[1] as { data: { items: unknown[] } }
    const { data: lakeData } = drainOne(buffer).context ?? {}
    const lakeItems = (lakeData as { items: unknown[] }).items

    expect(written.data.items[0]).not.toBeInstanceOf(Error)
    expect(written.data.items[LONG_ARRAY_LENGTH - 1]).toBeInstanceOf(Error)
    expect(lakeItems[LONG_ARRAY_LENGTH - 1]).toMatchObject({ name: 'AxiosError', httpStatus: HTTP_BAD_GATEWAY })
  })

  it('walks containers to depth 4: an Error under the fifth level reaches the sink untouched', () => {
    const powertools = powertoolsDouble()
    const logger = new BufferedLogger({ serviceName: 'svc.js' }, new ObservabilityBuffer(), powertools as never)

    logger.error('deep', { data: { a: { b: { c: { err: new Error('in reach') } } } } })
    logger.error('deeper', { data: { a: { b: { c: { d: { err: new Error('past reach') } } } } } })

    const inReach = powertools.error.mock.calls[0]?.[1] as { data: { a: { b: { c: { err: unknown } } } } }
    const pastReach = powertools.error.mock.calls[1]?.[1] as { data: { a: { b: { c: { d: { err: unknown } } } } } }

    expect(inReach.data.a.b.c.err).toEqual({ name: 'Error', message: 'in reach', stack: expect.any(String) })
    expect(pastReach.data.a.b.c.d.err).toBeInstanceOf(Error)
  })

  it('makes redactContext (deepScrub) turn a nested Error into the safe shape', () => {
    const context = redactContext({ data: { err: new AxiosLikeError() } }, undefined, [])
    const { data } = context
    const err = (data as { err?: unknown }).err

    expect(err).toMatchObject({ name: 'AxiosError', httpStatus: HTTP_BAD_GATEWAY })
    expect(SAFE_ERROR_KEYS).toEqual(expect.arrayContaining(keysOf(err)))
    expect(JSON.stringify(context)).not.toContain('LEAK')
  })
})
