import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  formatTraceparent,
  getActiveTraceId,
  getActiveTraceparent,
  hasSampledFlag,
  mintSpanId,
  mintTraceId,
  resetActiveTrace,
  setActiveTrace,
  withTraceparent,
} from '../trace.js'

const LOWER_HEX_32 = /^[0-9a-f]{32}$/
const LOWER_HEX_16 = /^[0-9a-f]{16}$/

describe('mintTraceId / mintSpanId', () => {
  it('mints a 32-char lowercase-hex trace id', () => {
    expect(mintTraceId()).toMatch(LOWER_HEX_32)
  })

  it('mints a 16-char lowercase-hex span id', () => {
    expect(mintSpanId()).toMatch(LOWER_HEX_16)
  })

  it('mints unique ids across calls', () => {
    expect(mintTraceId()).not.toBe(mintTraceId())
  })
})

describe('formatTraceparent', () => {
  const traceId = 'a'.repeat(32)
  const spanId = 'b'.repeat(16)

  it('encodes the sampled flag as bit0 (01)', () => {
    expect(formatTraceparent(traceId, spanId, true)).toBe(`00-${traceId}-${spanId}-01`)
  })

  it('encodes the unsampled flag (00)', () => {
    expect(formatTraceparent(traceId, spanId, false)).toBe(`00-${traceId}-${spanId}-00`)
  })
})

describe('hasSampledFlag — the single decision', () => {
  afterEach(() => {
    return vi.restoreAllMocks()
  })

  it('always samples at rate 1 and never at rate 0', () => {
    expect(hasSampledFlag(1)).toBe(true)
    expect(hasSampledFlag(0)).toBe(false)
  })

  it('defaults to always-sampled when no rate is given', () => {
    expect(hasSampledFlag()).toBe(true)
  })

  it('is a pure function of the sample rate: one decision reused across formats', () => {
    // Simulate the SDK: decide ONCE, then reuse for every header/event.
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const sampled = hasSampledFlag(0.2) // 0.5 < 0.2 → false, decided once

    // Even if Math.random later changes, the captured decision stays constant.
    vi.spyOn(Math, 'random').mockReturnValue(0.0)
    const first = formatTraceparent('a'.repeat(32), 'b'.repeat(16), sampled)
    const second = formatTraceparent('a'.repeat(32), 'b'.repeat(16), sampled)

    expect(sampled).toBe(false)
    expect(first).toBe(second)
    expect(first.endsWith('-00')).toBe(true)
  })
})

describe('withTraceparent', () => {
  // fetch normalises headers through new Headers(...); read values off it, don't deep-equal a plain object
  const lastHeaders = (inner: ReturnType<typeof vi.fn>): Headers => {
    return inner.mock.calls.at(-1)?.[1].headers as Headers
  }

  it('preserves a Headers-INSTANCE request (auth + content-type) and adds traceparent', async () => {
    // HttpClient passes init.headers as a Headers instance; spreading it drops every header
    const inner = vi.fn(async () => {
      return new Response(null, { status: 202 })
    })

    const wrapped = withTraceparent(inner as unknown as typeof fetch, '00-abc-def-01')

    await wrapped('/api/order', {
      method: 'POST',
      headers: new Headers({ authorization: 'Bearer token', 'content-type': 'application/json' }),
    })

    const headers = lastHeaders(inner)

    expect(headers.get('authorization')).toBe('Bearer token')
    expect(headers.get('content-type')).toBe('application/json')
    expect(headers.get('traceparent')).toBe('00-abc-def-01')
  })

  it('preserves plain-object headers and adds traceparent', async () => {
    const inner = vi.fn(async () => {
      return new Response(null, { status: 202 })
    })

    const wrapped = withTraceparent(inner as unknown as typeof fetch, '00-abc-def-01')

    await wrapped('/api/x', { method: 'POST', headers: { 'x-existing': '1' } })

    const headers = lastHeaders(inner)

    expect(headers.get('x-existing')).toBe('1')
    expect(headers.get('traceparent')).toBe('00-abc-def-01')
  })

  it('keeps a Request input’s own headers when no init.headers is passed', async () => {
    // any init.headers replaces the Request's headers wholesale, so an empty seed would strip its auth
    const inner = vi.fn(async () => {
      return new Response(null, { status: 202 })
    })

    const wrapped = withTraceparent(inner as unknown as typeof fetch, '00-abc-def-01')

    const request = new Request('http://localhost/api/order', {
      method: 'POST',
      headers: { authorization: 'Bearer token' },
    })

    await wrapped(request)

    const headers = lastHeaders(inner)

    expect(headers.get('authorization')).toBe('Bearer token')
    expect(headers.get('traceparent')).toBe('00-abc-def-01')
  })

  it('lets explicit init.headers win over a Request input’s headers (fetch semantics)', async () => {
    const inner = vi.fn(async () => {
      return new Response(null, { status: 202 })
    })

    const wrapped = withTraceparent(inner as unknown as typeof fetch, '00-abc-def-01')
    const request = new Request('http://localhost/api/order', { headers: { authorization: 'Bearer old' } })

    await wrapped(request, { headers: { authorization: 'Bearer new' } })

    expect(lastHeaders(inner).get('authorization')).toBe('Bearer new')
  })

  it('adds the header even when no init is provided', async () => {
    const inner = vi.fn(async () => {
      return new Response(null, { status: 202 })
    })

    const wrapped = withTraceparent(inner as unknown as typeof fetch, '00-abc-def-01')

    await wrapped('/api/x')
    expect(lastHeaders(inner).get('traceparent')).toBe('00-abc-def-01')
  })

  it('resolves a function provider lazily per request', async () => {
    const inner = vi.fn(async () => {
      return new Response(null, { status: 202 })
    })

    let current = '00-first-span-01'

    const provider = (): string => {
      return current
    }

    const wrapped = withTraceparent(inner as unknown as typeof fetch, provider)

    await wrapped('/api/x')
    expect(lastHeaders(inner).get('traceparent')).toBe('00-first-span-01')

    // A later request picks up the new value — the provider is resolved per call, not once.
    current = '00-second-span-01'
    await wrapped('/api/y')
    expect(lastHeaders(inner).get('traceparent')).toBe('00-second-span-01')
  })

  it('omits the header when the resolved provider value is empty but keeps existing headers', async () => {
    const inner = vi.fn(async () => {
      return new Response(null, { status: 202 })
    })

    const wrapped = withTraceparent(inner as unknown as typeof fetch, () => {
      return ''
    })

    await wrapped('/api/x', { method: 'POST', headers: { 'x-existing': '1' } })

    const headers = lastHeaders(inner)

    expect(headers.get('x-existing')).toBe('1')
    expect(headers.has('traceparent')).toBe(false)
  })

  it('does not attach traceparent to cross-origin requests (avoids forcing a CORS preflight)', async () => {
    vi.stubGlobal('location', { origin: 'https://site.com', href: 'https://site.com/' })
    const inner = vi.fn(async () => {
      return new Response(null, { status: 202 })
    })

    const wrapped = withTraceparent(inner as unknown as typeof fetch, '00-abc-def-01')

    // Cross-origin (e.g. an S3 presigned upload): header omitted, existing headers untouched.
    await wrapped('https://s3.amazonaws.com/bucket/key', { method: 'PUT', headers: { 'content-type': 'image/png' } })
    expect(lastHeaders(inner).has('traceparent')).toBe(false)
    expect(lastHeaders(inner).get('content-type')).toBe('image/png')

    // Same-origin (relative path) still gets the header.
    await wrapped('/api/order', { method: 'POST' })
    expect(lastHeaders(inner).get('traceparent')).toBe('00-abc-def-01')

    vi.unstubAllGlobals()
  })
})

const TRACE_ID = 'a'.repeat(32)
const ROOT_SPAN = 'b'.repeat(16)

describe('active trace → traceparent', () => {
  afterEach(() => {
    resetActiveTrace()
  })

  it('is empty before a trace is installed (SSR path emits no header)', () => {
    expect(getActiveTraceparent()).toBe('')
  })

  it('resolves to the ROOT span when no action is active', () => {
    setActiveTrace(TRACE_ID, ROOT_SPAN)

    expect(getActiveTraceparent()).toBe(`00-${TRACE_ID}-${ROOT_SPAN}-01`)
  })

  it('activates the trace: getActiveTraceId returns the minted id and the traceparent is non-empty', () => {
    // activation must expose the exact id that also travels in the outbound traceparent
    const traceId = mintTraceId()
    const rootSpan = mintSpanId()

    expect(getActiveTraceId()).toBe('')

    setActiveTrace(traceId, rootSpan)

    expect(getActiveTraceId()).toBe(traceId)
    expect(getActiveTraceparent()).not.toBe('')
    expect(getActiveTraceparent()).toBe(`00-${traceId}-${rootSpan}-01`)
  })

  it('always emits the sampled flag, so a parent-based backend sampler never drops the request', () => {
    setActiveTrace(TRACE_ID, ROOT_SPAN)

    expect(getActiveTraceparent().endsWith('-01')).toBe(true)
  })
})
