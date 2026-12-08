import type { Context } from 'aws-lambda'
import path from 'node:path'

import { Observability } from './facade.js'
import { withObservability } from './handler.js'
import type { BufferedLogger } from './logger.js'

export interface MappedError {
  status: number
  body: unknown
  type?: string
  message?: string
}

export interface HandlerKitOptions<TErrorResult> {
  /** `MetricRecord.namespace`. Required, not defaulted: a package default would stamp one project's name on another's metrics. */
  namespace: string
  /** Lake `context` keys this project admits on top of `BASE_CONTEXT_ALLOW_LIST`. Fail-closed: `[]` admits only the base. */
  contextAllowList: readonly string[]
  /** App-side adapter (e.g. lib-core `handleError`), so the SDK never depends on lib-core types. */
  mapError: (error: unknown) => MappedError
  errorResponse: (status: number, body: unknown) => TErrorResult
}

export interface HandlerKitContext {
  obs: Observability
  logger: BufferedLogger
}

export type LambdaFn<TEvent, TResult> = (event: TEvent, context: Context) => Promise<TResult>

const TASK_ON_ERROR = {
  swallow: 'swallow',
  rethrow: 'rethrow',
} as const

export type TaskOnError = (typeof TASK_ON_ERROR)[keyof typeof TASK_ON_ERROR]

export interface TaskOptions<TEvent, TOnError extends TaskOnError> {
  onError: TOnError
  startData?: (event: TEvent) => Record<string, unknown>
}

type TaskResult<TResult, TOnError extends TaskOnError> = TOnError extends 'rethrow' ? TResult : TResult | undefined

const NO_REQUEST_ID = 'noRequestId'

// `api` maps a throw to an error response, so `returned` + `statusCode` is the HTTP outcome; `thrown` is a
// task that rethrew (SQS redrive) or a `raw` handler that let the error escape.
const REQUEST_OUTCOME = {
  returned: 'returned',
  thrown: 'thrown',
} as const

type RequestOutcome = (typeof REQUEST_OUTCOME)[keyof typeof REQUEST_OUTCOME]

interface ApiGatewayEventShape {
  resource?: unknown
  routeKey?: unknown
  httpMethod?: unknown
  requestContext?: { http?: { method?: unknown } }
}

/**
 * The route TEMPLATE (`/orders/{id}`, v1 `resource` / v2 `routeKey`) and method, never `path`: the template
 * holds no caller value, so every API line in the lake can be grouped by endpoint without PII.
 */
const apiRouteOf = (event: unknown): Record<string, unknown> => {
  const shape = (event ?? {}) as ApiGatewayEventShape
  const route = typeof shape.resource === 'string' ? shape.resource : shape.routeKey
  const method = shape.httpMethod ?? shape.requestContext?.http?.method

  return {
    ...(typeof route === 'string' && { route }),
    ...(typeof method === 'string' && { method }),
  }
}

const statusCodeOf = (result: unknown): number | undefined => {
  const statusCode = (result as { statusCode?: unknown } | null | undefined)?.statusCode

  return typeof statusCode === 'number' ? statusCode : undefined
}

/** Wraps handlers with the start/error/end lines every controller hand-wrote; `context()` runs at module scope (one obs per container). */
export const createHandlerKit = <TErrorResult>(options: HandlerKitOptions<TErrorResult>) => {
  const { namespace, contextAllowList, mapError, errorResponse } = options

  // the `Lambda error` keys are the logger.ts context allow-list / gate-12 contract
  const logLambdaError = (logger: BufferedLogger, error: unknown): MappedError => {
    const mapped = mapError(error)

    logger.error('Lambda error', {
      error,
      httpErrorCode: mapped.status,
      retErr: mapped.body,
      errorType: mapped.type,
      errorMessage: mapped.message,
    })

    return mapped
  }

  const withRequestLines = <TEvent, TResult>(
    ctx: HandlerKitContext,
    fn: LambdaFn<TEvent, TResult>,
    startData?: (event: TEvent) => Record<string, unknown>,
  ): LambdaFn<TEvent, TResult> => {
    return withObservability(ctx.obs)(async (event: TEvent, context: Context): Promise<TResult> => {
      const awsRequestId = context.awsRequestId || NO_REQUEST_ID

      ctx.logger.appendKeys({ awsRequestId })

      const startedAt = Date.now()
      let outcome: RequestOutcome = REQUEST_OUTCOME.thrown
      let statusCode: number | undefined

      try {
        ctx.logger.info('Request start', { data: { awsRequestId, ...startData?.(event) } })

        const result = await fn(event, context)

        outcome = REQUEST_OUTCOME.returned
        statusCode = statusCodeOf(result)

        return result
      } finally {
        ctx.logger.info('Request end', { durationMs: Date.now() - startedAt, outcome, data: { statusCode } })
      }
    })
  }

  const context = (importMetaUrl: string): HandlerKitContext => {
    // basename of the raw URL string, exactly as the hand-written controllers computed it
    const obs = new Observability({ serviceName: path.basename(importMetaUrl), namespace, contextAllowList })

    return { obs, logger: obs.logger }
  }

  const api = <TEvent, TResult>(
    ctx: HandlerKitContext,
    fn: LambdaFn<TEvent, TResult>,
  ): LambdaFn<TEvent, TResult | TErrorResult> => {
    return withRequestLines(
      ctx,
      async (event: TEvent, lambdaContext: Context) => {
        try {
          return await fn(event, lambdaContext)
        } catch (error) {
          const { status, body } = logLambdaError(ctx.logger, error)

          return errorResponse(status, body)
        }
      },
      apiRouteOf,
    )
  }

  // swallow returns undefined (SQS deletes the message); rethrow hands retries to SQS redrive or the invoker
  const task = <TEvent, TResult, TOnError extends TaskOnError>(
    ctx: HandlerKitContext,
    fn: LambdaFn<TEvent, TResult>,
    taskOptions: TaskOptions<TEvent, TOnError>,
  ): LambdaFn<TEvent, TaskResult<TResult, TOnError>> => {
    return withRequestLines(
      ctx,
      async (event: TEvent, lambdaContext: Context): Promise<TaskResult<TResult, TOnError>> => {
        try {
          return (await fn(event, lambdaContext)) as TaskResult<TResult, TOnError>
        } catch (error) {
          logLambdaError(ctx.logger, error)

          if (taskOptions.onError === TASK_ON_ERROR.rethrow) {
            throw error
          }

          return undefined as TaskResult<TResult, TOnError>
        }
      },
      taskOptions.startData,
    )
  }

  /** Keys and start/end only: the handler owns its errors (own response, own handover). */
  const raw = <TEvent, TResult>(ctx: HandlerKitContext, fn: LambdaFn<TEvent, TResult>): LambdaFn<TEvent, TResult> => {
    return withRequestLines(ctx, fn)
  }

  return { context, api, task, raw }
}

export type HandlerKit<TErrorResult> = ReturnType<typeof createHandlerKit<TErrorResult>>
