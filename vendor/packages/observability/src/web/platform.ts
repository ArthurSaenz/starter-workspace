/** `origin` is decided once, at init, by probing `window.mobileApi`, attached by `client-mobile`'s `injectionMobileApi()`. */

declare global {
  interface Window {
    mobileApi?: unknown
    // Duck-typed, not imported: the SDK must not depend on Capacitor; its native runtime sets this global.
    Capacitor?: { getPlatform?: () => unknown }
  }
}

export const detectOrigin = (): 'web' | 'mobile' => {
  return typeof window !== 'undefined' && window.mobileApi ? 'mobile' : 'web'
}

/** Independent of `detectOrigin`: a shell can attach `mobileApi` without the Capacitor global, so the two may disagree. */
export const detectPlatform = (): 'web' | 'ios' | 'android' => {
  try {
    const platform = typeof window === 'undefined' ? undefined : window.Capacitor?.getPlatform?.()

    return platform === 'ios' || platform === 'android' ? platform : 'web'
  } catch {
    // a hostile or half-initialised global must not fail SDK init
    return 'web'
  }
}
