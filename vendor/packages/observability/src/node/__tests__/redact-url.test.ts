import { describe, expect, it } from 'vitest'

import { stripUrlQuery } from '../redact.js'

describe('stripUrlQuery', () => {
  it('returns undefined for an absent url', () => {
    expect(stripUrlQuery(undefined)).toBeUndefined()
    expect(stripUrlQuery('')).toBeUndefined()
  })

  it('strips the query string but keeps origin + path', () => {
    expect(stripUrlQuery('https://example.com/flights?token=secret&pii=42')).toBe('https://example.com/flights')
  })

  it('strips the hash fragment', () => {
    expect(stripUrlQuery('https://example.com/flights#access_token=abc')).toBe('https://example.com/flights')
  })

  it('leaves an identifier-free path untouched', () => {
    expect(stripUrlQuery('https://example.com/flights/search')).toBe('https://example.com/flights/search')
  })

  it('masks a UUID path segment', () => {
    expect(stripUrlQuery('https://example.com/users/550e8400-e29b-41d4-a716-446655440000')).toBe(
      'https://example.com/users/:id',
    )
  })

  it('masks a digits-only path segment', () => {
    expect(stripUrlQuery('https://example.com/orders/1234567')).toBe('https://example.com/orders/:id')
  })

  it('masks a long hex path segment', () => {
    expect(stripUrlQuery('https://example.com/t/abcdef0123456789')).toBe('https://example.com/t/:id')
  })

  it('masks a mixed alphanumeric identifier at or above the length threshold', () => {
    expect(stripUrlQuery('https://example.com/x/abc12345')).toBe('https://example.com/x/:id')
  })

  it('scrubs a short segment that follows a PII path prefix regardless of shape', () => {
    // `A1B2C3` is below the shape thresholds, but its position after `order` makes it PII.
    expect(stripUrlQuery('https://example.com/order/A1B2C3')).toBe('https://example.com/order/:id')
  })

  it('does not clobber a short non-identifier route not preceded by a PII prefix', () => {
    expect(stripUrlQuery('https://example.com/search/paris')).toBe('https://example.com/search/paris')
  })

  it('preserves a scheme-less bare host head while scrubbing its path', () => {
    expect(stripUrlQuery('web3.example.com/order/PNR123')).toBe('web3.example.com/order/:id')
  })

  it('scrubs a root-relative path', () => {
    expect(stripUrlQuery('/booking/XYZ789?ref=1')).toBe('/booking/:id')
  })
})
