import { describe, expect, it, vi } from 'vitest'

import { ObservabilityBuffer } from '../buffer.js'
import type { StampedLog } from '../buffer.js'
import { BufferedLogger } from '../logger.js'
import { useLayerExpected } from './layer-env.js'

const TOKEN = 'SUPPLIER-SECRET-TOKEN'
const PASSWORD = 'hunter2-supplier-password'

/** The own enumerable properties axios puts on a failed request's error, `toJSON()` included. */
const axiosError = (): Error => {
  const config = {
    method: 'post',
    baseURL: 'https://api.supplier.example',
    url: '/v1/orders?apiKey=abc',
    headers: { Authorization: `Bearer ${TOKEN}` },
    data: JSON.stringify({ user: 'agent', password: PASSWORD }),
  }

  const error = Object.assign(new Error('Request failed with status code 500'), {
    name: 'AxiosError',
    isAxiosError: true,
    code: 'ERR_BAD_RESPONSE',
    config,
    request: { _header: `POST /v1/orders HTTP/1.1\r\nAuthorization: Bearer ${TOKEN}` },
    response: { status: 500, headers: {}, config, data: { echo: PASSWORD } },
  })

  Object.defineProperty(error, 'toJSON', {
    enumerable: false,
    value: () => {
      return { message: error.message, name: error.name, config }
    },
  })

  return error
}

interface SafeError {
  name: string
  message: string
  stack?: string
  httpStatus?: number
  httpMethod?: string
  httpUrl?: string
}

const powertoolsDouble = () => {
  const double = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    getPersistentLogAttributes: vi.fn(() => {
      return {}
    }),
    createChild: vi.fn(() => {
      return double
    }),
  }

  return double
}

const emit = (extra: unknown) => {
  const powertools = powertoolsDouble()
  const buffer = new ObservabilityBuffer()
  const logger = new BufferedLogger({ serviceName: 'orders', logLevel: 'DEBUG' }, buffer, powertools as never)

  logger.error('Lambda error', extra as Record<string, unknown>)

  return {
    cloudWatch: JSON.stringify(powertools.error.mock.calls[0]),
    cloudWatchExtra: powertools.error.mock.calls[0]?.[1] as Record<string, unknown> | undefined,
    lake: buffer.drain()[0] as StampedLog | undefined,
  }
}

describe('a failed outbound call never puts its credentials or body in either sink', () => {
  useLayerExpected()

  it('keeps the AxiosError request config out of CloudWatch and the lake', () => {
    const { cloudWatch, lake } = emit({ error: axiosError(), httpErrorCode: 570 })

    expect(cloudWatch).not.toContain(TOKEN)
    expect(cloudWatch).not.toContain(PASSWORD)
    expect(JSON.stringify(lake)).not.toContain(TOKEN)
    expect(JSON.stringify(lake)).not.toContain(PASSWORD)
  })

  it('keeps a wrapped AxiosError cause out of both sinks', () => {
    const wrapped = new Error('supplier unavailable', { cause: axiosError() })
    const { cloudWatch, lake } = emit({ error: wrapped })

    expect(cloudWatch).not.toContain(TOKEN)
    expect(cloudWatch).not.toContain(PASSWORD)
    expect(lake?.error?.cause).toBe('AxiosError: Request failed with status code 500')
  })

  it('drops request and response payloads from a non-Error cause', () => {
    const tokenResponse = { status: 200, headers: { 'set-cookie': TOKEN }, data: { access_token: TOKEN } }
    const { cloudWatch, lake } = emit({ error: new Error('token refresh failed', { cause: tokenResponse }) })

    expect(cloudWatch).not.toContain(TOKEN)
    expect(lake?.error?.cause).toBe('{"status":200}')
  })

  it('drops a response and its body from a non-Error cause, in both sinks', () => {
    const cause = { response: { body: 'BODYSECRET', status: 500 }, attempt: { body: 'BODYSECRET', try: 2 } }
    const { cloudWatchExtra, lake } = emit({ error: new Error('supplier failed', { cause }) })
    const cloudWatchCause = (cloudWatchExtra as { error?: { cause?: string } } | undefined)?.error?.cause

    for (const stringified of [cloudWatchCause, lake?.error?.cause]) {
      expect(stringified).toBe('{"attempt":{"try":2}}')
      expect(stringified).not.toContain('BODYSECRET')
      expect(stringified).not.toContain('"response"')
    }
  })

  it('sanitizes an error passed as the whole extra or under another key', () => {
    expect(emit(axiosError()).cloudWatch).not.toContain(TOKEN)
    expect(emit({ err: axiosError() }).cloudWatch).not.toContain(TOKEN)
  })

  it('keeps what diagnoses the failure: name, message, stack, status, method, scrubbed URL', () => {
    const { cloudWatchExtra } = emit({ error: axiosError(), httpErrorCode: 570 })
    const { error, httpErrorCode } = cloudWatchExtra as { error: SafeError; httpErrorCode: number }

    expect(httpErrorCode).toBe(570)
    expect(error.name).toBe('AxiosError')
    expect(error.message).toBe('Request failed with status code 500')
    expect(error.stack).toEqual(expect.stringContaining('Request failed'))
    expect(error.httpStatus).toBe(500)
    expect(error.httpMethod).toBe('POST')
    expect(error.httpUrl).toEqual(expect.stringContaining('api.supplier.example/v1/orders'))
    expect(error.httpUrl).not.toContain('apiKey')
    expect(Object.keys(error).sort()).toEqual(['httpMethod', 'httpStatus', 'httpUrl', 'message', 'name', 'stack'])
  })

  it('describes a cause chain by name and message, bounded in depth', () => {
    const deepest = new Error('d4')

    const chain = new Error('top', {
      cause: new Error('d1', { cause: new Error('d2', { cause: new Error('d3', { cause: deepest }) }) }),
    })

    const { lake } = emit({ error: chain })

    expect(lake?.error?.cause).toBe('Error: d1 <- Error: d2 <- Error: d3')
  })
})
