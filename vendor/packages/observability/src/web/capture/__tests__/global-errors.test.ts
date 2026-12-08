import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installGlobalErrorCapture } from '../global-errors.js'

type Handler = (event: unknown) => void

describe('installGlobalErrorCapture', () => {
  const handlers = new Map<string, Handler>()

  const addEventListener = vi.fn((type: string, handler: Handler): void => {
    handlers.set(type, handler)
  })

  const removeEventListener = vi.fn((type: string): void => {
    handlers.delete(type)
  })

  const captureError = vi.fn()

  beforeEach(() => {
    handlers.clear()
    addEventListener.mockClear()
    removeEventListener.mockClear()
    captureError.mockClear()
    vi.stubGlobal('window', { addEventListener, removeEventListener })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('registers error + unhandledrejection listeners', () => {
    installGlobalErrorCapture({ captureError })

    expect(addEventListener).toHaveBeenCalledWith('error', expect.any(Function))
    expect(addEventListener).toHaveBeenCalledWith('unhandledrejection', expect.any(Function))
  })

  it('forwards an ErrorEvent carrying an Error verbatim with source metadata', () => {
    installGlobalErrorCapture({ captureError })
    const error = new Error('boom')

    handlers.get('error')?.({ error, message: 'boom', filename: 'app.js', lineno: 42, colno: 7 })

    expect(captureError).toHaveBeenCalledWith(error, {
      source: 'window.onerror',
      filename: 'app.js',
      lineno: 42,
      colno: 7,
    })
  })

  it('falls back to the message for an ErrorEvent with no Error object', () => {
    installGlobalErrorCapture({ captureError })

    handlers.get('error')?.({ message: 'script error', filename: 'a.js', lineno: 1 })

    expect(captureError).toHaveBeenCalledWith('script error', expect.objectContaining({ source: 'window.onerror' }))
  })

  it('forwards the rejection reason untouched for captureError to normalize', () => {
    installGlobalErrorCapture({ captureError })
    const reason = new Error('rejected')

    handlers.get('unhandledrejection')?.({ reason })
    handlers.get('unhandledrejection')?.({ reason: 'stringly-typed' })

    expect(captureError).toHaveBeenNthCalledWith(1, reason, { source: 'unhandledrejection' })
    expect(captureError).toHaveBeenNthCalledWith(2, 'stringly-typed', { source: 'unhandledrejection' })
  })

  it('teardown removes both listeners', () => {
    const teardown = installGlobalErrorCapture({ captureError })

    teardown()

    expect(removeEventListener).toHaveBeenCalledWith('error', expect.any(Function))
    expect(removeEventListener).toHaveBeenCalledWith('unhandledrejection', expect.any(Function))
  })
})
