import { afterEach, describe, expect, it, vi } from 'vitest'

import { readSessionStorage, safeRandomId, writeSessionStorage } from '../safe-globals.js'

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

// F-24: mirrors `EVENT_ID_SHAPE` in the public collector (`src/collector/validation.ts`), which validates
// `eventId` on receipt without a version/variant constraint — looser than UUID_V4 above, but this is
// the actual bar every id this function mints must clear to not be rejected server-side.
const COLLECTOR_EVENT_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A deterministic `getRandomValues` so the fallback path is exercised without real entropy. */
const seededGetRandomValues = <T extends ArrayBufferView>(array: T): T => {
  const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)

  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = index % 256
  }

  return array
}

describe('safeRandomId', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('returns a v4 UUID via crypto.randomUUID when available', () => {
    expect(safeRandomId()).toMatch(UUID_V4)
  })

  it('mints unique ids across calls', () => {
    expect(safeRandomId()).not.toBe(safeRandomId())
  })

  // insecure context: crypto.randomUUID is undefined, so calling it directly would throw at module scope
  it('falls back to a getRandomValues UUID when randomUUID is undefined (insecure context)', () => {
    vi.stubGlobal('crypto', { getRandomValues: seededGetRandomValues })

    expect(safeRandomId()).toMatch(UUID_V4)
  })

  it('falls back to getRandomValues when randomUUID itself throws', () => {
    vi.stubGlobal('crypto', {
      randomUUID: () => {
        throw new Error('SecurityError')
      },
      getRandomValues: seededGetRandomValues,
    })

    expect(safeRandomId()).toMatch(UUID_V4)
  })

  it('falls back to Math.random when crypto is entirely absent (never throws)', () => {
    vi.stubGlobal('crypto', undefined)

    expect(() => {
      return safeRandomId()
    }).not.toThrow()

    expect(safeRandomId()).toMatch(UUID_V4)
  })

  // F-24: the public collector now rejects an eventId that isn't UUID-shaped, so the Math.random
  // fallback — the path with the weakest entropy source — must still clear that bar every time.
  it('matches the collector eventId shape check on the crypto-absent fallback path', () => {
    vi.stubGlobal('crypto', undefined)

    expect(safeRandomId()).toMatch(COLLECTOR_EVENT_ID_SHAPE)
  })
})

describe('readSessionStorage / writeSessionStorage', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('returns undefined when sessionStorage is absent', () => {
    vi.stubGlobal('sessionStorage', undefined)

    expect(readSessionStorage('k')).toBeUndefined()
  })

  it('returns undefined when the accessor throws (embedded webview)', () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new Error('SecurityError')
      },
      setItem: () => {},
    })

    expect(readSessionStorage('k')).toBeUndefined()
  })

  it('round-trips a value through a working store', () => {
    const map = new Map<string, string>()

    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => {
        return map.get(key) ?? null
      },
      setItem: (key: string, value: string) => {
        map.set(key, value)
      },
    })

    writeSessionStorage('k', 'v')

    expect(readSessionStorage('k')).toBe('v')
  })

  it('does not throw when setItem throws (quota exceeded / private mode)', () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        return null
      },
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
    })

    expect(() => {
      return writeSessionStorage('k', 'v')
    }).not.toThrow()
  })
})
