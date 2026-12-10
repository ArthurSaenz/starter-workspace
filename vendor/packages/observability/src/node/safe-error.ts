// One Error-to-plain-data conversion for both sinks: the logger's error walk (CloudWatch and lake, within
// its depth and node caps) and `deepScrub` (lake context, every depth) call it, so a converted Error has one shape.
import { scrubText } from '../shared/redact.js'
import type { LogErrorDetails } from './interfaces.js'

/**
 * Dropped at any depth of a non-Error cause: callers attach whole HTTP responses (or an object holding
 * one) as `cause`, whose `data`/`body` held the supplier's access_token and whose `config` holds its headers.
 */
const HTTP_PAYLOAD_KEYS = new Set(['config', 'request', 'response', 'headers', 'data', 'body'])

export const UNSERIALIZABLE = '[unserializable]'
const CYCLE = '[cycle]'

/** `String()` runs user code (`toString`, `Symbol.toPrimitive`) and throws on a null-prototype object. */
export const toText = (value: unknown): string => {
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

/** Single choke point for scrubbing `error` fields — an unscrubbed one is unretractable from the 180-day lake. */
export const scrubErrorDetails = (error: LogErrorDetails): LogErrorDetails => {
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

/** Getters and Proxy traps on a caller's error run user code; a throw here yields an identifiable placeholder rather than escaping into the handler. */
export const normalizeError = (value: unknown): LogErrorDetails | undefined => {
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

export type SafeError = LogErrorDetails & HttpErrorDetails

/**
 * `{name, message, cause, stack, httpStatus, httpMethod, httpUrl}`, scrubbed. Powertools serialises an
 * error's own enumerable properties, and an AxiosError's include `config` (supplier credentials, request
 * body) — so no sink may receive the instance itself.
 */
export const toSafeError = (error: Error): SafeError => {
  try {
    return {
      ...scrubErrorDetails(normalizeError(error) ?? { name: 'Error', message: UNSERIALIZABLE }),
      ...httpDetailsOf(error),
    }
  } catch {
    return { name: 'Error', message: UNSERIALIZABLE }
  }
}
