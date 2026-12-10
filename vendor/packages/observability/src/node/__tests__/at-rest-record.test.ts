import { describe, expect, it } from 'vitest'

import { toAtRestRecord } from '../at-rest.js'

const ENVELOPE = {
  _v: '1',
  service: 'orders',
  origin: 'backend',
  eventId: '3f1c9a5e-0b2d-4e7a-9c11-2a6b8f0d4e21',
  ingestTs: '2026-03-19T14:05:00.140Z',
}

describe('toAtRestRecord', () => {
  it('stringifies and lowercases log context', () => {
    const out = toAtRestRecord({ ...ENVELOPE, signal: 'logs', context: { viewId: 'v1', retries: 3, ok: true } })

    expect(out.context).toEqual({ viewid: 'v1', retries: '3', ok: 'true' })
  })

  it('flattens a log payload map to string values with lowercase keys', () => {
    const out = toAtRestRecord({
      ...ENVELOPE,
      signal: 'logs',
      payload: { OrderId: 'o-1', attempts: 2, request: { pax: 3 } },
    })

    expect(out.payload).toEqual({ orderid: 'o-1', attempts: '2', request: '{"pax":3}' })
  })

  it('normalizes metric dimensions, metadata and a scalar value', () => {
    const out = toAtRestRecord({
      ...ENVELOPE,
      signal: 'metrics',
      value: 5,
      dimensions: { dealType: 'RoundTrip' },
      metadata: { bookingId: 7 },
    })

    expect(out.value).toEqual([5])
    expect(out.dimensions).toEqual({ dealtype: 'RoundTrip' })
    expect(out.metadata).toEqual({ bookingid: '7' })
  })

  it('leaves an array metric value untouched', () => {
    expect(toAtRestRecord({ ...ENVELOPE, signal: 'metrics', value: [1, 2] }).value).toEqual([1, 2])
  })

  it('normalizes top-level, event and link attributes of a span, leaving non-object entries alone', () => {
    const out = toAtRestRecord({
      ...ENVELOPE,
      signal: 'traces',
      attributes: { 'http.Method': 'GET', 'http.status_code': 200 },
      events: [{ name: 'exception', attributes: { 'exception.Escaped': false } }, 'odd'],
      links: [{ traceId: 'a', attributes: { Peer: 1 } }],
    })

    expect(out.attributes).toEqual({ 'http.method': 'GET', 'http.status_code': '200' })
    expect(out.events).toEqual([{ name: 'exception', attributes: { 'exception.escaped': 'false' } }, 'odd'])
    expect(out.links).toEqual([{ traceId: 'a', attributes: { peer: '1' } }])
  })

  it('normalizes attributes and metadata of an event', () => {
    const out = toAtRestRecord({
      ...ENVELOPE,
      signal: 'interactions',
      attributes: { Step: 2 },
      metadata: { UserId: 'u' },
    })

    expect(out.attributes).toEqual({ step: '2' })
    expect(out.metadata).toEqual({ userid: 'u' })
  })

  it('keeps the last of two keys that differ only in case', () => {
    const out = toAtRestRecord({ ...ENVELOPE, signal: 'logs', context: { userId: 'client', userid: 'server' } })

    expect(out.context).toEqual({ userid: 'server' })
  })

  it('keeps the signal field, which the stream reads as a partition key', () => {
    expect(toAtRestRecord({ ...ENVELOPE, signal: 'logs' }).signal).toBe('logs')
  })

  it('is idempotent', () => {
    const once = toAtRestRecord({
      ...ENVELOPE,
      signal: 'traces',
      attributes: { A: 1 },
      events: [{ attributes: { B: true } }],
    })

    expect(toAtRestRecord(once)).toEqual(once)
  })

  it('does not mutate its input', () => {
    const input = { ...ENVELOPE, signal: 'metrics', value: 1, dimensions: { Region: 'eu' } }

    toAtRestRecord(input)

    expect(input.value).toBe(1)
    expect(input.dimensions).toEqual({ Region: 'eu' })
  })

  it('returns a record without a known signal unchanged', () => {
    const input = { ...ENVELOPE, context: { Key: 1 } }

    expect(toAtRestRecord(input)).toBe(input)
  })

  it('does not let a __proto__ key swallow its entry', () => {
    const out = toAtRestRecord({ ...ENVELOPE, signal: 'logs', context: JSON.parse('{"__proto__":"x"}') as object })

    expect(Object.entries(out.context as object)).toEqual([['__proto__', 'x']])
  })
})
