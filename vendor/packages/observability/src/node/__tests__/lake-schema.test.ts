import { describe, expect, it } from 'vitest'

import lakeSchema from '../../schema/lake-schema.json' with { type: 'json' }
import type {
  InteractionRecord,
  LogErrorDetails,
  LogRecord,
  MetricRecord,
  SpanEvent,
  SpanLink,
  TraceRecord,
} from '../interfaces.js'

// `Required<…>` makes each sample list EVERY key of its record type: a key added to or removed from the
// TypeScript record fails ts-check here, and a mismatch with the JSON fails the tests below. `_truncated`
// is stamped by the oversize path and is deliberately never a column.
type Sample<T> = Required<Omit<T, '_truncated' | 'signal'>>

const ENVELOPE = {
  _v: '1',
  service: 'orders',
  serviceNamespace: 'client-api',
  origin: 'backend',
  eventId: 'e1',
  ingestTs: '2026-10-13T00:00:00.000Z',
  traceId: '0af7651916cd43dd8448eb211c80319c',
  sampleRate: 1,
} as const

const NOW = '2026-10-13T00:00:00.000Z'
const ERROR: Required<LogErrorDetails> = { name: 'Error', message: 'm', cause: 'c', stack: 's' }
const SPAN_EVENT: Required<SpanEvent> = { name: 'e', timestamp: NOW, attributes: { k: 'v' } }
const SPAN_LINK: Required<SpanLink> = { traceId: 't', spanId: 's', attributes: { k: 'v' } }

const LOGS: Sample<LogRecord> = {
  ...ENVELOPE,
  ts: NOW,
  spanId: 's',
  level: 'ERROR',
  severityNumber: 17,
  message: 'm',
  method: 'GET',
  requestId: 'r',
  error: ERROR,
  context: { k: 'v' },
  serviceVersion: '1',
  scopeName: 'n',
  payload: { k: 'v' },
}

const METRICS: Sample<MetricRecord> = {
  ...ENVELOPE,
  timestamp: NOW,
  namespace: 'ns',
  name: 'n',
  value: [1],
  unit: 'ms',
  kind: 'gauge',
  temporality: 'delta',
  dimensions: { k: 'v' },
  metadata: { k: 'v' },
  serviceVersion: '1',
  endTimestamp: NOW,
}

const TRACES: Sample<TraceRecord> = {
  ...ENVELOPE,
  spanId: 's',
  parentSpanId: 'p',
  name: 'n',
  startTime: NOW,
  endTime: NOW,
  durationMs: 1,
  status: 'OK',
  statusMessage: 'm',
  kind: 'SERVER',
  attributes: { k: 'v' },
  events: [SPAN_EVENT],
  scopeName: 'n',
  scopeVersion: 'v',
  serviceVersion: '1',
  links: [SPAN_LINK],
}

const INTERACTIONS: Sample<InteractionRecord> = {
  ...ENVELOPE,
  ts: NOW,
  interactionType: 'click',
  name: 'n',
  viewId: 'v',
  sessionId: 's',
  seq: 1,
  actionId: 'a',
  spanId: 's',
  route: '/',
  attributes: { k: 'v' },
  metadata: { k: 'v' },
  serviceVersion: '1',
}

const SAMPLES: Record<string, object> = { logs: LOGS, metrics: METRICS, traces: TRACES, interactions: INTERACTIONS }

const MAP_TYPE = 'map<string,string>'

const columnTypes = new Map(
  lakeSchema.columns.map((column) => {
    return [column.name, column.type]
  }),
)

const structFieldNames = (type: string): string[] => {
  return type
    .split(/[<>,]/)
    .filter((part) => {
      return part.includes(':')
    })
    .map((part) => {
      return part.split(':')[0] ?? ''
    })
}

const lowerKeys = (value: object): string[] => {
  return Object.keys(value).map((key) => {
    return key.toLowerCase()
  })
}

const hasPlainObjectShape = (value: unknown): value is object => {
  return Boolean(value) && typeof value === 'object'
}

/** Whether a sample value can land in a column of this Glue type; struct fields are compared by name. */
const fitsType = (value: unknown, type: string): boolean => {
  if (type === 'string') return typeof value === 'string'
  if (type === 'double' || type === 'int') return typeof value === 'number'
  if (type === 'array<double>')
    return (
      Array.isArray(value) &&
      value.every((item) => {
        return typeof item === 'number'
      })
    )
  if (type === MAP_TYPE) return hasPlainObjectShape(value) && !Array.isArray(value)
  if (type.startsWith('array<struct<')) {
    return (
      Array.isArray(value) &&
      value.every((item) => {
        return lowerKeys(item).sort().join() === structFieldNames(type).sort().join()
      })
    )
  }
  if (type.startsWith('struct<')) {
    return hasPlainObjectShape(value) && lowerKeys(value).sort().join() === structFieldNames(type).sort().join()
  }

  return false
}

describe('lake-schema.json against the TypeScript records', () => {
  it('has a sample for every table, and nothing else', () => {
    expect(Object.keys(SAMPLES).sort()).toEqual(Object.keys(lakeSchema.tables).sort())
  })

  describe.each(Object.entries(lakeSchema.tables))('%s', (signal, columns) => {
    const sample = SAMPLES[signal] ?? {}

    it('has exactly the record keys as columns', () => {
      expect([...columns].sort()).toEqual(lowerKeys(sample).sort())
    })

    it.each(columns)('column %s has a type the record value fits', (column) => {
      const key = Object.keys(sample).find((candidate) => {
        return candidate.toLowerCase() === column
      })

      const type = columnTypes.get(column) ?? ''

      expect(fitsType((sample as Record<string, unknown>)[key ?? ''], type), type).toBe(true)
    })

    it('spells every map column as one lowercase word in the record', () => {
      const mapColumns = columns.filter((column) => {
        return columnTypes.get(column) === MAP_TYPE
      })

      for (const column of mapColumns) {
        expect(Object.keys(sample)).toContain(column)
      }
    })
  })
})

describe('lake-schema.json internal consistency', () => {
  const names = lakeSchema.columns.map((column) => {
    return column.name
  })

  const partitionNames = lakeSchema.partitionKeys.map((key) => {
    return key.name
  })

  const tableColumns = Object.values(lakeSchema.tables).flat()

  it('declares each column once, lowercase, as Glue stores it', () => {
    expect(new Set(names).size).toBe(names.length)

    expect(
      names.filter((name) => {
        return name !== name.toLowerCase()
      }),
    ).toEqual([])
  })

  it('has no partition key among the data columns', () => {
    expect(
      names.filter((name) => {
        return partitionNames.includes(name)
      }),
    ).toEqual([])
  })

  it('reads only declared columns, once per table, and leaves no declared column unread', () => {
    expect(
      tableColumns.filter((column) => {
        return !columnTypes.has(column)
      }),
    ).toEqual([])

    expect(
      names.filter((name) => {
        return !tableColumns.includes(name)
      }),
    ).toEqual([])

    for (const columns of Object.values(lakeSchema.tables)) {
      expect(new Set(columns).size).toBe(columns.length)
    }
  })
})
