/** `origin` is decided once, at init, by probing `window.mobileApi`, attached by `client-mobile`'s `injectionMobileApi()`. */

declare global {
  interface Window {
    mobileApi?: unknown
  }
}

export const detectOrigin = (): 'web' | 'mobile' => {
  return typeof window !== 'undefined' && window.mobileApi ? 'mobile' : 'web'
}
