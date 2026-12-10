import { Logger as PowertoolsLogger } from '@aws-lambda-powertools/logger'
import { describe, expect, it } from 'vitest'

import { ObservabilityBuffer } from '../buffer.js'
import type { ObservabilityLoggerContract } from '../logger-contract.js'
import { BufferedLogger } from '../logger.js'
import { PowertoolsLoggerAdapter } from '../powertools-adapter.js'
import { captureStderr } from './capture-stderr.js'

const PAYLOAD_SECRET = 'PAYLOAD-SECRET'
const EMAIL = 'a@b.c'

/** What an untyped caller can pass: the contract types `appendKeys` closed, a caller typed `any` does not. */
const UNTYPED_KEYS = { payload: { body: PAYLOAD_SECRET }, email: EMAIL, awsRequestId: 'r1' } as never

interface CloudWatchLine {
  awsRequestId?: unknown
  [key: string]: unknown
}

const lineOf = (writer: ObservabilityLoggerContract): CloudWatchLine => {
  const [line = ''] = captureStderr(() => {
    writer.error('after append')
  })

  return JSON.parse(line) as CloudWatchLine
}

const bufferedLogger = (): BufferedLogger => {
  return new BufferedLogger({ serviceName: 'orders' }, new ObservabilityBuffer())
}

const appendedView = (line: CloudWatchLine) => {
  return {
    awsRequestId: line.awsRequestId,
    hasPayload: Object.hasOwn(line, 'payload'),
    hasEmail: Object.hasOwn(line, 'email'),
    leaked: JSON.stringify(line).includes(PAYLOAD_SECRET),
  }
}

const ONLY_SDK_KEYS = { awsRequestId: 'r1', hasPayload: false, hasEmail: false, leaked: false }

describe('appendKeys keeps only the SDK persistent keys on the CloudWatch line', () => {
  it('filters a BufferedLogger', () => {
    const logger = bufferedLogger()

    logger.appendKeys(UNTYPED_KEYS)

    expect(appendedView(lineOf(logger))).toEqual(ONLY_SDK_KEYS)
  })

  it('filters a child of a BufferedLogger', () => {
    const child = bufferedLogger().createChild()

    child.appendKeys(UNTYPED_KEYS)

    expect(appendedView(lineOf(child))).toEqual(ONLY_SDK_KEYS)
  })

  it('keeps a parent-appended caller key off a child created after it', () => {
    const parent = bufferedLogger()

    parent.appendKeys(UNTYPED_KEYS)

    expect(appendedView(lineOf(parent.createChild()))).toEqual(ONLY_SDK_KEYS)
  })

  it('filters a PowertoolsLoggerAdapter', () => {
    const adapter = new PowertoolsLoggerAdapter(
      { serviceName: 'orders' },
      new PowertoolsLogger({ serviceName: 'orders' }),
    )

    adapter.appendKeys(UNTYPED_KEYS)

    expect(appendedView(lineOf(adapter))).toEqual(ONLY_SDK_KEYS)
  })

  it('still removes the kept keys on resetKeys', () => {
    const logger = bufferedLogger()

    logger.appendKeys(UNTYPED_KEYS)
    logger.resetKeys()

    const [line = ''] = captureStderr(() => {
      logger.error('after reset')
    })

    expect(JSON.parse(line)).not.toHaveProperty('awsRequestId')
  })

  it('appends nothing, and does not throw, for a null argument', () => {
    expect(() => {
      bufferedLogger().appendKeys(null as never)
    }).not.toThrow()
  })
})
