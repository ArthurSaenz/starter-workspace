import lakeSchema from '../schema/lake-schema.json' with { type: 'json' }

/** Bounds a client `service` to a short identifier before it reaches the lake's `service` column. */
export const SERVICE_SEGMENT = /^[A-Z0-9][\w.-]{0,63}$/i

export const matchesServiceSegment = (value: unknown): value is string => {
  return typeof value === 'string' && SERVICE_SEGMENT.test(value)
}

/**
 * Flatten for Athena's `map<string,string>` columns; an `undefined` leaf is OMITTED, never stringified.
 * Keys differing only in case (`userId`/`userid`) are ONE key at rest — toAtRestRecord lowercases MAP
 * keys — so the LAST one wins, the same precedence as the object spreads that build these maps
 * (server-stamped fields are spread last, so a client cannot shadow them with a re-cased key).
 */
export const toFlatStringMap = (value: Record<string, unknown>): Record<string, string> => {
  // Null-prototype: on a plain `{}`, `flat['__proto__'] = leaf` sets the prototype and the entry vanishes.
  const flat: Record<string, string> = Object.create(null) as Record<string, string>
  const keyByLowercase = new Map<string, string>()

  for (const [key, leaf] of Object.entries(value)) {
    if (leaf === undefined) {
      continue
    }

    const lowercase = key.toLowerCase()
    const shadowed = keyByLowercase.get(lowercase)

    if (shadowed !== undefined) {
      delete flat[shadowed]
    }

    keyByLowercase.set(lowercase, key)
    flat[key] = typeof leaf === 'string' ? leaf : JSON.stringify(leaf)
  }

  return flat
}

const MAP_TYPE = 'map<string,string>'

// Every leaf of a map<string,string> column must be a string to fit the Parquet conversion schema, so
// the set is derived from the lake schema: a new map column is flattened with no second edit here.
// Column names are lowercase there, so a map field must be a single lowercase word in the record too
// (lake-schema.test.ts holds that).
const columnTypes = new Map(
  lakeSchema.columns.map((column) => {
    return [column.name, column.type]
  }),
)

const MAP_FIELDS_BY_SIGNAL: Record<string, readonly string[]> = Object.fromEntries(
  Object.entries(lakeSchema.tables).map(([signal, columns]) => {
    return [
      signal,
      columns.filter((column) => {
        return columnTypes.get(column) === MAP_TYPE
      }),
    ]
  }),
)

const SIGNAL_FIELD = 'signal'
const VALUE_FIELD = 'value'
const ATTRIBUTES_FIELD = 'attributes'

// `events` and `links` are array<struct<...,attributes:map<string,string>>>, but the SDK coerces
// attribute values to string|number|boolean (OTel's own `exception.escaped` is a boolean), and
// MAP_FIELDS_BY_SIGNAL covers only the top-level `attributes`.
const NESTED_SPAN_MAP_FIELDS = ['events', 'links'] as const

const hasPlainObjectShape = (value: unknown): value is Record<string, unknown> => {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

// Parquet keeps map keys exactly as written, and the views look them up in lower case
// (`context['viewid']`). toFlatStringMap already collapsed keys that differ only in case, so this is a
// pure rename.
const toAtRestMap = (value: Record<string, unknown>): Record<string, string> => {
  // Null-prototype for the same `__proto__` reason as toFlatStringMap.
  const lowered: Record<string, string> = Object.create(null) as Record<string, string>

  for (const [key, leaf] of Object.entries(toFlatStringMap(value))) {
    lowered[key.toLowerCase()] = leaf
  }

  return lowered
}

const toAtRestSpanEntries = (entries: unknown): unknown => {
  if (!Array.isArray(entries)) {
    return entries
  }

  return entries.map((entry: unknown) => {
    if (!hasPlainObjectShape(entry) || !hasPlainObjectShape(entry[ATTRIBUTES_FIELD])) {
      return entry
    }

    return { ...entry, [ATTRIBUTES_FIELD]: toAtRestMap(entry[ATTRIBUTES_FIELD]) }
  })
}

/**
 * The shape the Parquet conversion needs, applied where a record leaves the process — Firehose runs no
 * transform Lambda, so nothing downstream can repair a record. Idempotent; returns a copy, because the
 * input may still be held by the caller's buffer. The `signal` field is kept: it routes the record (the
 * stream's partition-key query reads it) and the conversion drops fields its schema lacks.
 */
export const toAtRestRecord = <T extends object>(record: T): T => {
  const out = { ...record } as Record<string, unknown>
  const signal = out[SIGNAL_FIELD]

  if (typeof signal !== 'string' || !Object.hasOwn(MAP_FIELDS_BY_SIGNAL, signal)) {
    return record
  }

  // `value` is array<double> at rest; some producers emit a bare scalar.
  if (signal === 'metrics' && typeof out[VALUE_FIELD] === 'number') {
    out[VALUE_FIELD] = [out[VALUE_FIELD]]
  }

  for (const field of MAP_FIELDS_BY_SIGNAL[signal] ?? []) {
    const value = out[field]

    if (hasPlainObjectShape(value)) {
      out[field] = toAtRestMap(value)
    }
  }

  if (signal === 'traces') {
    for (const field of NESTED_SPAN_MAP_FIELDS) {
      out[field] = toAtRestSpanEntries(out[field])
    }
  }

  return out as T
}
