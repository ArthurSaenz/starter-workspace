import process from 'node:process'
import { afterEach, describe, expect, it } from 'vitest'

import { ObservabilityBuffer } from '../buffer.js'
import { LOG_LEVEL_ENV, Observability } from '../facade.js'
import { BASE_CONTEXT_ALLOW_LIST, BufferedLogger } from '../logger.js'
import { useLayerExpected } from './layer-env.js'

interface StoredRecord {
  _v?: unknown
  // Optional here on purpose: this shape is a cast target for `StampedRecord`, and comparability
  // tolerates optional-vs-required. Omitting it entirely makes the whole cast illegal, since `signal`
  // is a REQUIRED record field that no index signature can stand in for.
  signal?: unknown
  service?: unknown
  origin?: unknown
  eventId?: unknown
  ingestTs?: unknown
  traceId?: unknown
  level?: unknown
  message?: unknown
  ts?: unknown
  unit?: unknown
  value?: unknown
  timestamp?: unknown
  namespace?: unknown
  context?: unknown
  metadata?: unknown
  _truncated?: unknown
  name?: unknown
  method?: unknown
  requestId?: unknown
  spanId?: unknown
  parentSpanId?: unknown
  status?: unknown
  durationMs?: unknown
  [key: string]: unknown
}

interface LoggedError {
  error?: { name?: string; message?: string; stack?: string }
}

describe('allow-list by default', () => {
  // redactContext itself is fail-OPEN without a list; the deny-by-default guarantee has to hold at the LOGGER
  it('bufferedLogger keeps only BASE_CONTEXT_ALLOW_LIST keys when no allow-list is given', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js' }, buffer)

    logger.info('booking failed', {
      data: { passengerName: 'John Smith', dealId: 'D-1' },
      awsRequestId: 'req-123',
      durationMs: 12,
      stray: 'dropped',
    })

    const [record] = buffer.drain() as StoredRecord[]

    expect(record?.context).toEqual({ awsRequestId: 'req-123', durationMs: 12 })
    expect(BASE_CONTEXT_ALLOW_LIST).not.toContain('data')
  })

  it('bufferedLogger drops non-allow-listed keys and blanks customer data under `data` by default', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js', redactionAllowList: ['data', 'awsRequestId'] }, buffer)

    logger.info('booking failed', {
      data: { passengerName: 'John Smith', passportNumber: 'X1234567', dealId: 'D-1' },
      awsRequestId: 'req-123',
      stray: 'dropped',
    })

    const [record] = buffer.drain() as StoredRecord[]
    const context = record?.context as Record<string, unknown>

    expect(context).toEqual({
      data: { passengerName: '[denied]', passportNumber: '[denied]', dealId: 'D-1' },
      awsRequestId: 'req-123',
    })
    expect(JSON.stringify(record)).not.toContain('John Smith')
    expect(JSON.stringify(record)).not.toContain('X1234567')
  })

  it('bufferedLogger honours an explicit allow-list over the default', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js', redactionAllowList: ['dealType'] }, buffer)

    logger.info('ok', { dealType: 'flight', awsRequestId: 'req-1' })

    const [record] = buffer.drain() as StoredRecord[]

    expect(record?.context).toEqual({ dealType: 'flight' })
  })
})

describe('pII redaction wiring', () => {
  it('scrubs message, context values, and error message/stack before emit', () => {
    // profile is allow-listed so it survives to be VALUE-scrubbed; the logger is deny-by-default
    const logger = new BufferedLogger({ serviceName: 'orders', redactionAllowList: ['profile'] })

    logger.error('failed for user@example.com', {
      profile: 'card 4111111111111111',
      error: Object.assign(new Error('token at https://x.io/a?token=zzz'), {
        stack: 'at handler https://x.io/a?token=zzz',
      }),
    })

    const record = logger.buffer.drain()[0] as {
      message?: string
      context?: { profile?: unknown }
      error?: { message?: string; stack?: string }
    }

    expect(record.message).toBe('failed for [email]')
    expect(record.context?.profile).toBe('card [redacted]')
    expect(record.error?.message).toBe('token at https://x.io/a')
    expect(record.error?.stack).toBe('at handler https://x.io/a')
  })

  it('honors the redactionAllowList (fail-closed) for context keys', () => {
    const logger = new BufferedLogger({ serviceName: 'orders', redactionAllowList: ['dealType'] })

    logger.info('ctx', { dealType: 'RoundTrip', secretUser: 'a@b.com' })

    const record = logger.buffer.drain()[0] as { context?: Record<string, unknown> }

    expect(record.context).toEqual({ dealType: 'RoundTrip' })
    expect(record.context).not.toHaveProperty('secretUser')
  })
})

describe('error normalization at any level', () => {
  it('captures error passed to .info()/.warn(), not only ERROR/FATAL', () => {
    const logger = new BufferedLogger({ serviceName: 'orders' })

    logger.info('non-error level', { error: new Error('boom') })
    logger.warn('warn level', { error: new Error('kaboom') })

    const records = logger.buffer.drain() as Array<{ level?: string; error?: { message?: string } }>

    expect(records[0]?.error?.message).toBe('boom')
    expect(records[1]?.error?.message).toBe('kaboom')
  })
})

describe('extras that are not object literals', () => {
  // these shapes cannot be produced through the declared type; 160 composition roots annotate the logger `any`
  it('keeps an exception passed POSITIONALLY instead of silently discarding it', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js' }, buffer)

    const boom = new Error('SQS send failed')

    // an Error's own properties are non-enumerable, so Object.entries(err) was [] before normalisation
    ;(logger as unknown as { error: (m: string, e: unknown) => void }).error('SendMessageCommand', boom)

    const [record] = buffer.drain() as StoredRecord[]
    const error = (record as unknown as LoggedError | undefined)?.error

    expect(error?.name).toBe('Error')
    expect(error?.message).toBe('SQS send failed')
    expect(error?.stack).toBeTruthy()
  })

  // the `error` field is NOT part of `context`, so it survives the deny-by-default allow-list
  it('surfaces that exception in the dedicated error field, not in the redacted context', () => {
    const buffer = new ObservabilityBuffer()

    const logger = new BufferedLogger({ serviceName: 'svc.js' }, buffer)

    ;(logger as unknown as { warn: (m: string, e: unknown) => void }).warn('degraded', new Error('upstream'))

    const [record] = buffer.drain() as StoredRecord[]

    expect((record as unknown as LoggedError | undefined)?.error?.message).toBe('upstream')
    expect(record?.context ?? {}).toEqual({})
  })

  it('parks a bare string under one key instead of shredding it into index→character pairs', () => {
    const buffer = new ObservabilityBuffer()

    const logger = new BufferedLogger({ serviceName: 'svc.js' }, buffer, undefined, undefined)

    ;(logger as unknown as { info: (m: string, e: unknown) => void }).info('token issued', 'abc')

    const [record] = buffer.drain() as StoredRecord[]
    const context = (record?.context ?? {}) as Record<string, unknown>

    expect(context['0']).toBeUndefined()
    expect(context['1']).toBeUndefined()
  })

  it('leaves a normal object literal exactly as it was', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js' }, buffer, undefined, undefined)

    logger.info('ok', { awsRequestId: 'req-9' })

    const [record] = buffer.drain() as StoredRecord[]

    expect(record?.context).toEqual({ awsRequestId: 'req-9' })
  })
})

describe('deny-list composes with the allow-list', () => {
  it('lets allow-listed keys through untouched when the deny-list is empty', () => {
    const buffer = new ObservabilityBuffer()

    const logger = new BufferedLogger(
      { serviceName: 'svc.js', redactionAllowList: ['data', 'severity'], redactionDenyList: [] },
      buffer,
    )

    logger.info('lookup', { data: { dealId: 'D-1', category: 'FLT' }, severity: 3 })

    const [record] = buffer.drain() as StoredRecord[]

    expect(record?.context).toEqual({ data: { dealId: 'D-1', category: 'FLT' }, severity: 3 })
  })

  it('suppresses a denied key nested inside `data`, not only at the top level', () => {
    const buffer = new ObservabilityBuffer()

    const logger = new BufferedLogger(
      { serviceName: 'svc.js', redactionAllowList: ['data'], redactionDenyList: ['passengerName'] },
      buffer,
    )

    logger.info('booking', { data: { passengerName: 'Dana Cohen', dealId: 'D-1' } })

    const [record] = buffer.drain() as StoredRecord[]
    const data = (record?.context as { data?: { passengerName?: unknown; dealId?: unknown } })?.data

    // 227 of 575 backend call sites nest under `data`; matching must be depth-independent
    expect(data?.passengerName).toBe('[denied]')
    expect(data?.dealId).toBe('D-1')
  })

  it('matches denied keys case-insensitively', () => {
    const buffer = new ObservabilityBuffer()

    const logger = new BufferedLogger(
      { serviceName: 'svc.js', redactionAllowList: ['data'], redactionDenyList: ['dob'] },
      buffer,
    )

    logger.info('pax', { data: { DOB: '1980-04-12', Dob: '1990-01-01' } })

    const [record] = buffer.drain() as StoredRecord[]
    const data = (record?.context as { data?: { DOB?: unknown; Dob?: unknown } })?.data

    expect(data?.DOB).toBe('[denied]')
    expect(data?.Dob).toBe('[denied]')
  })

  it('still scrubs credentials and PII by VALUE even with an empty deny-list', () => {
    const buffer = new ObservabilityBuffer()

    const logger = new BufferedLogger(
      { serviceName: 'svc.js', redactionAllowList: ['data'], redactionDenyList: [] },
      buffer,
    )

    logger.info('outbound', {
      data: { contact: 'someone@example.com', auth: 'Bearer abc.def.ghi' },
    })

    const [record] = buffer.drain() as StoredRecord[]
    const data = (record?.context as { data?: { contact?: unknown; auth?: unknown } })?.data

    expect(data?.contact).toBe('[email]')
    expect(String(data?.auth)).not.toContain('abc.def.ghi')
  })

  it('carries both lists into createChild — the path the whole service layer uses', () => {
    const buffer = new ObservabilityBuffer()

    const parent = new BufferedLogger(
      { serviceName: 'svc.js', redactionAllowList: ['data'], redactionDenyList: ['passengerName'] },
      buffer,
    )

    const child = parent.createChild()

    child.info('via child', { data: { dealId: 'D-9', passengerName: 'Dana' }, stray: 'dropped' })

    const [record] = buffer.drain() as StoredRecord[]

    expect(record?.context).toEqual({ data: { dealId: 'D-9', passengerName: '[denied]' } })
  })

  // C-D3: a deny-list used to REPLACE the default allow-list, so the facade's 24 consumers were
  // fail-OPEN — any key at any depth reached the lake after `scrubText` alone.
  it('keeps the default allow-list fail-closed when only a deny-list is configured', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js', redactionDenyList: ['event'] }, buffer)

    logger.info('lookup', { awsRequestId: 'req-1', foo: { email: 'someone@example.com' } })

    const [record] = buffer.drain() as StoredRecord[]

    expect(record?.context).toEqual({ awsRequestId: 'req-1' })
  })

  it('still marks a denied key `[denied]` when the allow-list admits it', () => {
    const buffer = new ObservabilityBuffer()

    const logger = new BufferedLogger(
      { serviceName: 'svc.js', redactionAllowList: ['awsRequestId', 'event'], redactionDenyList: ['event'] },
      buffer,
    )

    logger.info('lookup', { awsRequestId: 'req-1', event: { headers: { cookie: 'a=b' } } })

    const [record] = buffer.drain() as StoredRecord[]

    expect(record?.context).toEqual({ awsRequestId: 'req-1', event: '[denied]' })
  })

  it('falls back to BASE_CONTEXT_ALLOW_LIST when NO list is configured', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js' }, buffer)

    logger.info('legacy', { data: { dealId: 'D-1' }, awsRequestId: 'req-1', rank: 3 })

    const [record] = buffer.drain() as StoredRecord[]

    expect(record?.context).toEqual({ awsRequestId: 'req-1' })
  })
})

describe('deny-side filtering', () => {
  it('carries a NON-empty deny-list through createChild', () => {
    const buffer = new ObservabilityBuffer()

    const parent = new BufferedLogger(
      { serviceName: 'svc.js', redactionAllowList: ['data'], redactionDenyList: ['passportNumber'] },
      buffer,
    )

    parent.createChild().info('via child', { data: { passportNumber: 'X1234567', dealId: 'D-1' } })

    const [record] = buffer.drain() as StoredRecord[]
    const data = (record?.context as { data?: { passportNumber?: unknown; dealId?: unknown } })?.data

    // the config rides on `[]` being truthy; `denyList?.length` would silently break the EMPTY case
    expect(data?.passportNumber).toBe('[denied]')
    expect(data?.dealId).toBe('D-1')
  })

  it('suppresses a denied key inside an ARRAY of objects', () => {
    const buffer = new ObservabilityBuffer()

    const logger = new BufferedLogger(
      { serviceName: 'svc.js', redactionAllowList: ['data'], redactionDenyList: ['passengerName'] },
      buffer,
    )

    logger.info('pax list', { data: { pax: [{ passengerName: 'Dana Cohen', seat: '12A' }] } })

    const [record] = buffer.drain() as StoredRecord[]
    const data = (record?.context as { data?: { pax?: { passengerName?: unknown; seat?: unknown }[] } })?.data

    expect(data?.pax?.[0]?.passengerName).toBe('[denied]')
    expect(data?.pax?.[0]?.seat).toBe('12A')
  })
})

describe('facade level and context configuration', () => {
  // OBS_LOG_LEVEL default/override/clamp behavior has its own suite: log-level.test.ts.
  useLayerExpected()

  afterEach(() => {
    delete process.env[LOG_LEVEL_ENV]
  })

  it('defaults to INFO — no longer hardcoded to DEBUG on the facade', () => {
    const obs = new Observability({ serviceName: 'svc.js', namespace: 'acme', contextAllowList: [] })

    expect(obs.logger.getLevelName()).toBe('INFO')
  })

  it('captures DEBUG once OBS_LOG_LEVEL=DEBUG is set — the level is effective, not merely reported', () => {
    process.env[LOG_LEVEL_ENV] = 'DEBUG'

    const obs = new Observability({ serviceName: 'svc.js', namespace: 'acme', contextAllowList: [] })

    obs.logger.debug('low level line')

    // getLevelName() alone would pass even if #threshold disagreed with #level
    expect(obs.logger.buffer.drain()).toHaveLength(1)
  })

  // C-D3: the facade's deny-list used to REPLACE the default allow-list, so its 24 consumers were
  // fail-OPEN. It now composes with it.
  it('is fail-closed like a bare logger: context off the allow-list never reaches the record', () => {
    const obs = new Observability({ serviceName: 'svc.js', namespace: 'acme', contextAllowList: ['data'] })

    obs.logger.appendKeys({ awsRequestId: 'req-1' })
    obs.logger.info('lookup', { data: { dealId: 'D-1' }, rank: 3 })

    const [record] = obs.logger.buffer.drain() as StoredRecord[]

    expect(record?.context).toEqual({ data: { dealId: 'D-1' } })
  })

  // handler-kit appends `awsRequestId`; left in `context` it kept the lake's `requestid` column NULL on every row
  it('promotes an appended awsRequestId to the requestId column, out of context', () => {
    const obs = new Observability({ serviceName: 'svc.js', namespace: 'acme', contextAllowList: [] })

    obs.logger.appendKeys({ awsRequestId: 'req-1', functionName: 'Repo - find' })
    obs.logger.info('lookup')

    const [record] = obs.logger.buffer.drain() as StoredRecord[]

    expect(record?.requestId).toBe('req-1')
    expect(record?.context).toEqual({ 'code.function.name': 'Repo - find' })
  })

  // the ELoggerSeverity ordinal routes an ERROR line to a Slack channel; without it the lake cannot tell a
  // routed sync summary from a real failure
  it('keeps the Slack-routing severity in context', () => {
    const obs = new Observability({ serviceName: 'svc.js', namespace: 'acme', contextAllowList: [] })

    obs.logger.error('Sync of Flights completed, 208 deals synced', { severity: 4 })

    const [record] = obs.logger.buffer.drain() as StoredRecord[]

    expect(record?.context).toEqual({ severity: 4 })
  })

  // a second lock behind the BO reveal path: a decrypted agent key must never reach the lake under any casing
  it('denies an apiKey field at any depth, matched case-insensitively', () => {
    const obs = new Observability({ serviceName: 'svc.js', namespace: 'acme', contextAllowList: [] })

    obs.logger.error('reveal failed', {
      errorMessage: { apiKey: 'FAKE-KEY-DO-NOT-USE', nested: { APIKEY: 'FAKE-KEY-DO-NOT-USE' } },
    })

    const [record] = obs.logger.buffer.drain() as StoredRecord[]

    expect(record?.context).toEqual({ errorMessage: { apiKey: '[denied]', nested: { APIKEY: '[denied]' } } })
    expect(JSON.stringify(record)).not.toContain('FAKE-KEY-DO-NOT-USE')
  })

  // the leak this deny-list exists for: five controllers logged the raw APIGatewayEvent at INFO
  it('admits BASE_CONTEXT_ALLOW_LIST plus the given contextAllowList, and only the base for []', () => {
    const extended = new Observability({ serviceName: 'svc.js', namespace: 'acme', contextAllowList: ['tenantId'] })
    const baseOnly = new Observability({ serviceName: 'svc.js', namespace: 'acme', contextAllowList: [] })
    const extra = { tenantId: 't-1', outcome: 'returned', rank: 3 }

    extended.logger.info('probe', extra)
    baseOnly.logger.info('probe', extra)

    const [extendedRecord] = extended.logger.buffer.drain() as StoredRecord[]
    const [baseRecord] = baseOnly.logger.buffer.drain() as StoredRecord[]

    expect(extendedRecord?.context).toEqual({ tenantId: 't-1', outcome: 'returned' })
    expect(baseRecord?.context).toEqual({ outcome: 'returned' })
  })

  it('blanks a raw request event nested under `data`', () => {
    const obs = new Observability({ serviceName: 'svc.js', namespace: 'acme', contextAllowList: ['data'] })

    obs.logger.info('Request start', {
      data: {
        awsRequestId: 'req-1',
        event: { headers: { Authorization: 'Bearer secret' }, body: '{"passportNumber":"X1234567"}' },
      },
    })

    const [record] = obs.logger.buffer.drain() as StoredRecord[]

    expect(record?.context).toEqual({ data: { awsRequestId: 'req-1', event: '[denied]' } })
    expect(JSON.stringify(record)).not.toContain('X1234567')
    expect(JSON.stringify(record)).not.toContain('Bearer secret')
  })
})

describe('customer data under `data`', () => {
  it('blanks names, documents and passenger lists, masks contacts, keeps ids', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'svc.js', redactionAllowList: ['data'] }, buffer)

    logger.info('order placed', {
      data: {
        orderId: '6750a1b2c3d4e5f601234567',
        status: 'paid',
        order: {
          FirstName: 'Dana',
          lastName: 'Cohen',
          dateOfBirth: '1990-01-01',
          email: 'dana@example.com',
          phone: '+972 50 123 4567',
          clientDetails: [{ name: 'Dana Cohen' }],
          passengers: [{ name: 'Avi Cohen' }],
          hotelName: 'Royal Beach',
        },
      },
    })

    const [record] = buffer.drain() as StoredRecord[]

    expect(record?.context).toEqual({
      data: {
        orderId: '6750a1b2c3d4e5f601234567',
        status: 'paid',
        order: {
          FirstName: '[denied]',
          lastName: '[denied]',
          dateOfBirth: '[denied]',
          email: '[email]',
          phone: '[phone]',
          clientDetails: '[denied]',
          passengers: '[denied]',
          hotelName: 'Royal Beach',
        },
      },
    })
  })
})
