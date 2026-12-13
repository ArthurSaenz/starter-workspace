import { describe, expect, it } from 'vitest'

import { DEFAULT_CONTEXT_DENY_LIST } from '../logger.js'
import { hasDeniedKey, redactContext, toDenyKeySet } from '../redact.js'

describe('redactContext', () => {
  it('redactContext deep-scrubs nested arrays and object leaves', () => {
    const result = redactContext({ items: [{ token: 'Bearer abc.def-ghi' }, 'plain'] })

    expect(result).toEqual({ items: [{ token: 'Bearer [redacted]' }, 'plain'] })
  })

  it('redactContext survives reference cycles without recursing forever', () => {
    interface Cyclic {
      name: string
      self?: unknown
    }
    const cyclic: Cyclic = { name: 'root' }

    cyclic.self = cyclic

    const result = redactContext({ node: cyclic }) as { node: { name: unknown; self: unknown } }

    expect(result.node.name).toBe('root')
    expect(result.node.self).toBe('[cycle]')
  })

  it('redactContext caps recursion depth on deeply nested structures', () => {
    interface Nested {
      child?: unknown
      value?: string
    }
    let deep: Nested = { value: 'leaf' }

    for (let level = 0; level < 40; level += 1) {
      deep = { child: deep }
    }

    let cursor: unknown = (redactContext({ root: deep }) as { root: unknown }).root
    let hops = 0

    while (cursor && typeof cursor === 'object' && 'child' in cursor) {
      cursor = (cursor as { child: unknown }).child
      hops += 1
    }

    expect(cursor).toBe('[truncated]')
    expect(hops).toBeLessThan(40)
  })

  it('redactContext keeps all keys and scrubs string values when no allow-list', () => {
    const result = redactContext({ email: 'a@b.com', count: 3 })

    expect(result).toEqual({ email: '[email]', count: 3 })
  })

  it('redactContext fails closed to the allow-list when one is supplied', () => {
    const result = redactContext({ keep: 'a@b.com', drop: 'secret' }, ['keep'])

    expect(result).toEqual({ keep: '[email]' })
    expect(result).not.toHaveProperty('drop')
  })

  it('redactContext deep-scrubs nested string values', () => {
    const result = redactContext({ nested: { url: 'https://x.io/p?t=1' } })

    expect(result).toEqual({ nested: { url: 'https://x.io/p' } })
  })

  it('redactContext scrubs a Luhn-valid NUMERIC (non-string) card leaf but spares numeric ids', () => {
    const result = redactContext({ pan: 4111111111111111, epochMs: 1700000000000, small: 42 })

    expect(result).toEqual({ pan: '[redacted]', epochMs: 1700000000000, small: 42 })
  })
})

describe('redactContext — Map and Set values', () => {
  it('denies a key inside a Map by name', () => {
    const result = redactContext(
      {
        m: new Map([
          ['password', 'hunter2'],
          ['city', 'Paris'],
        ]),
      },
      undefined,
      [],
    )

    expect(result).toEqual({ m: { password: '[denied]', city: 'Paris' } })
  })

  it('denies a person key inside a Map and names a non-string key by its text', () => {
    const result = redactContext(
      {
        m: new Map<unknown, unknown>([
          ['email', 'x'],
          [1, 'a@b.com'],
        ]),
      },
      undefined,
      ['email'],
    )

    expect(result).toEqual({ m: { email: '[denied]', 1: '[email]' } })
  })

  it('scrubs a Set as an array', () => {
    expect(redactContext({ s: new Set(['a@b.com', 'plain']) })).toEqual({ s: ['[email]', 'plain'] })
  })

  it('marks a Map that contains itself as a cycle', () => {
    const map = new Map<string, unknown>()

    map.set('self', map)

    expect(redactContext({ m: map })).toEqual({ m: { self: '[cycle]' } })
  })

  it('marks a Map whose iterator throws as unserializable, without throwing', () => {
    class HostileMap extends Map<string, string> {
      override [Symbol.iterator](): MapIterator<[string, string]> {
        throw new Error('hostile')
      }
    }

    expect(redactContext({ m: new HostileMap([['a', 'b']]) })).toEqual({ m: '[unserializable]' })
  })
})

describe('hasDeniedKey — one normalised key for both classes', () => {
  const personDeny = toDenyKeySet(DEFAULT_CONTEXT_DENY_LIST)

  it.each([
    'card_number',
    'passport_number',
    'date_of_birth',
    'id_number',
    'first-name',
    'phoneNumber',
    'phone_number',
    'sessionId',
    'session_id',
    'privateKey',
    'accessKeyId',
    'bearer',
    'pin',
    'PIN',
    'otp',
    'cvv2',
  ])('denies %s', (key) => {
    expect(hasDeniedKey(key, personDeny)).toBe(true)
  })

  it.each(['shipping', 'mapping', 'pageToken', 'name', 'optional'])('keeps %s', (key) => {
    expect(hasDeniedKey(key, personDeny)).toBe(false)
  })
})
