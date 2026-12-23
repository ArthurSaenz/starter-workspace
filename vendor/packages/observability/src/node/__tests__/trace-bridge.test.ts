import { describe, expect, it } from 'vitest'

import { parseTraceparent } from '../trace-bridge.js'

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736'

const SPAN_ID = '00f067aa0ba902b7'

const TRACEPARENT = `00-${TRACE_ID}-${SPAN_ID}-01`

describe('parseTraceparent', () => {
  it('parseTraceparent returns the full TraceParent from a well-formed header', () => {
    expect(parseTraceparent(TRACEPARENT)).toEqual({ version: '00', traceId: TRACE_ID, spanId: SPAN_ID, flags: '01' })
  })

  it('parseTraceparent returns undefined for malformed headers', () => {
    expect(parseTraceparent(undefined)).toBeUndefined()
    expect(parseTraceparent('00-tooshort-abc-01')).toBeUndefined()
    expect(parseTraceparent(`00-${TRACE_ID}-${SPAN_ID}`)).toBeUndefined()
  })

  // non-HTTP events put anything under `headers`; a throw here would fail the invocation
  it('parseTraceparent returns undefined for a non-string header instead of throwing', () => {
    expect(parseTraceparent(42)).toBeUndefined()
    expect(parseTraceparent([TRACEPARENT])).toBeUndefined()
    expect(parseTraceparent({ traceparent: TRACEPARENT })).toBeUndefined()
    expect(parseTraceparent(null)).toBeUndefined()
  })

  it('parseTraceparent rejects a 32-char non-hex trace-id', () => {
    const nonHexTraceId = 'z'.repeat(32)

    expect(parseTraceparent(`00-${nonHexTraceId}-${SPAN_ID}-01`)).toBeUndefined()
  })

  it('parseTraceparent rejects an all-zero trace-id', () => {
    expect(parseTraceparent(`00-${'0'.repeat(32)}-${SPAN_ID}-01`)).toBeUndefined()
  })

  it('parseTraceparent rejects a header with fewer than 4 parts', () => {
    expect(parseTraceparent(`00-${TRACE_ID}-${SPAN_ID}`)).toBeUndefined()
  })

  it('parseTraceparent rejects an all-zero span-id', () => {
    expect(parseTraceparent(`00-${TRACE_ID}-${'0'.repeat(16)}-01`)).toBeUndefined()
  })

  it('parseTraceparent preserves flags and span-id (W3C sampled bit is not discarded)', () => {
    const parent = parseTraceparent(`00-${TRACE_ID}-${SPAN_ID}-01`)

    expect(parent?.spanId).toBe(SPAN_ID)
    expect(parent?.flags).toBe('01')
  })

  it('parseTraceparent parses the first 4 fields of a higher version with extra trailing fields', () => {
    const parent = parseTraceparent(`01-${TRACE_ID}-${SPAN_ID}-01-extra`)

    expect(parent).toEqual({ version: '01', traceId: TRACE_ID, spanId: SPAN_ID, flags: '01' })
  })

  it('parseTraceparent rejects the invalid "ff" version', () => {
    expect(parseTraceparent(`ff-${TRACE_ID}-${SPAN_ID}-01`)).toBeUndefined()
  })

  it('parseTraceparent rejects a version-00 header with trailing garbage (exactly 4 parts required)', () => {
    expect(parseTraceparent(`00-${TRACE_ID}-${SPAN_ID}-01-garbage`)).toBeUndefined()

    expect(parseTraceparent(`01-${TRACE_ID}-${SPAN_ID}-01-garbage`)).toEqual({
      version: '01',
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      flags: '01',
    })
  })
})
