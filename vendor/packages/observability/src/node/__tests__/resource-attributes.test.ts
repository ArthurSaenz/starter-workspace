import { describe, expect, it } from 'vitest'

import { OTEL_RESOURCE_ATTRIBUTES_ENV, parseResourceAttributes, resolveRecordResource } from '../otel-env.js'

describe('parseResourceAttributes — OTEL_RESOURCE_ATTRIBUTES per the OTel env spec', () => {
  it('parses comma-separated key=value pairs', () => {
    expect(
      parseResourceAttributes({
        [OTEL_RESOURCE_ATTRIBUTES_ENV]: 'service.version=abc123,deployment.environment.name=dev',
      }),
    ).toStrictEqual({ 'service.version': 'abc123', 'deployment.environment.name': 'dev' })
  })

  it('percent-decodes values, as the spec allows for reserved characters', () => {
    expect(parseResourceAttributes({ [OTEL_RESOURCE_ATTRIBUTES_ENV]: 'k=a%2Cb%3Dc' })).toStrictEqual({ k: 'a,b=c' })
  })

  it('keeps a malformed escape verbatim rather than throwing on a cold start', () => {
    expect(parseResourceAttributes({ [OTEL_RESOURCE_ATTRIBUTES_ENV]: 'k=100%ZZ' })).toStrictEqual({ k: '100%ZZ' })
  })

  it('splits on the FIRST equals sign so a value may itself contain one', () => {
    expect(parseResourceAttributes({ [OTEL_RESOURCE_ATTRIBUTES_ENV]: 'k=a=b' })).toStrictEqual({ k: 'a=b' })
  })

  it('trims whitespace around keys and values', () => {
    expect(parseResourceAttributes({ [OTEL_RESOURCE_ATTRIBUTES_ENV]: ' service.version = v1 , x=y ' })).toStrictEqual({
      'service.version': 'v1',
      x: 'y',
    })
  })

  it('drops pairs with no separator, an empty key, or an empty value', () => {
    expect(parseResourceAttributes({ [OTEL_RESOURCE_ATTRIBUTES_ENV]: 'novalue,=orphan,empty=,ok=1,,' })).toStrictEqual({
      ok: '1',
    })
  })

  it('returns an empty map when the env is absent or blank', () => {
    expect(parseResourceAttributes({})).toStrictEqual({})
    expect(parseResourceAttributes({ [OTEL_RESOURCE_ATTRIBUTES_ENV]: '' })).toStrictEqual({})
  })
})

describe('resolveRecordResource', () => {
  it('reads service.version and service.namespace out of the resource env', () => {
    expect(
      resolveRecordResource({
        [OTEL_RESOURCE_ATTRIBUTES_ENV]: 'service.name=x,service.namespace=client-api,service.version=deadbeef',
      }),
    ).toStrictEqual({ serviceVersion: 'deadbeef', serviceNamespace: 'client-api' })
  })

  it('omits — never empties — a key the env does not carry', () => {
    expect(resolveRecordResource({})).toStrictEqual({})
    expect(resolveRecordResource({ [OTEL_RESOURCE_ATTRIBUTES_ENV]: 'service.name=x' })).toStrictEqual({})

    expect(
      resolveRecordResource({ [OTEL_RESOURCE_ATTRIBUTES_ENV]: 'service.version=,service.namespace=client-api' }),
    ).toStrictEqual({ serviceNamespace: 'client-api' })
  })
})
