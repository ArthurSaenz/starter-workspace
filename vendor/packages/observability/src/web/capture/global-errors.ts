/** Uncaught errors + unhandled rejections; no app installs these listeners today, the SDK fills that gap. */
import type { IObservabilityWeb } from '../../shared/records.js'

export const installGlobalErrorCapture = (sdk: Pick<IObservabilityWeb, 'captureError'>): (() => void) => {
  const onError = (event: ErrorEvent) => {
    return sdk.captureError(event.error ?? event.message, {
      source: 'window.onerror',
      filename: event.filename,
      lineno: event.lineno,
      colno: event.colno,
    })
  }

  const onRejection = (event: PromiseRejectionEvent) => {
    return sdk.captureError(event.reason, { source: 'unhandledrejection' })
  }

  window.addEventListener('error', onError)
  window.addEventListener('unhandledrejection', onRejection)

  return () => {
    window.removeEventListener('error', onError)
    window.removeEventListener('unhandledrejection', onRejection)
  }
}
