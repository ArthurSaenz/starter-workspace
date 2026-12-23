import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ObservabilityBuffer, SAMPLE_RATE_ENV, hasSampledIn, resolveSampleRate } from '../buffer.js'
import type { BufferInput } from '../buffer.js'

// each test maps to one `_archive/PLAN-phase2-cost.md` AC; sampler bugs here LOOK like success (falling record count)

/** The trailing 56 bits are OTEP-235's randomness R (keep iff R >= T), so these two ids sit at opposite ends of the space. */
const TRACE_KEEP = `${'0'.repeat(18)}${'f'.repeat(14)}`
const TRACE_DROP = '0'.repeat(32)

const withRate = (rate: string | undefined, run: () => void): void => {
  const previous = process.env[SAMPLE_RATE_ENV]

  if (rate === undefined) {
    delete process.env[SAMPLE_RATE_ENV]
  } else {
    process.env[SAMPLE_RATE_ENV] = rate
  }

  try {
    run()
  } finally {
    if (previous === undefined) {
      delete process.env[SAMPLE_RATE_ENV]
    } else {
      process.env[SAMPLE_RATE_ENV] = previous
    }
  }
}

// exactOptionalPropertyTypes: an absent traceId omits the key, same as no active trace context
const traced = (traceId: string | undefined): { traceId?: string } => {
  return traceId === undefined ? {} : { traceId }
}

const log = (traceId: string | undefined, level: 'DEBUG' | 'ERROR' | 'FATAL' = 'DEBUG'): BufferInput => {
  return {
    signal: 'logs',
    service: 'svc',
    origin: 'backend',
    ts: '2026-01-01T00:00:00.000Z',
    level,
    message: 'm',
    ...traced(traceId),
  }
}

const metric = (traceId: string | undefined): BufferInput => {
  return {
    signal: 'metrics',
    service: 'svc',
    origin: 'backend',
    timestamp: '2026-01-01T00:00:00.000Z',
    namespace: 'acme',
    name: 'm',
    value: [1],
    unit: '1',
    temporality: 'delta',
    ...traced(traceId),
  }
}

const span = (traceId: string): BufferInput => {
  return {
    signal: 'traces',
    service: 'svc',
    origin: 'backend',
    traceId,
    spanId: 'aaaaaaaaaaaaaaaa',
    name: 'op',
    startTime: '2026-01-01T00:00:00.000Z',
    endTime: '2026-01-01T00:00:00.001Z',
    durationMs: 1,
    status: 'OK',
  }
}

afterEach(() => {
  delete process.env[SAMPLE_RATE_ENV]
  vi.resetModules()
})

describe('aC1 — inert by default', () => {
  it('returns the drained records untouched when the env var is unset', () => {
    withRate(undefined, () => {
      const buffer = new ObservabilityBuffer()

      buffer.push(log(TRACE_DROP))
      buffer.push(log(TRACE_KEEP))
      buffer.push(metric(TRACE_DROP))

      const drained = buffer.drain()

      expect(drained).toHaveLength(3)
      expect(buffer.takeLossCounts().sampledOut).toBe(0)
    })
  })

  it.each(['', '   ', 'abc', '-0.5', '1.5', 'NaN'])(
    'falls back to keeping everything on the unusable value %j',
    (raw) => {
      withRate(raw, () => {
        expect(resolveSampleRate()).toBe(1)

        const buffer = new ObservabilityBuffer()

        buffer.push(log(TRACE_DROP))

        expect(buffer.drain()).toHaveLength(1)
      })
    },
  )
})

describe('aC2 — determinism', () => {
  it('gives the same verdict for the same traceId on every call', () => {
    const verdicts = Array.from({ length: 50 }, () => {
      return hasSampledIn(TRACE_DROP, 0.5)
    })

    expect(new Set(verdicts).size).toBe(1)
  })

  it('gives the same verdict from a FRESHLY IMPORTED module instance', async () => {
    // catches a per-process/per-module random seed, which would halve a distributed trace
    const before = hasSampledIn(TRACE_DROP, 0.5)

    vi.resetModules()

    const reimported = await import('../buffer.js')

    expect(reimported.hasSampledIn(TRACE_DROP, 0.5)).toBe(before)
    expect(reimported.hasSampledIn(TRACE_KEEP, 0.5)).toBe(hasSampledIn(TRACE_KEEP, 0.5))
  })

  it('keeps a record whose traceId is missing or unusable (fail-open)', () => {
    expect(hasSampledIn(undefined, 0)).toBe(false) // rate 0 short-circuits before the id is read
    expect(hasSampledIn(undefined, 0.5)).toBe(true)
    expect(hasSampledIn('short', 0.5)).toBe(true)
    expect(hasSampledIn('z'.repeat(32), 0.5)).toBe(true)
  })
})

// The stamped rate maps to `tracestate: ot=th:<T>`, whose
// OTEP-235 contract is keep iff R >= T — the inverse direction would keep exactly the traces a
// downstream consistent sampler at the same threshold drops.
describe('oTEP-235 threshold direction', () => {
  const withRandomness = (randomness: string): string => {
    return `${'a'.repeat(18)}${randomness}`
  }

  it.each([
    // [rate, T as 14 hex digits — matches encodeTraceState's `ot=th` for that rate]
    [0.5, '80000000000000'],
    [0.25, 'c0000000000000'],
    [0.2, 'cccccccccccccc'],
  ])('at rate %s keeps R == T and drops R == T - 1', (rate, threshold) => {
    const belowThreshold = (BigInt(`0x${threshold}`) - 1n).toString(16).padStart(14, '0')

    expect(hasSampledIn(withRandomness(threshold), rate)).toBe(true)
    expect(hasSampledIn(withRandomness(belowThreshold), rate)).toBe(false)
  })

  it('reads only the low 56 bits — the high bits never change the verdict', () => {
    expect(hasSampledIn(`${'f'.repeat(18)}${'0'.repeat(14)}`, 0.5)).toBe(false)
    expect(hasSampledIn(`${'0'.repeat(18)}${'f'.repeat(14)}`, 0.5)).toBe(true)
  })
})

describe('aC3 — no orphan traces', () => {
  it('keeps or drops a trace whole, logs and spans together', () => {
    withRate('0.5', () => {
      const buffer = new ObservabilityBuffer()

      buffer.push(log(TRACE_KEEP))
      buffer.push(span(TRACE_KEEP))
      buffer.push(log(TRACE_DROP))
      buffer.push(span(TRACE_DROP))

      const kept = buffer.drain()

      expect(kept).toHaveLength(2)

      expect(
        kept.every((record) => {
          return record.traceId === TRACE_KEEP
        }),
      ).toBe(true)
    })
  })
})

describe('aC4 — metrics are never sampled', () => {
  it('keeps every metric at rate 0', () => {
    withRate('0', () => {
      const buffer = new ObservabilityBuffer()

      buffer.push(metric(TRACE_DROP))
      buffer.push(metric(undefined))
      buffer.push(log(TRACE_DROP))

      const kept = buffer.drain()

      expect(kept).toHaveLength(2)

      expect(
        kept.every((record) => {
          return 'unit' in record
        }),
      ).toBe(true)
    })
  })
})

describe('aC5 — errors always survive, with their context', () => {
  it.each(['ERROR', 'FATAL'] as const)('emits the FULL record set at rate 0 when a %s was logged', (level) => {
    withRate('0', () => {
      const buffer = new ObservabilityBuffer()

      buffer.push(log(TRACE_DROP))
      buffer.push(log(TRACE_DROP))
      buffer.push(log(TRACE_DROP, level))

      // asserting only that the error survived would pass the push-time design this plan rejected
      expect(buffer.drain()).toHaveLength(3)
    })
  })
})

describe('aC6 — timeout diagnostics survive', () => {
  it('keeps everything on a forced drain even at rate 0 with no error logged', () => {
    withRate('0', () => {
      const buffer = new ObservabilityBuffer()

      buffer.push(log(TRACE_DROP))
      buffer.push(span(TRACE_DROP))

      expect(buffer.drain({ force: true })).toHaveLength(2)
    })
  })
})

describe('aC7 — no cross-invocation leak', () => {
  it('samples invocation 2 on the same buffer after invocation 1 errored', () => {
    withRate('0', () => {
      const buffer = new ObservabilityBuffer()

      buffer.push(log(TRACE_DROP, 'ERROR'))
      expect(buffer.drain()).toHaveLength(1)

      // same buffer instance (warm container); a sticky flag not reset in drain() would disable sampling here
      buffer.push(log(TRACE_DROP))
      buffer.push(log(TRACE_DROP))

      expect(buffer.drain()).toHaveLength(0)
    })
  })
})

describe('aC8 — drops are countable', () => {
  it('reconciles generated, emitted and sampled-out counts', () => {
    withRate('0', () => {
      const buffer = new ObservabilityBuffer()
      const generated = 5

      for (let index = 0; index < generated; index += 1) {
        buffer.push(log(TRACE_DROP))
      }

      const emitted = buffer.drain().length

      expect(buffer.takeLossCounts().sampledOut).toBe(generated - emitted)
    })
  })

  it('zeroes the counters when taken, so each flush reports only its own delta', () => {
    withRate('0', () => {
      const buffer = new ObservabilityBuffer()

      buffer.push(log(TRACE_DROP))
      buffer.drain()

      expect(buffer.takeLossCounts()).toEqual({ dropped: 0, sampledOut: 1 })
      expect(buffer.takeLossCounts()).toEqual({ dropped: 0, sampledOut: 0 })
    })
  })
})

// B1: a survivor that does not say what it stood for makes every rate built on it unrecoverably low.
describe('sample-rate stamping', () => {
  it('stamps the surviving log and span with the rate they survived at', () => {
    withRate('0.5', () => {
      const buffer = new ObservabilityBuffer()

      buffer.push(log(TRACE_KEEP))
      buffer.push(span(TRACE_KEEP))

      const drained = buffer.drain()

      expect(drained).toHaveLength(2)

      expect(
        drained.map((record) => {
          return record.sampleRate
        }),
      ).toEqual([0.5, 0.5])
    })
  })

  it('leaves metrics unstamped — they bypass the sampler, so their probability is 1', () => {
    withRate('0.5', () => {
      const buffer = new ObservabilityBuffer()

      buffer.push(metric(TRACE_DROP))

      const [drained] = buffer.drain()

      expect(drained).toBeDefined()
      expect(drained?.sampleRate).toBeUndefined()
    })
  })

  it('leaves everything unstamped at rate 1 — an unconfigured deployment stays byte-identical', () => {
    withRate(undefined, () => {
      const buffer = new ObservabilityBuffer()

      buffer.push(log(TRACE_DROP))

      expect(buffer.drain()[0]?.sampleRate).toBeUndefined()
    })
  })

  it('leaves the batch unstamped when an error kept it whole — nothing was sampled away', () => {
    withRate('0.5', () => {
      const buffer = new ObservabilityBuffer()

      buffer.push(log(TRACE_DROP, 'ERROR'))
      buffer.push(log(TRACE_DROP))

      const drained = buffer.drain()

      expect(drained).toHaveLength(2)

      expect(
        drained.every((record) => {
          return record.sampleRate === undefined
        }),
      ).toBe(true)
    })
  })

  it('leaves a forced drain unstamped for the same reason', () => {
    withRate('0.5', () => {
      const buffer = new ObservabilityBuffer()

      buffer.push(log(TRACE_DROP))

      expect(buffer.drain({ force: true })[0]?.sampleRate).toBeUndefined()
    })
  })

  it('recovers true volume from the survivors within 3%', () => {
    withRate('0.2', () => {
      const buffer = new ObservabilityBuffer()
      const generated = 10_000

      // R is the TRAILING 56 bits, so a bare counter lands every id at the bottom of the space and the
      // whole batch drops. Knuth's multiplicative hash spreads the top 32 of those bits across it.
      for (let index = 0; index < generated; index += 1) {
        const bucket = Math.imul(index, 2654435761) >>> 0

        buffer.push(log(`${'0'.repeat(18)}${bucket.toString(16).padStart(8, '0')}${'0'.repeat(6)}`))
      }

      const estimated = buffer.drain().reduce((total, record) => {
        return total + 1 / (record.sampleRate ?? 1)
      }, 0)

      expect(Math.abs(estimated - generated) / generated).toBeLessThan(0.03)
    })
  })
})

// D1: `hasSampledIn` keeps an unbucketable record whatever the rate, so stamping it with that rate
// would claim a draw it never entered and inflate SUM(1/sampleRate) by 1/rate.
describe('sample-rate stamping — the unbucketable record', () => {
  it('keeps a record with no traceId and leaves it UNSTAMPED', () => {
    withRate('0.2', () => {
      const buffer = new ObservabilityBuffer()

      buffer.push(log(undefined))

      const drained = buffer.drain()

      expect(drained).toHaveLength(1)
      expect(drained[0]?.sampleRate).toBeUndefined()
    })
  })

  it('leaves a too-short traceId unstamped for the same reason', () => {
    withRate('0.2', () => {
      const buffer = new ObservabilityBuffer()

      buffer.push(log('abc'))

      expect(buffer.drain()[0]?.sampleRate).toBeUndefined()
    })
  })

  it('does not inflate the recovered count with unbucketable records', () => {
    withRate('0.2', () => {
      const buffer = new ObservabilityBuffer()

      for (let index = 0; index < 100; index += 1) {
        buffer.push(log(undefined))
      }

      const estimated = buffer.drain().reduce((total, record) => {
        return total + 1 / (record.sampleRate ?? 1)
      }, 0)

      // 100 kept at probability 1 must recover as 100, not 500.
      expect(estimated).toBe(100)
    })
  })
})
