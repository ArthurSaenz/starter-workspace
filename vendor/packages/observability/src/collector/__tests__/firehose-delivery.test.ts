import { FirehoseClient, PutRecordBatchCommand } from '@aws-sdk/client-firehose'
import type { PutRecordBatchCommandOutput, PutRecordBatchResponseEntry } from '@aws-sdk/client-firehose'
import { Buffer } from 'node:buffer'
import type { Agent } from 'node:https'
import { describe, expect, it, vi } from 'vitest'

import type { CollectorRecord, LogRecord } from '../../node/index.js'
import { MAX_RECORD_BYTES } from '../../node/record-size.js'
import {
  BASE_BACKOFF_MS,
  BREAKER_COOLDOWN_MS,
  BREAKER_MAX_COOLDOWN_MS,
  MAX_BATCH_BYTES,
  MAX_BATCH_RECORDS,
  MAX_DELIVERY_ATTEMPTS,
  MAX_SOCKETS,
  NON_RETRYABLE_CODES,
  chunkPacks,
  createFirehoseDelivery,
  firehoseClientConfig,
} from '../firehose-delivery.js'
import type { FirehoseDeliveryOptions, FirehoseLike, Pack } from '../firehose-delivery.js'

const STREAM = 'obs-lake-test'
const REGION = 'eu-west-1'
const KIB = 1024
const DEADLINE_MS = 3000
const START = 1_000_000
const RETRYABLE_CODE = 'ServiceUnavailableException'

// `sink.go` `nonRetryable`, spelled out so the set cannot drift silently.
const GO_NON_RETRYABLE = [
  'AccessDeniedException',
  'AccessDenied',
  'ResourceNotFoundException',
  'InvalidArgumentException',
  'ValidationException',
  'InvalidKMSResourceException',
  'UnrecognizedClientException',
  'KMS.AccessDeniedException',
  'KMS.DisabledException',
  'KMS.InvalidStateException',
  'KMS.NotFoundException',
  'KMS.OptInRequired',
]

let sequence = 0

const logRecord = (overrides: Partial<LogRecord> = {}): LogRecord => {
  sequence += 1

  return {
    _v: '1',
    signal: 'logs',
    service: 'web-app',
    origin: 'web',
    eventId: `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
    ingestTs: '2026-12-13T10:00:00.000Z',
    ts: '2026-12-13T09:59:59.000Z',
    level: 'INFO',
    message: 'hello',
    context: { Feature: 'checkout' },
    ...overrides,
  }
}

const logRecords = (count: number): LogRecord[] => {
  return Array.from({ length: count }, () => {
    return logRecord()
  })
}

/** A record whose wire line (JSON + `\n`) is exactly `bytes` long. */
const recordOfWireSize = (bytes: number): LogRecord => {
  const base = logRecord({ message: '' })
  const overhead = Buffer.byteLength(`${JSON.stringify(base)}\n`)

  return { ...base, message: 'x'.repeat(bytes - overhead) }
}

type Reply = (packs: Buffer[], call: number) => PutRecordBatchCommandOutput | Promise<PutRecordBatchCommandOutput>

const accepted = (packs: Buffer[]): PutRecordBatchCommandOutput => {
  return {
    $metadata: {},
    FailedPutCount: 0,
    Encrypted: false,
    RequestResponses: packs.map(() => {
      return { RecordId: 'r' }
    }),
  }
}

const withErrors = (packs: Buffer[], codeAt: (index: number) => string | undefined): PutRecordBatchCommandOutput => {
  const responses: PutRecordBatchResponseEntry[] = packs.map((_pack, index) => {
    const code = codeAt(index)

    return code ? { ErrorCode: code, ErrorMessage: 'no' } : { RecordId: 'r' }
  })

  return {
    $metadata: {},
    FailedPutCount: responses.filter((entry) => {
      return entry.ErrorCode
    }).length,
    Encrypted: false,
    RequestResponses: responses,
  }
}

const serviceError = (code: string): Error => {
  const error = new Error(code)

  error.name = code

  return error
}

interface Harness {
  calls: Buffer[][]
  clock: { now: number }
  sleeps: number[]
  deliver: ReturnType<typeof createFirehoseDelivery>
}

const buildHarness = (reply: Reply = accepted, overrides: Partial<FirehoseDeliveryOptions> = {}): Harness => {
  const calls: Buffer[][] = []
  const clock = { now: START }
  const sleeps: number[] = []

  const client: FirehoseLike = {
    send: async (command) => {
      expect(command).toBeInstanceOf(PutRecordBatchCommand)
      expect(command.input.DeliveryStreamName).toBe(STREAM)

      const packs = (command.input.Records ?? []).map((record) => {
        return Buffer.from(record.Data as Uint8Array)
      })

      calls.push(packs)

      return reply(packs, calls.length)
    },
  }

  const deliver = createFirehoseDelivery({
    streamName: STREAM,
    region: REGION,
    deadlineMs: DEADLINE_MS,
    client,
    now: () => {
      return clock.now
    },
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    random: () => {
      return 0.5
    },
    ...overrides,
  })

  return { calls, clock, sleeps, deliver }
}

const linesOf = (pack: Buffer): string[] => {
  const text = pack.toString('utf8')

  expect(text.endsWith('\n')).toBe(true)

  return text.slice(0, -1).split('\n')
}

const subRecordCounts = (call: Buffer[] | undefined): number[] => {
  return (call ?? []).map((pack) => {
    return linesOf(pack).length
  })
}

describe('createFirehoseDelivery — the obs-lake wire format', () => {
  it('frames each record as one at-rest JSON object plus a newline, never an array', async () => {
    const { calls, deliver } = buildHarness()

    expect(await deliver(logRecords(3))).toEqual({ delivered: 3, failed: 0 })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toHaveLength(1)

    const lines = linesOf(calls[0]?.[0] ?? Buffer.alloc(0))

    expect(lines).toHaveLength(3)

    for (const line of lines) {
      expect(line.startsWith('{')).toBe(true)

      const parsed = JSON.parse(line) as Record<string, unknown>

      expect(Array.isArray(parsed)).toBe(false)
      // at rest: map keys lower-cased by `toAtRestRecord`
      expect(parsed['context']).toEqual({ feature: 'checkout' })
      expect(parsed['signal']).toBe('logs')
      expect(String(parsed['ingestTs']).endsWith('Z')).toBe(true)
    }
  })

  it('keeps signal and the Z-suffixed ingestTs of every signal on the wire', async () => {
    const { calls, deliver } = buildHarness()

    const metric = {
      ...logRecord(),
      signal: 'metrics',
      timestamp: '2026-12-13T09:59:59.000Z',
      name: 'LCP',
      value: 1200,
      unit: 'ms',
    } as unknown as CollectorRecord

    await deliver([logRecord(), metric])

    const parsed = linesOf(calls[0]?.[0] ?? Buffer.alloc(0)).map((line) => {
      return JSON.parse(line) as Record<string, unknown>
    })

    expect(
      parsed.map((record) => {
        return record['signal']
      }),
    ).toEqual(['logs', 'metrics'])

    expect(parsed[1]?.['value']).toEqual([1200])

    for (const record of parsed) {
      expect(record['ingestTs']).toMatch(/Z$/)
    }
  })

  it('packs at most 500 sub-records into one Firehose record', async () => {
    const { calls, deliver } = buildHarness()

    expect(await deliver(logRecords(1001))).toEqual({ delivered: 1001, failed: 0 })
    expect(subRecordCounts(calls[0])).toEqual([500, 500, 1])
  })

  it('keeps a 999 KiB record in a pack of its own when the next record would pass 1000 KiB', async () => {
    const { calls, deliver } = buildHarness()

    await deliver([recordOfWireSize(999 * KIB), recordOfWireSize(2 * KIB)])

    expect(
      calls[0]?.map((pack) => {
        return pack.length
      }),
    ).toEqual([999 * KIB, 2 * KIB])
  })

  it('fills a pack up to exactly 1000 KiB', async () => {
    const { calls, deliver } = buildHarness()

    await deliver([recordOfWireSize(999 * KIB), recordOfWireSize(KIB)])

    expect(
      calls[0]?.map((pack) => {
        return pack.length
      }),
    ).toEqual([MAX_RECORD_BYTES])
  })

  it('shrinks a record over 1000 KiB through boundRecordSize before sending it', async () => {
    const { calls, deliver } = buildHarness()

    expect(await deliver([recordOfWireSize(1001 * KIB)])).toEqual({ delivered: 1, failed: 0 })

    const [line] = linesOf(calls[0]?.[0] ?? Buffer.alloc(0))
    const parsed = JSON.parse(line ?? '{}') as Record<string, unknown>

    expect(parsed['_truncated']).toBe(true)
    expect(parsed['message']).toBe('[truncated]')
    expect(calls[0]?.[0]?.length).toBeLessThanOrEqual(MAX_RECORD_BYTES)
  })

  it('counts a record it cannot serialize as failed and sends the rest', async () => {
    const { deliver } = buildHarness()

    const circular = logRecord()

    ;(circular.context as Record<string, unknown>)['self'] = circular

    expect(await deliver([circular, logRecord()])).toEqual({ delivered: 1, failed: 1 })
  })

  it('splits PutRecordBatch at 3 MiB - 64 KiB', async () => {
    const { calls, deliver } = buildHarness()

    // 600 KiB packs: five fit (3,072,000 B), the sixth would pass 3,080,192 B
    expect(
      await deliver(
        Array.from({ length: 6 }, () => {
          return recordOfWireSize(600 * KIB)
        }),
      ),
    ).toEqual({
      delivered: 6,
      failed: 0,
    })

    expect(
      calls.map((call) => {
        return call.length
      }),
    ).toEqual([5, 1])

    for (const call of calls) {
      const bytes = call.reduce((sum, pack) => {
        return sum + pack.length
      }, 0)

      expect(bytes).toBeLessThanOrEqual(MAX_BATCH_BYTES)
    }
  })

  it('splits PutRecordBatch at 500 Firehose records', () => {
    const packs: Pack[] = Array.from({ length: 1001 }, () => {
      return { data: Buffer.from('{}\n'), count: 1 }
    })

    expect(
      chunkPacks(packs).map((chunk) => {
        return chunk.length
      }),
    ).toEqual([MAX_BATCH_RECORDS, MAX_BATCH_RECORDS, 1])
  })
})

describe('createFirehoseDelivery — retries', () => {
  it('resends only the packs that failed', async () => {
    const { calls, deliver } = buildHarness((packs, call) => {
      return call === 1
        ? withErrors(packs, (index) => {
            return index === 1 ? RETRYABLE_CODE : undefined
          })
        : accepted(packs)
    })

    expect(await deliver(logRecords(1200))).toEqual({ delivered: 1200, failed: 0 })
    expect(subRecordCounts(calls[0])).toEqual([500, 500, 200])
    expect(subRecordCounts(calls[1])).toEqual([500])
    expect(calls[1]?.[0]?.equals(calls[0]?.[1] ?? Buffer.alloc(0))).toBe(true)
  })

  it('makes at most four attempts', async () => {
    const { calls, deliver } = buildHarness(() => {
      throw serviceError(RETRYABLE_CODE)
    })

    expect(await deliver(logRecords(2))).toEqual({ delivered: 0, failed: 2 })
    expect(calls).toHaveLength(MAX_DELIVERY_ATTEMPTS)
  })

  it('retries the whole set when the response counts failures but names no code', async () => {
    const { calls, deliver } = buildHarness((packs, call) => {
      return call === 1 ? { ...accepted(packs), FailedPutCount: 1 } : accepted(packs)
    })

    expect(await deliver(logRecords(2))).toEqual({ delivered: 2, failed: 0 })
    expect(calls).toHaveLength(2)
  })

  it('retries packs past the end of a short RequestResponses', async () => {
    const { calls, deliver } = buildHarness((packs, call) => {
      return call === 1
        ? { ...accepted(packs), FailedPutCount: 1, RequestResponses: [{ RecordId: 'r' }] }
        : accepted(packs)
    })

    expect(await deliver(logRecords(600))).toEqual({ delivered: 600, failed: 0 })
    expect(subRecordCounts(calls[1])).toEqual([100])
  })

  it('holds exactly the 12 non-retryable codes of sink.go', () => {
    expect(NON_RETRYABLE_CODES).toEqual(new Set(GO_NON_RETRYABLE))
    expect(NON_RETRYABLE_CODES.size).toBe(12)
  })

  it.each(GO_NON_RETRYABLE)('stops after one attempt on a per-record %s', async (code) => {
    const { calls, deliver } = buildHarness((packs) => {
      return withErrors(packs, (index) => {
        return index === 0 ? code : undefined
      })
    })

    expect(await deliver(logRecords(501))).toEqual({ delivered: 1, failed: 500 })
    expect(calls).toHaveLength(1)
  })

  it.each(GO_NON_RETRYABLE)('stops after one attempt when the whole call fails with %s', async (code) => {
    const { calls, deliver } = buildHarness(() => {
      throw serviceError(code)
    })

    expect(await deliver(logRecords(3))).toEqual({ delivered: 0, failed: 3 })
    expect(calls).toHaveLength(1)
  })

  it.each([
    ['low', 0],
    ['high', 0.999_999],
  ])('backs off from 20 ms, doubling, within [d/2, d] (%s jitter)', async (_label, randomValue) => {
    const { sleeps, deliver } = buildHarness(
      () => {
        throw serviceError(RETRYABLE_CODE)
      },
      {
        random: () => {
          return randomValue
        },
      },
    )

    await deliver(logRecords(1))

    expect(sleeps).toHaveLength(MAX_DELIVERY_ATTEMPTS - 1)

    for (const [index, slept] of sleeps.entries()) {
      const full = BASE_BACKOFF_MS * 2 ** index

      expect(slept).toBeGreaterThanOrEqual(full / 2)
      expect(slept).toBeLessThanOrEqual(full)
    }
  })

  it('stops retrying when the next backoff would pass the deadline', async () => {
    const harness = buildHarness(() => {
      // each attempt takes 1.5 s: the second ends on the 3 s deadline, so no backoff fits after it
      harness.clock.now += 1500

      throw serviceError(RETRYABLE_CODE)
    })

    expect(await harness.deliver(logRecords(1))).toEqual({ delivered: 0, failed: 1 })
    expect(harness.calls).toHaveLength(2)
  })

  it('passes an abort signal to every SDK call and aborts it at the deadline', async () => {
    vi.useFakeTimers()

    try {
      const signals: AbortSignal[] = []

      const deliver = createFirehoseDelivery({
        streamName: STREAM,
        region: REGION,
        deadlineMs: DEADLINE_MS,
        client: {
          send: async (_command, { abortSignal }) => {
            signals.push(abortSignal)

            return new Promise<PutRecordBatchCommandOutput>((_resolve, reject) => {
              abortSignal.addEventListener('abort', () => {
                reject(serviceError('AbortError'))
              })
            })
          },
        },
      })

      const result = deliver(logRecords(1))

      await vi.advanceTimersByTimeAsync(DEADLINE_MS)

      expect(await result).toEqual({ delivered: 0, failed: 1 })
      expect(signals).toHaveLength(1)
      expect(signals[0]?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('createFirehoseDelivery — circuit breaker', () => {
  const failing = (packs: Buffer[]) => {
    return withErrors(packs, () => {
      return 'ResourceNotFoundException'
    })
  }

  const openBreaker = async (harness: Harness): Promise<void> => {
    for (let index = 0; index < 3; index += 1) {
      await harness.deliver(logRecords(1))
    }
  }

  it('skips the network for 60 s after three unhealthy deliveries', async () => {
    const harness = buildHarness(failing)

    await openBreaker(harness)
    expect(harness.calls).toHaveLength(3)

    harness.clock.now += BREAKER_COOLDOWN_MS - 1
    expect(await harness.deliver(logRecords(2))).toEqual({ delivered: 0, failed: 2 })
    expect(harness.calls).toHaveLength(3)

    harness.clock.now += 1
    await harness.deliver(logRecords(1))
    expect(harness.calls).toHaveLength(4)
  })

  it('doubles the cooldown after each unhealthy half-open probe: 120 s, 240 s, 480 s, then 10 min', async () => {
    const harness = buildHarness(failing)

    await openBreaker(harness)
    harness.clock.now += BREAKER_COOLDOWN_MS
    // the first half-open probe fails and reopens for twice as long
    await harness.deliver(logRecords(1))

    for (const cooldown of [120_000, 240_000, 480_000, BREAKER_MAX_COOLDOWN_MS, BREAKER_MAX_COOLDOWN_MS]) {
      const calls = harness.calls.length

      harness.clock.now += cooldown - 1
      await harness.deliver(logRecords(1))
      expect(harness.calls).toHaveLength(calls)

      harness.clock.now += 1
      await harness.deliver(logRecords(1))
      expect(harness.calls).toHaveLength(calls + 1)
    }
  })

  it('closes on a healthy delivery', async () => {
    let healthy = false

    const harness = buildHarness((packs) => {
      return healthy ? accepted(packs) : failing(packs)
    })

    await openBreaker(harness)
    harness.clock.now += BREAKER_COOLDOWN_MS
    healthy = true
    // the healthy probe closes the breaker and resets the streak
    await harness.deliver(logRecords(1))
    healthy = false
    await harness.deliver(logRecords(1))
    await harness.deliver(logRecords(1))
    await harness.deliver(logRecords(1))
    expect(harness.calls).toHaveLength(7)
  })

  it.each([
    ['49 % placed is unhealthy', 1020, [1, 2], true],
    ['50 % placed is healthy', 1000, [0], false],
  ])('%s', async (_label, count, failedPacks, opens) => {
    const harness = buildHarness((packs) => {
      return withErrors(packs, (index) => {
        return failedPacks.includes(index) ? 'ResourceNotFoundException' : undefined
      })
    })

    for (let index = 0; index < 3; index += 1) {
      await harness.deliver(logRecords(count))
    }

    await harness.deliver(logRecords(1))
    expect(harness.calls).toHaveLength(opens ? 3 : 4)
  })

  it('counts a delivery slower than deadlineMs / 2 per chunk as unhealthy even when all was placed', async () => {
    const harness = buildHarness((packs) => {
      harness.clock.now += DEADLINE_MS / 2 + 1

      return accepted(packs)
    })

    for (let index = 0; index < 3; index += 1) {
      expect(await harness.deliver(logRecords(1))).toEqual({ delivered: 1, failed: 0 })
    }

    expect(await harness.deliver(logRecords(1))).toEqual({ delivered: 0, failed: 1 })
    expect(harness.calls).toHaveLength(3)
  })

  it('does not close the breaker on a healthy result of a delivery that started before it opened', async () => {
    let release: () => void = () => {}
    let healthy = false

    const harness = buildHarness(async (packs, call) => {
      if (call === 1) {
        await new Promise<void>((resolve) => {
          release = resolve
        })

        return accepted(packs)
      }

      return healthy ? accepted(packs) : failing(packs)
    })

    const early = harness.deliver(logRecords(1))

    harness.clock.now += 10
    await openBreaker(harness)
    healthy = true
    release()
    expect(await early).toEqual({ delivered: 1, failed: 0 })

    await harness.deliver(logRecords(1))
    expect(harness.calls).toHaveLength(4)
  })

  it('does not extend the cooldown on an unhealthy result that lands inside it', async () => {
    let release: () => void = () => {}

    const harness = buildHarness(async (packs, call) => {
      if (call === 1) {
        await new Promise<void>((resolve) => {
          release = resolve
        })
      }

      return failing(packs)
    })

    const early = harness.deliver(logRecords(1))

    await openBreaker(harness)
    harness.clock.now += BREAKER_COOLDOWN_MS / 2
    release()
    await early

    harness.clock.now += BREAKER_COOLDOWN_MS / 2
    await harness.deliver(logRecords(1))
    // the probe ran at the original 60 s mark
    expect(harness.calls).toHaveLength(5)
  })

  it('shares one breaker between concurrent deliveries', async () => {
    const harness = buildHarness(failing)

    await Promise.all([harness.deliver(logRecords(1)), harness.deliver(logRecords(1)), harness.deliver(logRecords(1))])

    expect(await harness.deliver(logRecords(1))).toEqual({ delivered: 0, failed: 1 })
    expect(harness.calls).toHaveLength(3)
  })
})

describe('createFirehoseDelivery — the production client', () => {
  it('sets the explicit region, one SDK attempt and a keep-alive agent with at least 64 sockets', () => {
    const config = firehoseClientConfig(REGION)
    const agent = (config.requestHandler as { httpsAgent: Agent }).httpsAgent

    expect(config.region).toBe(REGION)
    expect(config.maxAttempts).toBe(1)
    expect(agent.maxSockets).toBeGreaterThanOrEqual(MAX_SOCKETS)
    expect(MAX_SOCKETS).toBeGreaterThanOrEqual(64)
    expect((agent as Agent & { keepAlive: boolean }).keepAlive).toBe(true)
  })

  it('creates the real client lazily, once, with the explicit region', async () => {
    const send = vi.spyOn(FirehoseClient.prototype, 'send').mockImplementation((async (
      command: PutRecordBatchCommand,
    ) => {
      return accepted(
        (command.input.Records ?? []).map(() => {
          return Buffer.alloc(0)
        }),
      )
    }) as never)

    try {
      const deliver = createFirehoseDelivery({ streamName: STREAM, region: 'eu-central-1' })

      expect(send).not.toHaveBeenCalled()
      await deliver(logRecords(1))
      await deliver(logRecords(1))

      const [first, second] = send.mock.contexts as FirehoseClient[]

      expect(first).toBe(second)
      expect(await first?.config.region()).toBe('eu-central-1')
    } finally {
      send.mockRestore()
    }
  })
})
