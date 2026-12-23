import { afterEach, describe, expect, it, vi } from 'vitest'

import { detectOrigin, detectPlatform } from '../platform.js'

describe('detectOrigin', () => {
  afterEach(() => {
    return vi.unstubAllGlobals()
  })

  it("returns 'web' when there is no window", () => {
    vi.stubGlobal('window', undefined)
    expect(detectOrigin()).toBe('web')
  })

  it("returns 'web' when window has no mobileApi", () => {
    vi.stubGlobal('window', {})
    expect(detectOrigin()).toBe('web')
  })

  it("returns 'mobile' when window.mobileApi is present", () => {
    vi.stubGlobal('window', { mobileApi: { Device: {} } })
    expect(detectOrigin()).toBe('mobile')
  })
})

describe('detectPlatform', () => {
  afterEach(() => {
    return vi.unstubAllGlobals()
  })

  it("returns 'web' when there is no window", () => {
    vi.stubGlobal('window', undefined)
    expect(detectPlatform()).toBe('web')
  })

  it.each(['ios', 'android'] as const)("returns '%s' from the Capacitor global", (platform) => {
    vi.stubGlobal('window', {
      Capacitor: {
        getPlatform: () => {
          return platform
        },
      },
    })

    expect(detectPlatform()).toBe(platform)
  })

  it("returns 'web' for an unknown platform or a Capacitor without getPlatform", () => {
    vi.stubGlobal('window', {
      Capacitor: {
        getPlatform: () => {
          return 'electron'
        },
      },
    })

    expect(detectPlatform()).toBe('web')

    vi.stubGlobal('window', { Capacitor: {} })
    expect(detectPlatform()).toBe('web')
  })

  it("returns 'web' when getPlatform throws", () => {
    vi.stubGlobal('window', {
      Capacitor: {
        getPlatform: () => {
          throw new Error('half-initialised')
        },
      },
    })

    expect(detectPlatform()).toBe('web')
  })

  // the two probes read different globals, so a shell with mobileApi but no Capacitor global disagrees
  it("reports origin 'mobile' with platform 'web' when mobileApi is present but window.Capacitor is absent", () => {
    vi.stubGlobal('window', { mobileApi: { Device: {} } })
    expect(detectOrigin()).toBe('mobile')
    expect(detectPlatform()).toBe('web')
  })
})
