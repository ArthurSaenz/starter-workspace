import { describe, expect, it } from 'vitest'

import { ObservabilityBuffer } from '../buffer.js'
import { BufferedLogger, emitSdkLine } from '../logger.js'
import { captureStderr } from './capture-stderr.js'
import { useLayerExpected } from './layer-env.js'

interface StoredLog {
  context?: { errorMessage?: unknown; [key: string]: unknown }
}

const RESERVED_KEY_WARNING = 'reserved key'

// The handler-kit catch block (`logLambdaError`), written through the SDK path. Its free-text detail used
// to ride as `message`, a Powertools reserved key: dropped from CloudWatch with a WARN line of its own.
describe('the handlers `Lambda error` line', () => {
  useLayerExpected()

  const emit = (extra: Record<string, unknown>): { lines: string[]; record: StoredLog | undefined } => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'orders', redactionDenyList: [] }, buffer)

    const lines = captureStderr(() => {
      emitSdkLine(logger, 'ERROR', 'Lambda error', extra)
    })

    return { lines, record: buffer.drain()[0] as StoredLog | undefined }
  }

  it('carries errorMessage to CloudWatch and to the lake', () => {
    const { lines, record } = emit({ httpErrorCode: 404, errorType: 'NOT_FOUND', errorMessage: 'Deal not found' })

    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('"errorMessage":"Deal not found"')
    expect(lines[0]).not.toContain(RESERVED_KEY_WARNING)

    expect(record?.context).toMatchObject({
      httpErrorCode: 404,
      errorType: 'NOT_FOUND',
      errorMessage: 'Deal not found',
    })
  })

  it('scrubs errorMessage in the lake copy — it is free text', () => {
    const { record } = emit({ errorMessage: 'no order for dana.cohen@example.com' })

    expect(record?.context?.errorMessage).not.toContain('dana.cohen@example.com')
  })
})
