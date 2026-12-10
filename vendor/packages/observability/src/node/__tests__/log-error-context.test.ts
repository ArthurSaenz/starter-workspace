import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { toFlatStringMap } from '../at-rest.js'
import type { LogRecord } from '../interfaces.js'
import { BufferedLogger, emitSdkLine } from '../logger.js'

// Every record is also written to stdout for CloudWatch — silenced here, it is not under test.
beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockReturnValue(true)
})

afterEach(() => {
  vi.restoreAllMocks()
})

// Measured on the lake: the handlers' `logger.error('Lambda error', { httpErrorCode, retErr })` landed
// as `message="Lambda error"`, `error=NULL`, `context={awsRequestId}`, saying nothing about what failed.
// The kit now writes `{ error, httpErrorCode, errorType }` through the SDK path; these pin that the
// logger carries all three at the top and folds anything else into `data`.
const emitLambdaError = (extra: Record<string, unknown>): LogRecord => {
  const logger = new BufferedLogger({ serviceName: 'orders', logLevel: 'DEBUG' })

  emitSdkLine(logger, 'ERROR', 'Lambda error', extra)

  const [record] = logger.buffer.drain() as LogRecord[]

  if (!record) {
    throw new Error('no record drained')
  }

  return record
}

describe('lambda error log — what the ERROR row carries', () => {
  it('populates error.name/message from the passed Error', () => {
    const record = emitLambdaError({
      error: new Error('CouponNotFound'),
      httpErrorCode: 570,
      errorType: 'COUPON_NOT_FOUND',
    })

    expect(record.error).toMatchObject({ name: 'Error', message: 'CouponNotFound' })
  })

  it('keeps httpErrorCode and errorType in context — a status number and an enum name, no PII', () => {
    const record = emitLambdaError({
      error: new Error('CouponNotFound'),
      httpErrorCode: 570,
      errorType: 'COUPON_NOT_FOUND',
    })

    expect(record.context).toMatchObject({ httpErrorCode: 570, errorType: 'COUPON_NOT_FOUND' })
  })

  it('flattens the numeric httpErrorCode to the string "570" for the Athena map<string,string> column', () => {
    const record = emitLambdaError({
      error: new Error('CouponNotFound'),
      httpErrorCode: 570,
      errorType: 'COUPON_NOT_FOUND',
    })

    // Destructured, not indexed — `dot-notation` and `noPropertyAccessFromIndexSignature` disagree on a string map.
    const { httpErrorCode, errorType } = toFlatStringMap(record.context ?? {})

    expect(httpErrorCode).toBe('570')
    expect(errorType).toBe('COUPON_NOT_FOUND')
  })

  it('folds a non-SDK key into data, never the top level, and still masks its PII', () => {
    const record = emitLambdaError({
      error: new Error('CouponNotFound'),
      httpErrorCode: 570,
      errorType: 'COUPON_NOT_FOUND',
      retErr: { type: 'COUPON_NOT_FOUND', customerEmail: 'jane@example.com' },
    })

    // Destructured, not indexed — `dot-notation` and `noPropertyAccessFromIndexSignature` disagree on a string map.
    const { data } = record.context ?? {}

    expect(record.context).not.toHaveProperty('retErr')
    expect(data).toEqual({ retErr: { type: 'COUPON_NOT_FOUND', customerEmail: '[email]' } })
    expect(JSON.stringify(record)).not.toContain('example.com')
  })
})
