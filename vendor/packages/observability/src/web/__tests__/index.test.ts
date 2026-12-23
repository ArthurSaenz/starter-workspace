import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { FrontendContext, IObservabilityWeb } from '../../shared/records.js'

const destroy = vi.fn()
const push = vi.fn()

const createQueue = vi.fn(() => {
  return { push, flush: vi.fn(), destroy }
})

const installGlobalErrorCapture = vi.fn(() => {
  return vi.fn()
})

const installWebVitals = vi.fn(() => {
  return vi.fn()
})

vi.mock('../transport/queue.js', () => {
  return {
    createQueue: (...args: unknown[]) => {
      return createQueue(...(args as []))
    },
  }
})

vi.mock('../capture/global-errors.js', () => {
  return {
    installGlobalErrorCapture: (...args: unknown[]) => {
      return installGlobalErrorCapture(...(args as []))
    },
  }
})

vi.mock('../capture/vitals.js', () => {
  return {
    installWebVitals: (...args: unknown[]) => {
      return installWebVitals(...(args as []))
    },
  }
})

const TRACEPARENT_RE = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/

const config = {
  endpoint: 'https://example.test/api/v1/observability/collect',
  service: 'client-ui',
  context: { release: '1.0.0' },
}

// initObservability runs at module-load time in client/ui's SSR path; it MUST NOT touch window at construction

const pageLocation = { href: 'https://app.example.test/page' }
const checkoutLocation = { href: 'https://app.example.test/checkout?token=secret#frag' }

describe('initObservability — SSR / non-browser guard', () => {
  it('returns an inert SDK without throwing when window is undefined', async () => {
    expect(typeof window).toBe('undefined')
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)

    expect(() => {
      sdk.log('INFO', 'server-side render')
      sdk.metric('ssrRender', '1', 'counter', 1)
      sdk.captureError(new Error('boom'))
      sdk.flush()
    }).not.toThrow()

    expect(sdk.getTraceId()).toMatch(/^[0-9a-f]{32}$/)
    expect(sdk.getTraceparent()).toBe('')
  })
})

describe('initObservability — browser path', () => {
  beforeEach(() => {
    vi.resetModules()

    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      location: pageLocation,
    })

    vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: 'visible' })
    destroy.mockClear()
    push.mockClear()
    createQueue.mockClear()
    installGlobalErrorCapture.mockClear()
    installWebVitals.mockClear()

    vi.stubGlobal('sessionStorage', {
      getItem: vi.fn(() => {
        return null
      }),
      setItem: vi.fn(),
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('wires nothing and sends nothing when disabled for the stage', async () => {
    const { initObservability, getActiveTraceparent } = await import('../index.js')

    const sdk = initObservability({ ...config, enabled: false })

    sdk.captureError(new Error('boom'))
    sdk.log('ERROR', 'x')

    expect(createQueue).not.toHaveBeenCalled()
    expect(installGlobalErrorCapture).not.toHaveBeenCalled()
    expect(installWebVitals).not.toHaveBeenCalled()
    expect(getActiveTraceparent()).toBe('')
  })

  it('getActiveTraceparent reflects the minted header after init', async () => {
    const { initObservability, getActiveTraceparent } = await import('../index.js')

    expect(getActiveTraceparent()).toBe('')

    const sdk = initObservability(config)

    expect(getActiveTraceparent()).toMatch(TRACEPARENT_RE)
    expect(sdk.getTraceparent()).toBe(getActiveTraceparent())
  })

  it('setContext mutates the context object the queue holds, capped to 32 chars', async () => {
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)
    const queueContext = (createQueue.mock.calls[0] as unknown as [unknown, FrontendContext])[1]

    sdk.setContext({ appVersion: '1.2.3' })
    expect(queueContext.appVersion).toBe('1.2.3')

    sdk.setContext({ appVersion: '9'.repeat(40) })
    expect(queueContext.appVersion).toBe('9'.repeat(32))
  })

  it('setContext is a no-op on the inert SDK and swallows a hostile argument', async () => {
    const { initObservability } = await import('../index.js')

    const inert = initObservability({ ...config, enabled: false })
    const live = initObservability(config)

    expect(() => {
      inert.setContext({ appVersion: '1.0.0' })
      live.setContext(null as unknown as { appVersion: string })
    }).not.toThrow()
  })

  // TR-1: the log sampler's "no" used to ride out as `-00`, and a parent-based backend sampler then
  // dropped that invocation's spans — ~80% of browser traffic at prod's 0.2.
  it('stamps the sampled flag even when the log sampler drops the view', async () => {
    const { initObservability, getActiveTraceparent } = await import('../index.js')
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99)

    const sdk = initObservability({ ...config, sampleRate: 0.2 })

    sdk.log('INFO', 'dropped by the local gate')
    sdk.startView()

    expect(eventsOf('logs')).toHaveLength(0)
    expect(getActiveTraceparent().endsWith('-01')).toBe(true)
    randomSpy.mockRestore()
  })

  it('tears down the previous instance on re-init (HMR / remount idempotency)', async () => {
    const { initObservability } = await import('../index.js')

    initObservability(config)
    const firstTeardown = installGlobalErrorCapture.mock.results[0]?.value as ReturnType<typeof vi.fn>
    const firstVitalsTeardown = installWebVitals.mock.results[0]?.value as ReturnType<typeof vi.fn>

    expect(destroy).not.toHaveBeenCalled()

    initObservability(config)

    expect(destroy).toHaveBeenCalledTimes(1)
    expect(firstTeardown).toHaveBeenCalledTimes(1)
    expect(firstVitalsTeardown).toHaveBeenCalledTimes(1)
    expect(createQueue).toHaveBeenCalledTimes(2)
  })
})

interface PushedEvent {
  signal: string
  sampleRate?: number
  traceId?: string
  viewId?: string
  seq?: number
  // field-by-field, not an index signature: noPropertyAccessFromIndexSignature vs dot-notation fight forever
  payload: { interactionType?: string; name?: string; route?: string; level?: string; context?: unknown }
}

const pushed = (): PushedEvent[] => {
  return push.mock.calls.map((call) => {
    return call[0] as PushedEvent
  })
}

const eventsOf = (signal: string): PushedEvent[] => {
  return pushed().filter((item) => {
    return item.signal === signal
  })
}

// viewId is the load-bearing correlation key: a late callback from a prior view is knowingly attributed to the new view
describe('startView — page-view re-mint + emit-time attribution', () => {
  beforeEach(async () => {
    vi.resetModules()

    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      location: checkoutLocation,
    })

    vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: 'visible' })
    push.mockClear()

    // Node >=22 exposes a REAL sessionStorage global; give each test its own
    const store = new Map<string, string>()

    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => {
        return store.get(key) ?? null
      },
      setItem: (key: string, value: string) => {
        store.set(key, value)
      },
    })
  })

  // `unstubAllGlobals` restores `stubGlobal`, NOT `spyOn` — a Math.random spy left standing would make
  // every later test in this block silently deterministic.
  let randomSpy: ReturnType<typeof vi.spyOn> | undefined

  afterEach(() => {
    vi.unstubAllGlobals()
    randomSpy?.mockRestore()
    randomSpy = undefined
  })

  it('stamps a viewId on the first log', async () => {
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)

    sdk.log('INFO', 'first')

    expect(eventsOf('logs')[0]?.viewId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('re-mints BOTH traceId and viewId on startView, and emits no event for it', async () => {
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)
    const firstTraceId = sdk.getTraceId()

    sdk.log('INFO', 'before nav')
    const firstViewId = eventsOf('logs')[0]?.viewId

    push.mockClear()
    sdk.startView()
    sdk.log('INFO', 'after nav')

    expect(sdk.getTraceId()).not.toBe(firstTraceId)
    expect(eventsOf('logs')[0]?.viewId).not.toBe(firstViewId)
    expect(eventsOf('interactions')).toHaveLength(0)
  })

  it('attributes a log emitted after a second startView to the SECOND view', async () => {
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)

    sdk.startView()
    const secondViewId = sdk.getTraceId()

    sdk.log('INFO', 'second view')
    const secondViewLogViewId = eventsOf('logs')[0]?.viewId

    sdk.startView()
    const thirdTraceId = sdk.getTraceId()

    push.mockClear()
    sdk.log('INFO', 'after nav')

    const [logEvent] = eventsOf('logs')

    expect(secondViewId).not.toBe(thirdTraceId)
    expect(logEvent?.viewId).not.toBe(secondViewLogViewId)
    expect(logEvent?.traceId).toBe(thirdTraceId)
  })

  it('stamps viewId on logs and metrics too (the primary join spans all signals)', async () => {
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)

    sdk.log('WARN', 'hello')
    sdk.metric('thing', '1', 'counter', 1)

    const viewId = eventsOf('logs')[0]?.viewId

    expect(viewId).toBeTruthy()
    expect(eventsOf('metrics')[0]?.viewId).toBe(viewId)
  })

  // the collector rejects a user event without an integer `seq`, so no trackInteraction ever reached the lake
  it('stamps a per-view monotonically increasing seq, reset by startView', async () => {
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)

    sdk.log('INFO', 'a')
    sdk.metric('thing', '1', 'counter', 1)
    sdk.trackInteraction('click', 'cta')
    sdk.startView()
    sdk.trackInteraction('click', 'cta')

    expect(
      pushed().map((event) => {
        return event.seq
      }),
    ).toEqual([0, 1, 2, 0])
  })

  // context.url was read once at init, so every error after an SPA navigation carried the landing page
  it('hands the queue the page url current at emit time, query stripped', async () => {
    const location = { href: 'https://app.example.test/landing' }

    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn(), location })
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)

    sdk.log('INFO', 'on landing')
    location.href = 'https://app.example.test/checkout?token=secret#frag'
    sdk.startView()
    sdk.captureError(new Error('after nav'))

    expect(
      push.mock.calls.map((call) => {
        return call[1]
      }),
    ).toEqual(['https://app.example.test/landing', 'https://app.example.test/checkout'])
  })

  // captureError already scrubbed its message; log did not, while carrying arbitrary caller text
  it('scrubs URLs out of a log message before it leaves the tab', async () => {
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)

    sdk.log('INFO', 'redirecting to https://example.com/pay?token=secret123')

    const message = eventsOf('logs')[0]?.payload as { message?: string } | undefined

    expect(message?.message).not.toContain('secret123')
  })

  it('scrubs PII from metric dimension values before they leave the tab (defense-in-depth)', async () => {
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)

    sdk.metric('thing', '1', 'counter', 1, { region: 'eu-west-1', contact: 'carol@example.com' })

    const payload = eventsOf('metrics')[0]?.payload as
      { dimensions?: { region?: string; contact?: string } } | undefined

    expect(payload?.dimensions?.region).toBe('eu-west-1')
    expect(payload?.dimensions?.contact).toBe('[email]')
  })

  it('denies person and credential keys in metric dimensions before they leave the tab', async () => {
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)

    sdk.metric('thing', '1', 'counter', 1, { region: 'eu-west-1', email: 'carol@example.com', apiKey: 'k' })

    const payload = eventsOf('metrics')[0]?.payload as { dimensions?: Record<string, string> } | undefined

    expect(payload?.dimensions).toEqual({ region: 'eu-west-1', email: '[denied]', apiKey: '[denied]' })
  })
})

describe('trackInteraction / startView — SSR inert path', () => {
  it('are noops on the server and never touch window or storage', async () => {
    vi.resetModules()
    push.mockClear()
    expect(typeof window).toBe('undefined')

    const { initObservability } = await import('../index.js')
    const sdk = initObservability(config)

    expect(() => {
      sdk.trackInteraction('click', 'checkout.submit')
      sdk.startView()
    }).not.toThrow()

    expect(push).not.toHaveBeenCalled()
  })
})

describe('captureError — breadcrumb tail (convenience, not the reconstruction mechanism)', () => {
  beforeEach(async () => {
    vi.resetModules()

    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      location: pageLocation,
    })

    vi.stubGlobal('document', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      visibilityState: 'visible',
    })

    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        return null
      },
      setItem: () => {},
    })

    push.mockClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('attaches the recent action trail to an error log', async () => {
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)

    sdk.trackInteraction('click', 'search.submit')
    sdk.trackInteraction('click', 'checkout.submit')
    push.mockClear()

    sdk.captureError(new Error('boom'))

    const [errorLog] = eventsOf('logs')
    const context = errorLog?.payload.context as { breadcrumbs?: { name: string }[] } | undefined

    const names = context?.breadcrumbs?.map((item) => {
      return item.name
    })

    expect(names).toEqual(['view', 'search.submit', 'checkout.submit'])
  })

  it('records a startView as a nav breadcrumb without shipping an event', async () => {
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)

    sdk.startView()
    push.mockClear()
    sdk.captureError(new Error('boom'))

    const [errorLog] = eventsOf('logs')
    const context = errorLog?.payload.context as { breadcrumbs?: { name: string }[] } | undefined

    const names = context?.breadcrumbs?.map((item) => {
      return item.name
    })

    expect(names).toEqual(['view', 'nav'])
    expect(eventsOf('interactions')).toHaveLength(0)
  })

  it('sends one log for an error repeated in a loop, and the next copy after the window says how many it swallowed', async () => {
    vi.useFakeTimers()

    try {
      const { initObservability } = await import('../index.js')
      const sdk = initObservability(config)
      const error = new Error('render loop')

      push.mockClear()
      for (let i = 0; i < 50; i += 1) sdk.captureError(error)

      expect(eventsOf('logs')).toHaveLength(1)

      vi.advanceTimersByTime(10_000)
      sdk.captureError(error)

      const logs = eventsOf('logs')

      expect(logs).toHaveLength(2)
      expect(logs[1]?.payload.context).toMatchObject({ suppressedRepeats: '49' })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('captureError — context allow-list reaches the enqueued payload', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn(), location: pageLocation })
    vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: 'visible' })

    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        return null
      },
      setItem: () => {},
    })

    push.mockClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const contextOfLastError = (): Record<string, unknown> | undefined => {
    return eventsOf('logs').at(-1)?.payload.context as Record<string, unknown> | undefined
  }

  it('keeps SDK-emitted keys with no app allow-list, scrubbing their values', async () => {
    const { initObservability } = await import('../index.js')
    const sdk = initObservability(config)

    sdk.captureError(new Error('boom'), {
      componentStack: 'at <Pay> mail a@b.com',
      source: 'window.onerror',
      filename: 'app.js',
      lineno: 4,
      colno: 9,
    })

    expect(contextOfLastError()).toMatchObject({
      componentStack: 'at <Pay> mail [email]',
      source: 'window.onerror',
      filename: 'app.js',
      lineno: 4,
      colno: 9,
    })
  })

  it('denies the backend default keys and scrubs the rest', async () => {
    const { initObservability } = await import('../index.js')
    const sdk = initObservability(config)

    sdk.captureError(new Error('boom'), {
      section: 'checkout',
      card: '4111111111111111',
      passengers: [{ name: 'Dana' }],
      authToken: 'abc',
    })

    expect(contextOfLastError()).toMatchObject({
      section: 'checkout',
      card: '[redacted]',
      passengers: '[denied]',
      authToken: '[denied]',
    })
  })

  it('denies the app redactionDenyList keys on top of the credential class', async () => {
    const { initObservability } = await import('../index.js')
    const sdk = initObservability({ ...config, redactionDenyList: ['payload'] })

    sdk.captureError(new Error('boom'), { payload: { a: 1 }, passengers: 'x', apiKey: 'k' })

    expect(contextOfLastError()).toMatchObject({ payload: '[denied]', passengers: 'x', apiKey: '[denied]' })
  })

  it('normalizes a non-Error throwable once, inside captureError', async () => {
    const { initObservability } = await import('../index.js')
    const sdk = initObservability(config)

    sdk.captureError('plain string')

    expect(eventsOf('logs').at(-1)?.payload).toMatchObject({ level: 'ERROR', message: 'plain string' })
  })
})

// inits at MODULE SCOPE in both UIs, so any throw escapes before an error boundary mounts and white-screens the app
describe('initObservability — crash-proof init', () => {
  beforeEach(() => {
    vi.resetModules()

    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      location: pageLocation,
    })

    vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: 'visible' })

    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        return null
      },
      setItem: () => {},
    })

    push.mockClear()
    createQueue.mockClear()
    installGlobalErrorCapture.mockClear()
    installWebVitals.mockClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('degrades to an inert SDK (does not throw) when a capture install throws', async () => {
    installGlobalErrorCapture.mockImplementationOnce(() => {
      throw new Error('capture boom')
    })

    const { initObservability } = await import('../index.js')

    let sdk: IObservabilityWeb | undefined

    expect(() => {
      sdk = initObservability(config)
    }).not.toThrow()

    push.mockClear()
    sdk?.log('INFO', 'after failed init')
    sdk?.trackInteraction('click', 'x')
    expect(push).not.toHaveBeenCalled()
  })

  it('does not throw and still emits when crypto.randomUUID is undefined (insecure context)', async () => {
    const realCrypto = globalThis.crypto

    // randomUUID (secure-context-only) is intentionally absent; getRandomValues is what the fallback rides
    vi.stubGlobal('crypto', { getRandomValues: realCrypto.getRandomValues.bind(realCrypto) })

    const { initObservability } = await import('../index.js')

    let sdk: IObservabilityWeb | undefined

    expect(() => {
      sdk = initObservability(config)
    }).not.toThrow()

    sdk?.log('INFO', 'after init')

    expect(eventsOf('logs')[0]?.viewId).toMatch(/^[0-9a-f-]{36}$/)
  })
})

// the SDK runs inside window.onerror and error boundaries: a throw from it would mask the app's own error
describe('public methods — never throw after init', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn(), location: pageLocation })
    vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: 'visible' })
    push.mockClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('swallows a BigInt or a throwing toJSON in a context, and keeps emitting afterwards', async () => {
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)

    const hostile = {
      toJSON: () => {
        throw new Error('toJSON boom')
      },
    }

    expect(() => {
      sdk.captureError(new Error('boom'), { feature: BigInt(1) })
      sdk.log('INFO', 'hostile', { feature: hostile })
    }).not.toThrow()

    expect(push).not.toHaveBeenCalled()

    sdk.log('INFO', 'still alive')
    expect(eventsOf('logs')).toHaveLength(1)
  })

  it('swallows a throwing attribute getter in trackInteraction', async () => {
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)

    const attributes = Object.defineProperty({}, 'plan', {
      enumerable: true,
      get: () => {
        throw new Error('getter boom')
      },
    }) as Record<string, string>

    expect(() => {
      sdk.trackInteraction('click', 'cta', { attributes })
    }).not.toThrow()
  })
})

// trackInteraction attributes/metadata were the one caller-supplied string map that reached the collector unscrubbed
describe('trackInteraction — attribute/metadata scrubbing', () => {
  beforeEach(async () => {
    vi.resetModules()

    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      location: pageLocation,
    })

    vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: 'visible' })

    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        return null
      },
      setItem: () => {},
    })

    push.mockClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('scrubs PII from trackInteraction attribute values before egress', async () => {
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)

    push.mockClear()
    sdk.trackInteraction('custom', 'x', { attributes: { contact: 'a@b.com' } })

    const [event] = eventsOf('interactions')
    const payload = event?.payload as { attributes?: { contact?: string } } | undefined

    expect(payload?.attributes?.contact).toBe('[email]')
  })

  it('denies person and credential keys in trackInteraction attributes and metadata', async () => {
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)

    push.mockClear()

    sdk.trackInteraction('custom', 'x', {
      attributes: { firstName: 'Dana', plan: 'gold' },
      metadata: { sessionToken: 'abc', note: 'ok' },
    })

    const [event] = eventsOf('interactions')

    const payload = event?.payload as
      { attributes?: Record<string, string>; metadata?: Record<string, string> } | undefined

    expect(payload?.attributes).toEqual({ firstName: '[denied]', plan: 'gold' })
    expect(payload?.metadata).toEqual({ sessionToken: '[denied]', note: 'ok' })
  })

  it('scrubs PII from trackInteraction metadata values too', async () => {
    const { initObservability } = await import('../index.js')

    const sdk = initObservability(config)

    push.mockClear()
    sdk.trackInteraction('custom', 'x', { metadata: { note: 'call +972-54-1234567' } })

    const [event] = eventsOf('interactions')
    const payload = event?.payload as { metadata?: { note?: string } } | undefined

    expect(payload?.metadata?.note).toBe('call [phone]')
  })
})
