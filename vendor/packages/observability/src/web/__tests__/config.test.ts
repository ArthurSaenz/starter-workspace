import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { OBSERVABILITY_DEFAULTS, buildFrontendContext } from '../config.js'

const createSessionStorage = (): Storage => {
  const map = new Map<string, string>()

  return {
    getItem: (key: string) => {
      return map.get(key) ?? null
    },
    setItem: (key: string, value: string) => {
      return map.set(key, value)
    },
    removeItem: (key: string) => {
      return map.delete(key)
    },
    clear: () => {
      return map.clear()
    },
    key: () => {
      return null
    },
    get length() {
      return map.size
    },
  } as Storage
}

describe('observability defaults', () => {
  it('pins the batch size and flush interval', () => {
    expect(OBSERVABILITY_DEFAULTS.batchSize).toBe(20)
    expect(OBSERVABILITY_DEFAULTS.flushIntervalMs).toBe(10_000)
  })
})

describe('buildFrontendContext', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { location: { href: 'https://example.com/callback?token=secret#access_token=ey' } })
    vi.stubGlobal('sessionStorage', createSessionStorage())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('strips both the query string and the hash fragment from the url', () => {
    const context = buildFrontendContext({ release: '1.0.0' })

    expect(context.url).toBe('https://example.com/callback')
  })

  it('mints a sessionId once and reuses it across builds', () => {
    const first = buildFrontendContext({ release: '1.0.0' })
    const second = buildFrontendContext({ release: '1.0.0' })

    expect(first.sessionId).toBeTruthy()
    expect(second.sessionId).toBe(first.sessionId)
  })

  it('omits commitHash when not provided and includes it when set', () => {
    expect(buildFrontendContext({ release: '1.0.0' }).commitHash).toBeUndefined()
    expect(buildFrontendContext({ release: '1.0.0', commitHash: 'abc123' }).commitHash).toBe('abc123')
  })

  it('detects platform when not given, and lets the config override it', () => {
    expect(buildFrontendContext({ release: '1.0.0' }).platform).toBe('web')

    vi.stubGlobal('window', {
      location: { href: 'https://example.com/' },
      Capacitor: {
        getPlatform: () => {
          return 'android'
        },
      },
    })

    expect(buildFrontendContext({ release: '1.0.0' }).platform).toBe('android')
    expect(buildFrontendContext({ release: '1.0.0', platform: 'ios' }).platform).toBe('ios')
  })

  it('omits appVersion when not provided and includes it when set', () => {
    expect(buildFrontendContext({ release: '1.0.0' })).not.toHaveProperty('appVersion')
    expect(buildFrontendContext({ release: '1.0.0', appVersion: '7.0.4' }).appVersion).toBe('7.0.4')
  })

  // module-scope throw here blanks the page; some webviews throw on the accessor, not just setItem
  it('survives a sessionStorage that throws on read', () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new DOMException('SecurityError')
      },
      setItem: () => {},
    })

    const context = buildFrontendContext({ release: '1.0.0' })

    expect(context.sessionId).toBeTruthy()
  })

  it('survives a sessionStorage that throws on write (private mode)', () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        return null
      },
      setItem: () => {
        throw new DOMException('QuotaExceededError')
      },
    })

    const context = buildFrontendContext({ release: '1.0.0' })

    expect(context.sessionId).toBeTruthy()
  })

  it('still mints an id when sessionStorage is absent entirely', () => {
    vi.stubGlobal('sessionStorage', undefined)

    expect(buildFrontendContext({ release: '1.0.0' }).sessionId).toBeTruthy()
  })
})
