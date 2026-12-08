import { describe, expect, it } from 'vitest'

import { ObservabilityBuffer } from '../buffer.js'
import { BufferedLogger } from '../logger.js'

interface StoredRecord {
  _v?: unknown
  // Optional here on purpose: this shape is a cast target for `StampedRecord`, and comparability
  // tolerates optional-vs-required. Omitting it entirely makes the whole cast illegal, since `signal`
  // is a REQUIRED record field that no index signature can stand in for.
  signal?: unknown
  service?: unknown
  origin?: unknown
  eventId?: unknown
  ingestTs?: unknown
  traceId?: unknown
  level?: unknown
  message?: unknown
  ts?: unknown
  unit?: unknown
  value?: unknown
  timestamp?: unknown
  namespace?: unknown
  context?: unknown
  metadata?: unknown
  _truncated?: unknown
  name?: unknown
  method?: unknown
  requestId?: unknown
  spanId?: unknown
  parentSpanId?: unknown
  status?: unknown
  durationMs?: unknown
  [key: string]: unknown
}

const DEEP_WALK_KEYS = ['data', 'dealId', 'hostile', 'root', 'a', 'b', 'c']

describe('values whose state is not in enumerable own properties', () => {
  // Object.entries is EMPTY for these; deepScrub used to rebuild each into {} before deny-by-default hid it
  it('renders a Date as ISO rather than an empty object', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js', redactionAllowList: DEEP_WALK_KEYS }, buffer)

    logger.info('query', { data: { createdAt: new Date(0) } })

    const [record] = buffer.drain() as StoredRecord[]
    const data = (record?.context as { data?: { createdAt?: unknown } })?.data

    expect(data?.createdAt).toBe('1970-01-01T00:00:00.000Z')
  })

  it('renders an id-like class instance via toString rather than dropping it', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js', redactionAllowList: DEEP_WALK_KEYS }, buffer)

    class FakeObjectId {
      readonly #hex = '507f1f77bcf86cd799439011'

      toString(): string {
        return this.#hex
      }
    }

    logger.info('query', { data: { _id: new FakeObjectId() } })

    const [record] = buffer.drain() as StoredRecord[]
    const data = (record?.context as { data?: { _id?: unknown } })?.data

    expect(data?._id).toBe('507f1f77bcf86cd799439011')
  })

  it('leaves a genuinely empty plain object alone', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js', redactionAllowList: DEEP_WALK_KEYS }, buffer)

    logger.info('query', { data: { filter: {} } })

    const [record] = buffer.drain() as StoredRecord[]
    const data = (record?.context as { data?: { filter?: unknown } })?.data

    expect(data?.filter).toEqual({})
  })

  it('still scrubs PII reached through toString', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js', redactionAllowList: DEEP_WALK_KEYS }, buffer)

    class Contact {
      toString(): string {
        return 'someone@example.com'
      }
    }

    logger.info('mail', { data: { to: new Contact() } })

    const [record] = buffer.drain() as StoredRecord[]
    const data = (record?.context as { data?: { to?: unknown } })?.data

    expect(data?.to).toBe('[email]')
  })
})

describe('a log call never breaks the request it observes', () => {
  // Object.entries invokes getters and Proxy traps; a throw here used to turn a handled error into a 502
  it('survives a throwing enumerable getter, keeping the rest of the record', () => {
    const doc: Record<string, unknown> = { safe: 'kept' }

    Object.defineProperty(doc, 'virtual', {
      enumerable: true,
      get: () => {
        throw new Error('virtual blew up')
      },
    })

    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js', redactionAllowList: DEEP_WALK_KEYS }, buffer)

    expect(() => {
      logger.error('query failed', { data: { doc }, dealId: 'D-1' })
    }).not.toThrow()

    const [record] = buffer.drain() as StoredRecord[]

    const context = record?.context as { dealId?: unknown; data?: unknown } | undefined

    expect(context?.dealId).toBe('D-1')
    expect(context?.data).toEqual({ doc: '[unserializable]' })
  })

  it('survives a Proxy whose ownKeys trap throws', () => {
    const hostile = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('ownKeys blew up')
        },
      },
    )

    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js', redactionAllowList: DEEP_WALK_KEYS }, buffer)

    expect(() => {
      logger.error('boom', { hostile })
    }).not.toThrow()

    expect(buffer.drain()).toHaveLength(1)
  })

  it('renders Map and Set contents instead of naming the type and losing the data', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js', redactionAllowList: DEEP_WALK_KEYS }, buffer)

    logger.info('query', { data: { seen: new Set(['a', 'b']), meta: new Map([['k', 'v']]) } })

    const [record] = buffer.drain() as StoredRecord[]
    const data = (record?.context as { data?: { seen?: unknown; meta?: unknown } })?.data

    expect(data?.seen).toBe('["a","b"]')
    expect(data?.meta).toBe('[["k","v"]]')
  })
})

describe('array shape is preserved', () => {
  const contextOf = (data: unknown): { data?: unknown } => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js', redactionAllowList: DEEP_WALK_KEYS }, buffer)

    logger.info('query', { data })

    const [record] = buffer.drain() as StoredRecord[]

    return (record?.context ?? {}) as { data?: unknown }
  }

  it('keeps the length and the positions of a sparse array', () => {
    const sparse: number[] = new Array<number>(3)

    sparse[0] = 1
    sparse[2] = 3

    // Object.entries skips holes, shifting every index after — silent corruption, not loss
    const seats = contextOf(sparse).data as unknown[]

    expect(seats).toHaveLength(3)
    expect(seats[2]).toBe(3)
  })

  it('does not turn a non-index own property into an array element', () => {
    const tagged: number[] & { tag?: string } = [1, 2]

    tagged.tag = 'x'

    expect(contextOf(tagged).data).toEqual([1, 2])
  })

  it('still scrubs inside arrays', () => {
    expect(contextOf(['someone@example.com']).data).toEqual(['[email]'])
  })
})

describe('a hostile array cannot take its siblings down', () => {
  it('contains a Proxy array whose length trap throws, leaving siblings intact', () => {
    const hostile = new Proxy([1, 2], {
      get: (target, prop, receiver) => {
        if (prop === 'length') {
          throw new Error('length trap blew up')
        }

        return Reflect.get(target, prop, receiver)
      },
    })

    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js', redactionAllowList: DEEP_WALK_KEYS }, buffer)

    logger.info('query', { root: { bad: hostile, good: { keep: 'me' } } })

    const [record] = buffer.drain() as StoredRecord[]
    const root = (record?.context as { root?: { bad?: unknown; good?: unknown } })?.root

    // scrubArray reads length/in outside the per-element guard; without the array-branch catch this blanks `root`
    expect(root?.bad).toBe('[unserializable]')
    expect(root?.good).toEqual({ keep: 'me' })
  })

  it('keeps a shared non-cyclic reference expandable after a sibling threw', () => {
    const shared = { keep: 'me' }

    const hostile = new Proxy([1], {
      has: () => {
        throw new Error('has trap blew up')
      },
    })

    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js', redactionAllowList: DEEP_WALK_KEYS }, buffer)

    logger.info('query', { a: hostile, b: shared, c: shared })

    const [record] = buffer.drain() as StoredRecord[]
    const context = record?.context as { a?: unknown; b?: unknown; c?: unknown } | undefined

    // the `finally` pop keeps `seen` honest when the descent throws, so a sibling isn't seen as `[cycle]`
    expect(context?.a).toBe('[unserializable]')
    expect(context?.b).toEqual({ keep: 'me' })
    expect(context?.c).toEqual({ keep: 'me' })
  })
})
