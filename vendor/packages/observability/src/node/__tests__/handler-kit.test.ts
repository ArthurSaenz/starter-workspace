import type {
  APIGatewayProxyEvent,
  APIGatewayProxyHandler,
  APIGatewayProxyResult,
  Context,
  SQSBatchResponse,
  SQSEvent,
  SQSHandler,
} from 'aws-lambda'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createHandlerKit } from '../handler-kit.js'
import type { HandlerKitContext } from '../handler-kit.js'
import { METRIC_KIND, METRIC_UNIT } from '../interfaces.js'
import { useLayerExpected } from './layer-env.js'

const IMPORT_META_URL = 'file:///var/task/src/controllers_lambda/julyoOrderSearch.js'

const REQUEST_ID = 'req-1'

const LAMBDA_CONTEXT = { awsRequestId: REQUEST_ID } as Context

const ERROR_STATUS = 418

const ERROR_BODY = { type: 'TEAPOT', message: 'short and stout' }

interface ErrorResponse {
  statusCode: number
  body: string
}

const NAMESPACE = 'acme'

const kit = createHandlerKit({
  namespace: NAMESPACE,
  contextAllowList: [],
  mapError: () => {
    return { status: ERROR_STATUS, body: ERROR_BODY, type: ERROR_BODY.type, message: ERROR_BODY.message }
  },
  errorResponse: (status, body): ErrorResponse => {
    return { statusCode: status, body: JSON.stringify(body) }
  },
})

const spyOnContext = (ctx: HandlerKitContext) => {
  return {
    appendKeys: vi.spyOn(ctx.logger, 'appendKeys'),
    info: vi.spyOn(ctx.logger, 'info'),
    error: vi.spyOn(ctx.logger, 'error'),
    flush: vi.spyOn(ctx.obs, 'flush'),
  }
}

const createCtx = () => {
  const ctx = kit.context(IMPORT_META_URL)

  return { ctx, spies: spyOnContext(ctx) }
}

const LAMBDA_ERROR_LINE = (error: unknown) => {
  return [
    'Lambda error',
    {
      error,
      httpErrorCode: ERROR_STATUS,
      retErr: ERROR_BODY,
      errorType: ERROR_BODY.type,
      errorMessage: ERROR_BODY.message,
    },
  ]
}

const REQUEST_END_LINE = (outcome: 'returned' | 'thrown', statusCode?: number) => {
  return ['Request end', { durationMs: expect.any(Number), outcome, data: { statusCode } }]
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createHandlerKit', () => {
  it('context: serviceName is the basename the controllers computed', () => {
    const { obs, logger } = kit.context(IMPORT_META_URL)

    expect(obs.spanSink.service).toBe(path.basename(IMPORT_META_URL))
    expect(obs.spanSink.service).toBe('julyoOrderSearch.js')
    expect(logger).toBe(obs.logger)
  })

  it('api: success runs keys → start → fn → end, then flushes', async () => {
    const { ctx, spies } = createCtx()
    const order: string[] = []

    const fn = vi.fn(async () => {
      order.push('fn')

      return { statusCode: 200, body: 'ok' }
    })

    spies.info.mockImplementation((message) => {
      order.push(message)
    })
    spies.flush.mockImplementation(async () => {
      order.push('flush')
    })

    const result = await kit.api(ctx, fn)({ a: 1 }, LAMBDA_CONTEXT)

    expect(result).toEqual({ statusCode: 200, body: 'ok' })
    expect(fn).toHaveBeenCalledWith({ a: 1 }, LAMBDA_CONTEXT)
    expect(spies.appendKeys).toHaveBeenCalledWith({ awsRequestId: REQUEST_ID })
    expect(spies.info.mock.calls).toEqual([
      ['Request start', { data: { awsRequestId: REQUEST_ID } }],
      REQUEST_END_LINE('returned', 200),
    ])
    expect(order).toEqual(['Request start', 'fn', 'Request end', 'flush'])
    expect(spies.error).not.toHaveBeenCalled()
  })

  it('api: start line carries the route template and method, never the concrete path', async () => {
    const { ctx, spies } = createCtx()
    const event = { resource: '/orders/{id}', path: '/orders/42', httpMethod: 'GET' }

    await kit.api(ctx, async () => {
      return { statusCode: 200, body: 'ok' }
    })(event, LAMBDA_CONTEXT)

    expect(spies.info).toHaveBeenCalledWith('Request start', {
      data: { awsRequestId: REQUEST_ID, route: '/orders/{id}', method: 'GET' },
    })
  })

  it('api: falls back to noRequestId', async () => {
    const { ctx, spies } = createCtx()

    await kit.api(ctx, async () => {
      return 'ok'
    })({}, {} as Context)

    expect(spies.appendKeys).toHaveBeenCalledWith({ awsRequestId: 'noRequestId' })
    expect(spies.info).toHaveBeenCalledWith('Request start', { data: { awsRequestId: 'noRequestId' } })
  })

  it('api: a throw logs the mapped Lambda error and returns errorResponse(status, body)', async () => {
    const { ctx, spies } = createCtx()
    const boom = new Error('boom')
    let flushedAfterEnd = false

    spies.flush.mockImplementation(async () => {
      flushedAfterEnd = spies.info.mock.calls.at(-1)?.[0] === 'Request end'
    })

    const result = await kit.api(ctx, async () => {
      throw boom
    })({}, LAMBDA_CONTEXT)

    expect(result).toEqual({ statusCode: ERROR_STATUS, body: JSON.stringify(ERROR_BODY) })
    expect(spies.error.mock.calls).toEqual([LAMBDA_ERROR_LINE(boom)])
    expect(spies.info.mock.calls.at(-1)).toEqual(REQUEST_END_LINE('returned', ERROR_STATUS))
    expect(spies.flush).toHaveBeenCalledTimes(1)
    expect(flushedAfterEnd).toBe(true)
  })

  it('api: mapError receives the raw thrown value', async () => {
    const mapError = vi.fn(() => {
      return { status: 500, body: {} }
    })

    const localKit = createHandlerKit({
      namespace: NAMESPACE,
      contextAllowList: [],
      mapError,
      errorResponse: (status) => {
        return status
      },
    })

    const ctx = localKit.context(IMPORT_META_URL)
    const errorSpy = vi.spyOn(ctx.logger, 'error')
    const thrown = { not: 'an Error' }

    const result = await localKit.api(ctx, async () => {
      throw thrown
    })({}, LAMBDA_CONTEXT)

    expect(result).toBe(500)
    expect(mapError).toHaveBeenCalledWith(thrown)
    expect(errorSpy).toHaveBeenCalledWith('Lambda error', {
      error: thrown,
      httpErrorCode: 500,
      retErr: {},
      errorType: undefined,
      errorMessage: undefined,
    })
  })

  it('task: passes an SQSBatchResponse through untouched', async () => {
    const { ctx, spies } = createCtx()
    const response: SQSBatchResponse = { batchItemFailures: [{ itemIdentifier: 'm-1' }] }

    const result = await kit.task(
      ctx,
      async () => {
        return response
      },
      { onError: 'swallow' },
    )({ Records: [] } as SQSEvent, LAMBDA_CONTEXT)

    expect(result).toBe(response)
    expect(spies.flush).toHaveBeenCalledTimes(1)
  })

  it('task: passes a custom result through untouched', async () => {
    const { ctx } = createCtx()
    const report = { runId: 'r', count: 3 }

    const result = await kit.task(
      ctx,
      async () => {
        return report
      },
      { onError: 'rethrow' },
    )({}, LAMBDA_CONTEXT)

    expect(result).toBe(report)
  })

  it('task: startData merges under data next to awsRequestId', async () => {
    const { ctx, spies } = createCtx()
    const event = { Records: [] } as unknown as SQSEvent

    await kit.task(
      ctx,
      async () => {
        return undefined
      },
      {
        onError: 'swallow',
        startData: (received) => {
          return { event: received }
        },
      },
    )(event, LAMBDA_CONTEXT)

    expect(spies.info).toHaveBeenCalledWith('Request start', { data: { awsRequestId: REQUEST_ID, event } })
  })

  it('task: without startData the start line carries only awsRequestId', async () => {
    const { ctx, spies } = createCtx()

    await kit.task(
      ctx,
      async () => {
        return undefined
      },
      { onError: 'swallow' },
    )({}, LAMBDA_CONTEXT)

    expect(spies.info).toHaveBeenCalledWith('Request start', { data: { awsRequestId: REQUEST_ID } })
  })

  it('task swallow: logs the Lambda error, returns undefined, flushes', async () => {
    const { ctx, spies } = createCtx()
    const boom = new Error('boom')

    const result = await kit.task(
      ctx,
      async (): Promise<SQSBatchResponse> => {
        throw boom
      },
      { onError: 'swallow' },
    )({}, LAMBDA_CONTEXT)

    expect(result).toBeUndefined()
    expect(spies.error.mock.calls).toEqual([LAMBDA_ERROR_LINE(boom)])
    expect(spies.info.mock.calls.at(-1)).toEqual(REQUEST_END_LINE('returned'))
    expect(spies.flush).toHaveBeenCalledTimes(1)
  })

  it('task rethrow: logs the Lambda error, rethrows the same error, flush awaited first', async () => {
    const { ctx, spies } = createCtx()
    const boom = new Error('boom')
    let flushed = false

    spies.flush.mockImplementation(async () => {
      await Promise.resolve()
      flushed = true
    })

    await expect(
      kit.task(
        ctx,
        async () => {
          throw boom
        },
        { onError: 'rethrow' },
      )({}, LAMBDA_CONTEXT),
    ).rejects.toBe(boom)

    expect(flushed).toBe(true)
    expect(spies.error.mock.calls).toEqual([LAMBDA_ERROR_LINE(boom)])
    expect(spies.info.mock.calls.at(-1)).toEqual(REQUEST_END_LINE('thrown'))
  })

  it('raw: keys and start/end only; errors propagate without a Lambda error line', async () => {
    const { ctx, spies } = createCtx()
    const boom = new Error('boom')

    await expect(
      kit.raw(ctx, async () => {
        throw boom
      })({}, LAMBDA_CONTEXT),
    ).rejects.toBe(boom)

    expect(spies.appendKeys).toHaveBeenCalledWith({ awsRequestId: REQUEST_ID })
    expect(spies.info.mock.calls).toEqual([
      ['Request start', { data: { awsRequestId: REQUEST_ID } }],
      REQUEST_END_LINE('thrown'),
    ])
    expect(spies.error).not.toHaveBeenCalled()
    expect(spies.flush).toHaveBeenCalledTimes(1)
  })

  it('raw: success passes the result through and flushes', async () => {
    const { ctx, spies } = createCtx()

    const result = await kit.raw(ctx, async () => {
      return 'raw-ok'
    })({}, LAMBDA_CONTEXT)

    expect(result).toBe('raw-ok')
    expect(spies.flush).toHaveBeenCalledTimes(1)
  })

  it('kit handlers are assignable to the aws-lambda handler types apps export', () => {
    const apiKit = createHandlerKit({
      namespace: NAMESPACE,
      contextAllowList: [],
      mapError: () => {
        return { status: 500, body: {} }
      },
      errorResponse: (status, body): APIGatewayProxyResult => {
        return { statusCode: status, body: JSON.stringify(body) }
      },
    })

    const ctx = apiKit.context(IMPORT_META_URL)

    const apiHandler: APIGatewayProxyHandler = apiKit.api(ctx, async (_event: APIGatewayProxyEvent) => {
      return { statusCode: 200, body: '' }
    })

    const sqsHandler: SQSHandler = apiKit.task(
      ctx,
      async (_event: SQSEvent): Promise<SQSBatchResponse> => {
        return { batchItemFailures: [] }
      },
      { onError: 'swallow' },
    )

    const voidSqsHandler: SQSHandler = apiKit.task(
      ctx,
      async (_event: SQSEvent): Promise<void> => {
        return undefined
      },
      { onError: 'rethrow' },
    )

    expect(
      [apiHandler, sqsHandler, voidSqsHandler].every((handler) => {
        return typeof handler === 'function'
      }),
    ).toBe(true)
  })
})

describe('createHandlerKit project identity', () => {
  useLayerExpected()

  const identityKit = createHandlerKit({
    namespace: NAMESPACE,
    contextAllowList: ['tenantId'],
    mapError: () => {
      return { status: 500, body: {} }
    },
    errorResponse: (status) => {
      return status
    },
  })

  it('stamps the given namespace on every metric', () => {
    const { obs } = identityKit.context(IMPORT_META_URL)

    obs.metrics.addMetric('probe', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)

    const metric = obs.logger.buffer.drain().find((record) => {
      return 'unit' in record
    }) as { namespace?: unknown } | undefined

    expect(metric?.namespace).toBe(NAMESPACE)
  })

  it('admits the base keys plus the given contextAllowList, nothing else', () => {
    const { logger } = identityKit.context(IMPORT_META_URL)

    logger.info('probe', { tenantId: 't-1', durationMs: 5, data: { secret: 'x' } })

    const [record] = logger.buffer.drain() as { context?: unknown }[]

    expect(record?.context).toEqual({ tenantId: 't-1', durationMs: 5 })
  })

  it('rejects options without namespace or contextAllowList at compile time', () => {
    const errorOptions = {
      mapError: () => {
        return { status: 500, body: {} }
      },
      errorResponse: (status: number) => {
        return status
      },
    }

    // @ts-expect-error -- namespace is required: a package default would stamp another project's name
    expect(createHandlerKit({ ...errorOptions, contextAllowList: [] })).toBeDefined()
    // @ts-expect-error -- contextAllowList is required: the lake key policy is the project's
    expect(createHandlerKit({ ...errorOptions, namespace: NAMESPACE })).toBeDefined()
  })
})
