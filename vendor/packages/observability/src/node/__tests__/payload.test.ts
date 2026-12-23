import { Buffer } from 'node:buffer'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { scrubText } from '../../shared/redact.js'
import { DEFAULT_CONTEXT_DENY_LIST } from '../logger.js'
import {
  PAYLOAD_ENTRY_BUDGET_BYTES,
  PAYLOAD_MAX_PARSE_BYTES,
  PAYLOAD_MAX_VISITED_NODES,
  PAYLOAD_PERSON_DENY_LIST,
  PAYLOAD_TOTAL_BUDGET_BYTES,
  redactPayload,
} from '../payload.js'
import type { PayloadEntry } from '../payload.js'

vi.mock('../../shared/redact.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/redact.js')>()

  return { ...actual, scrubText: vi.fn(actual.scrubText) }
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.mocked(scrubText).mockClear()
})

/** Bytes a string occupies once embedded as a JSON string value in the record, quotes excluded. */
const escapedBytes = (value: string): number => {
  return Buffer.byteLength(JSON.stringify(value)) - 2
}

interface ParsedEntry {
  method?: unknown
  url?: unknown
  status?: unknown
  headers?: Record<string, unknown>
  body?: unknown
}

const walkOne = (entry: PayloadEntry): { raw: string; parsed: ParsedEntry; visited: number } => {
  const visitedNodes = new Map<string, number>()
  const { request: raw = '' } = redactPayload({ request: entry }, { stats: { visitedNodes } })

  return { raw, parsed: JSON.parse(raw) as ParsedEntry, visited: visitedNodes.get('request') ?? -1 }
}

const DENIED_KEYS = [
  'client_secret',
  'access_token',
  'x-api-token',
  'creditCardToken',
  'strPassword',
  'Authorization',
  'Set-Cookie',
  'x-api-key',
  'firstName',
  'passport',
  'card_number',
  'phone_number',
  'session_id',
  'pin',
]

const withDeniedKeys = (): Record<string, string> => {
  const value: Record<string, string> = { pageToken: 'page-2', name: 'Grand Hotel' }

  for (const key of DENIED_KEYS) {
    value[key] = 'sensitive-value'
  }

  return value
}

const EXPECTED_DENY_VIEW: Record<string, string> = {
  ...Object.fromEntries(
    DENIED_KEYS.map((key) => {
      return [key, '[denied]']
    }),
  ),
  pageToken: 'page-2',
  name: 'Grand Hotel',
}

/** The denied keys plus the two that must survive, read from a walked object. */
const denyView = (value: unknown): Record<string, unknown> => {
  const record = value as Record<string, unknown>

  return Object.fromEntries(
    Object.keys(EXPECTED_DENY_VIEW).map((key) => {
      return [key, record[key]]
    }),
  )
}

describe('redactPayload — shape (AC1)', () => {
  it('returns one JSON string per entry with absent parts omitted', () => {
    const result = redactPayload({
      request: { method: 'POST', url: 'https://api.example.com/v1/search', headers: { accept: 'json' }, kind: 'json' },
      response: { status: 200, body: { ok: true }, kind: 'json' },
    })

    expect(Object.keys(result)).toEqual(['request', 'response'])
    const { request = '', response = '' } = result

    expect(JSON.parse(request)).toEqual({
      method: 'POST',
      url: 'https://api.example.com/v1/search',
      headers: { accept: 'json' },
    })

    expect(JSON.parse(response)).toEqual({ status: 200, body: { ok: true } })
  })

  it('keeps a null status (a network error has no status)', () => {
    expect(walkOne({ status: null, body: 'ECONNRESET', kind: 'text' }).parsed).toEqual({
      status: null,
      body: '[non-json body 10 bytes]',
    })
  })
})

describe('redactPayload — key deny rules (AC2)', () => {
  it('denies credential and person keys in headers', () => {
    expect(denyView(walkOne({ headers: withDeniedKeys(), kind: 'json' }).parsed.headers)).toEqual(EXPECTED_DENY_VIEW)
  })

  it('denies credential and person keys in a JSON object body, at depth', () => {
    const { parsed } = walkOne({ body: { data: { items: [withDeniedKeys()] } }, kind: 'json' })
    const body = parsed.body as { data: { items: unknown[] } }

    expect(denyView(body.data.items[0])).toEqual(EXPECTED_DENY_VIEW)
  })

  it('denies credential and person keys in a JSON string body', () => {
    expect(denyView(walkOne({ body: JSON.stringify(withDeniedKeys()), kind: 'json' }).parsed.body)).toEqual(
      EXPECTED_DENY_VIEW,
    )
  })

  it('denies credential and person keys in a form body', () => {
    expect(denyView(walkOne({ body: withDeniedKeys(), kind: 'form' }).parsed.body)).toEqual(EXPECTED_DENY_VIEW)
  })

  it('takes the person list as an option', () => {
    const { parsed } = walkOne({ body: { name: 'Jane', city: 'Paris' }, kind: 'json' })

    expect(parsed.body).toEqual({ name: 'Jane', city: 'Paris' })

    const { x: raw = '' } = redactPayload({ x: { body: { name: 'Jane' }, kind: 'json' } }, { personDenyList: ['NAME'] })

    expect(JSON.parse(raw)).toEqual({ body: { name: '[denied]' } })
  })

  it('keeps the default person list in step with the logger deny list', () => {
    const carriers = new Set(['event', 'body', 'headers'])

    const expected = DEFAULT_CONTEXT_DENY_LIST.filter((key) => {
      return !carriers.has(key)
    })

    expect([...PAYLOAD_PERSON_DENY_LIST].sort()).toEqual(expected.sort())
  })
})

describe('redactPayload — body by kind (AC3)', () => {
  it('walks a JSON string body ≤ 1 MiB after parsing it', () => {
    expect(walkOne({ body: '{"hotel":"Grand","mail":"a.b@example.com"}', kind: 'json' }).parsed.body).toEqual({
      hotel: 'Grand',
      mail: '[email]',
    })
  })

  it('marks an unparseable JSON string as non-json', () => {
    expect(walkOne({ body: '{oops', kind: 'json' }).parsed.body).toBe('[non-json body 5 bytes]')
  })

  it('does not parse a JSON string over 1 MiB', () => {
    const body = JSON.stringify({ blob: 'x'.repeat(PAYLOAD_MAX_PARSE_BYTES) })
    const parse = vi.spyOn(JSON, 'parse')

    const { response: raw = '' } = redactPayload({ response: { body, kind: 'json' } })

    expect(parse).not.toHaveBeenCalled()
    parse.mockRestore()
    expect(JSON.parse(raw)).toEqual({ body: `[json body ${Buffer.byteLength(body)} bytes, not parsed]` })
  })

  it.each(['xml', 'text', 'binary', 'unknown'] as const)(
    'replaces a %s body with a size marker, never scrubbing it',
    (kind) => {
      const body = 'SECRET-BODY john.doe@example.com'

      const { parsed } = walkOne({ body, kind: kind as PayloadEntry['kind'] })

      expect(parsed.body).toBe(`[non-json body ${Buffer.byteLength(body)} bytes]`)

      for (const [argument] of vi.mocked(scrubText).mock.calls) {
        expect(argument).not.toContain('SECRET-BODY')
      }
    },
  )

  it('replaces a Buffer body with a size marker', () => {
    expect(walkOne({ body: Buffer.from('abcd'), kind: 'binary' }).parsed.body).toBe('[non-json body 4 bytes]')
  })
})

describe('redactPayload — scrubbing (AC4)', () => {
  it('strips the URL query and scrubs the URL', () => {
    const { parsed } = walkOne({
      url: 'https://api.example.com/orders/ABC123/a.b@example.com?token=secret&mail=x@y.com#frag',
      kind: 'json',
    })

    expect(parsed.url).toBe('https://api.example.com/orders/:id/:id')
  })

  it('scrubs string leaves and numeric leaves', () => {
    const { parsed } = walkOne({
      body: { note: 'call +972 50 123 4567 or mail a.b@example.com', pan: 4111111111111111, nights: 3 },
      kind: 'json',
    })

    expect(parsed.body).toEqual({ note: 'call [phone] or mail [email]', pan: '[redacted]', nights: 3 })
  })

  it('leaves no partial email or card at the cut point', () => {
    const tokens = [' john.doe@example.com ', ' 4111 1111 1111 1111 ']
    const step = 7
    const first = PAYLOAD_ENTRY_BUDGET_BYTES - 200

    for (const token of tokens) {
      for (let prefix = first; prefix < PAYLOAD_ENTRY_BUDGET_BYTES; prefix += step) {
        const note = `${'a'.repeat(prefix)}${token}${'b'.repeat(PAYLOAD_ENTRY_BUDGET_BYTES)}`
        const { raw } = walkOne({ body: { note }, kind: 'json' })

        expect(raw).not.toMatch(/john|example|4111|1111/)
        expect(escapedBytes(raw)).toBeLessThanOrEqual(PAYLOAD_ENTRY_BUDGET_BYTES)
      }
    }
  })
})

describe('redactPayload — budget and node cap (AC5)', () => {
  it('bounds a ~5 MB JSON object to the budget in valid JSON with a marker', () => {
    const body: Record<string, unknown> = {}
    const entryCount = 20000

    for (let index = 0; index < entryCount; index += 1) {
      body[`k${index}`] = { title: `item ${index} ${'z'.repeat(200)}`, tags: ['a', 'b', 'c'] }
    }

    expect(JSON.stringify(body).length).toBeGreaterThan(5_000_000)

    const { raw, parsed, visited } = walkOne({ body, kind: 'json' })

    expect(escapedBytes(raw)).toBeLessThanOrEqual(PAYLOAD_ENTRY_BUDGET_BYTES)
    expect((parsed.body as Record<string, unknown>)['[truncated]']).toMatch(/^kept \d+ of 20000 keys$/)
    expect(visited).toBeLessThanOrEqual(PAYLOAD_MAX_VISITED_NODES)
  })

  it('keeps whole array elements, then a "kept K of N" element', () => {
    const items = Array.from({ length: 1000 }, (_, index) => {
      return { id: index, text: 'y'.repeat(100) }
    })

    const { raw, parsed } = walkOne({ body: items, kind: 'json' })
    const body = parsed.body as unknown[]
    const marker = body.at(-1)

    expect(marker).toMatch(/^\[truncated: kept \d+ of 1000\]$/)
    expect(body.slice(0, -1)).toEqual(items.slice(0, body.length - 1))
    expect(escapedBytes(raw)).toBeLessThanOrEqual(PAYLOAD_ENTRY_BUDGET_BYTES)
  })

  it('stops at the node cap', () => {
    const { parsed, visited } = walkOne({ body: new Array<number>(100_000).fill(0), kind: 'json' })

    expect(visited).toBe(PAYLOAD_MAX_VISITED_NODES)
    expect((parsed.body as unknown[]).at(-1)).toBe(`[truncated: kept ${PAYLOAD_MAX_VISITED_NODES - 1} of 100000]`)
  })

  it('measures the escaped size: quotes, control chars and non-ASCII', () => {
    const awkward = '"\\\n\u0001é€😀\uD800'.repeat(5000)

    const { raw } = walkOne({ headers: { 'x-note': awkward }, body: { list: [awkward, awkward] }, kind: 'json' })

    expect(escapedBytes(raw)).toBeLessThanOrEqual(PAYLOAD_ENTRY_BUDGET_BYTES)
    // Within one awkward char of the budget: the accounting is exact, not just conservative.
    expect(escapedBytes(raw)).toBeGreaterThan(PAYLOAD_ENTRY_BUDGET_BYTES - 100)
  })
})

describe('redactPayload — column guard (AC6)', () => {
  it('turns entries past 256 KB into a marker', () => {
    const entries: Record<string, PayloadEntry> = {}
    const entryCount = 12

    for (let index = 0; index < entryCount; index += 1) {
      entries[`call${index}`] = { body: { blob: 'q'.repeat(PAYLOAD_ENTRY_BUDGET_BYTES) }, kind: 'json' }
    }

    const result = redactPayload(entries)
    const values = Object.values(result)

    const droppedMarker = JSON.stringify('[dropped: payload budget]')

    const dropped = values.filter((value) => {
      return value === droppedMarker
    })

    const walked = values.filter((value) => {
      return value !== droppedMarker
    })

    expect(values).toHaveLength(entryCount)
    expect(dropped.length).toBeGreaterThan(0)

    expect(
      walked.reduce((sum, value) => {
        return sum + escapedBytes(value)
      }, 0),
    ).toBeLessThanOrEqual(PAYLOAD_TOTAL_BUDGET_BYTES)
  })
})

describe('redactPayload — hostile input (AC7)', () => {
  const bodyOf = (body: unknown): unknown => {
    return walkOne({ body, kind: 'json' }).parsed.body
  }

  it('marks a cycle', () => {
    const node: Record<string, unknown> = { id: 1 }

    Object.assign(node, { self: node })

    expect(bodyOf(node)).toEqual({ id: 1, self: '[cycle]' })
  })

  it('isolates a throwing getter to its key', () => {
    const body = { ok: 1 }

    Object.defineProperty(body, 'bad', {
      enumerable: true,
      get: () => {
        throw new Error('boom')
      },
    })

    expect(bodyOf(body)).toEqual({ ok: 1, bad: '[unserializable]' })
  })

  it('survives a Proxy with throwing traps', () => {
    const throwing = (): never => {
      throw new Error('trap')
    }

    const allTraps = new Proxy({}, { ownKeys: throwing, get: throwing, getPrototypeOf: throwing })
    const getOnly = new Proxy({ a: 1 }, { get: throwing })

    expect(bodyOf({ allTraps, getOnly, ok: true })).toEqual({
      allTraps: '[unserializable]',
      getOnly: { a: '[unserializable]' },
      ok: true,
    })
  })

  it('keeps an own __proto__ key as data', () => {
    const parsed = bodyOf(JSON.parse('{"__proto__":{"polluted":true},"ok":2}')) as Record<string, unknown>

    expect(Object.hasOwn(parsed, '__proto__')).toBe(true)
    expect(Object.getOwnPropertyDescriptor(parsed, '__proto__')?.value).toEqual({ polluted: true })
    expect(parsed).toHaveProperty('ok', 2)
    expect({}).not.toHaveProperty('polluted')
  })

  it('cuts nesting deeper than 16', () => {
    let deep: Record<string, unknown> = { leaf: true }
    const levels = 40

    for (let index = 0; index < levels; index += 1) {
      deep = { next: deep }
    }

    const { raw } = walkOne({ body: deep, kind: 'json' })

    expect(raw).toContain('[truncated]')
    expect(raw).not.toContain('leaf')
  })

  it('writes BigInt as a string, sparse holes and undefined/function values as JSON does', () => {
    const sparse: number[] = [1]

    sparse[2] = 3

    expect(
      bodyOf({
        big: 12345678901234567890n,
        sparse,
        gone: undefined,
        fn: () => {
          return 1
        },
        sym: Symbol('s'),
        list: [
          undefined,
          () => {
            return 1
          },
        ],
        keep: 'yes',
      }),
    ).toEqual({ big: '12345678901234567890', sparse: [1, null, 3], list: [null, null], keep: 'yes' })
  })

  it('turns one failing entry into "[unserializable]" and keeps the others', () => {
    const failing = new Proxy({} as PayloadEntry, {
      get: () => {
        throw new Error('boom')
      },
    })

    const result = redactPayload({
      bad: failing,
      empty: null as unknown as PayloadEntry,
      good: { status: 200, kind: 'json' },
    })

    const { bad = '', empty = '', good = '' } = result

    expect(JSON.parse(bad)).toBe('[unserializable]')
    expect(JSON.parse(empty)).toBe('[unserializable]')
    expect(JSON.parse(good)).toEqual({ status: 200 })
  })

  it('never throws when the entries map itself is hostile', () => {
    const entries = new Proxy({} as Record<string, PayloadEntry>, {
      ownKeys: () => {
        throw new Error('boom')
      },
    })

    expect(redactPayload(entries)).toEqual({})
  })
})

describe('payload.ts ships unwired (AC8)', () => {
  const sourceRoot = fileURLToPath(new URL('../../', import.meta.url))
  const PAYLOAD_IMPORT = /from\s+['"](?:\.{1,2}\/)+(?:[\w-]+\/)*payload(?:\.js)?['"]/
  // `LogExtra.payload` imports the entry TYPE; a one-line type-only import or re-export wires nothing.
  const TYPE_ONLY_STATEMENT = /^(?:import|export) type .*$/gm

  const listSources = (directory: string): string[] => {
    return readdirSync(directory, { withFileTypes: true }).flatMap((dirent) => {
      const path = join(directory, dirent.name)

      if (dirent.isDirectory()) return dirent.name === '__tests__' ? [] : listSources(path)

      return dirent.name.endsWith('.ts') ? [path] : []
    })
  }

  it('has no runtime importer in src/', () => {
    const importers = listSources(sourceRoot).filter((path) => {
      return PAYLOAD_IMPORT.test(readFileSync(path, 'utf8').replace(TYPE_ONLY_STATEMENT, ''))
    })

    expect(importers).toEqual([])
  })
})
