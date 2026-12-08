import { afterEach, describe, expect, it, vi } from 'vitest'

import { detectOrigin } from '../platform.js'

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
