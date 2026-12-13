import { randomUUID } from 'node:crypto'
import process from 'node:process'

import { SCHEMA_VERSION } from './interfaces.js'
import type { LogRecord, MetricRecord, TraceRecord } from './interfaces.js'
import { MAX_RECORD_BYTES, boundRecordSize, recordByteLength } from './record-size.js'

/** A fully SDK-stamped `LogRecord` sitting in the buffer. */
export type StampedLog = LogRecord
/** A fully SDK-stamped `MetricRecord` sitting in the buffer. */
export type StampedMetric = MetricRecord
/** A fully SDK-stamped `TraceRecord` sitting in the buffer — spans ride the same buffer as logs/metrics. */
export type StampedTrace = TraceRecord
export type StampedRecord = StampedLog | StampedMetric | StampedTrace

/** Hard cap on buffered records per invocation — a runaway hot loop must not OOM the Lambda before the flush runs; overflow is dropped and counted by `takeLossCounts`. */
export const MAX_BUFFERED_RECORDS = 10_000

/** Byte ceiling on the same buffer — the record cap alone lets a few hundred near-1,000 KiB records hold ~GBs before the flush. Past it, non-ERROR records are dropped and counted like the record cap's overflow. */
export const MAX_BUFFERED_BYTES = 16 * 1024 * 1024

/** ERROR/FATAL records admitted past `MAX_BUFFERED_RECORDS` — a span-heavy cron reaches the cap long before the error that explains it, yet an error storm must still not grow the buffer unbounded. */
export const MAX_ERROR_RESERVE_RECORDS = 500

/**
 * High-water marks that start a mid-invocation handover, so a long invocation hands over in slices
 * instead of hitting the caps and losing its tail. Half the record cap, and a quarter of the byte
 * budget: the extension holds at most 10,000 records / 8 MiB per flush cycle, so a slice has to
 * leave it room for the slices (and the final ERROR) that follow.
 */
export const MID_RUN_HANDOVER_RECORDS = MAX_BUFFERED_RECORDS / 2
export const MID_RUN_HANDOVER_BYTES = MAX_BUFFERED_BYTES / 4

/** Env var carrying the head-sampling ratio, `0`..`1`. Absent ⇒ `DEFAULT_SAMPLE_RATE`. */
export const SAMPLE_RATE_ENV = 'OBS_SAMPLE_RATE'
/** 1 = keep everything, deliberately inert by default — a rate nobody chose is how telemetry silently goes missing. */
export const DEFAULT_SAMPLE_RATE = 1

/** OTEP-235 randomness R: the trailing 56 bits (14 hex chars) of the traceId. */
const RANDOMNESS_HEX_LENGTH = 14
const RANDOMNESS_PATTERN = /^[0-9a-f]{14}$/i
const THRESHOLD_SPACE = 1n << 56n
/** 15 decimal digits keep the BigInt threshold exact for every short-decimal `sampleRate`, so a future OTLP exporter can write a bit-identical `ot=th` for the stamped rate. */
const RATE_PRECISION = 10n ** 15n

/** Falls back to `DEFAULT_SAMPLE_RATE` on anything unparseable or out of `[0, 1]` — a typo'd env var must not silently start dropping telemetry. */
export const resolveSampleRate = (): number => {
  const raw = process.env[SAMPLE_RATE_ENV]

  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_SAMPLE_RATE
  }

  const parsed = Number.parseFloat(raw)

  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    return DEFAULT_SAMPLE_RATE
  }

  return parsed
}

/**
 * Can the sampler actually bucket this record? A record with no usable traceId is kept whatever the
 * rate — fail-open, because telemetry you cannot bucket is not telemetry you should drop. Exported as
 * its own predicate so the KEEP decision and the rate STAMP read the same condition: stamping an
 * unbucketable record with `rate` would claim it survived a 1-in-N draw it never entered, and
 * `SUM(1/sampleRate)` would then count one record as N.
 */
export const canBucket = (traceId: string | undefined): traceId is string => {
  return traceId !== undefined && RANDOMNESS_PATTERN.test(traceId.slice(-RANDOMNESS_HEX_LENGTH))
}

/**
 * OTEP-235 consistent-probability sampling: keep iff R >= T, R = the traceId's low 56 bits,
 * T = (1 - rate) * 2^56 — the predicate the stamped rate's `tracestate: ot=th:<T>` asserts, so a
 * downstream OTEP-235 sampler agrees with this verdict. Deterministic on `traceId`, so a distributed
 * trace is kept or dropped as a whole. Fail-open on an unusable id.
 */
export const hasSampledIn = (traceId: string | undefined, rate: number): boolean => {
  if (rate >= 1) {
    return true
  }

  if (rate <= 0) {
    return false
  }

  if (!canBucket(traceId)) {
    return true
  }

  const randomness = BigInt(`0x${traceId.slice(-RANDOMNESS_HEX_LENGTH)}`)
  const keep = BigInt(Math.round(rate * Number(RATE_PRECISION)))
  const threshold = ((RATE_PRECISION - keep) * THRESHOLD_SPACE) / RATE_PRECISION

  return randomness >= threshold
}

/** Metrics are aggregates and never sampled — dropping a share would corrupt every counter unless scaled, and a scaled counter corrupts the alarm thresholds built on it. */
const matchesMetric = (record: StampedRecord): boolean => {
  return 'unit' in record
}

/** Only `LogRecord` carries `level`; ERROR/FATAL is what makes an invocation worth keeping whole. */
const matchesErrorLog = (record: BufferInput | StampedRecord): boolean => {
  return 'level' in record && (record.level === 'ERROR' || record.level === 'FATAL')
}

/** An unserializable record costs 0 here; the handover's per-record encode counts it as lost. */
const byteLengthOrZero = (record: StampedRecord): number => {
  try {
    return recordByteLength(record)
  } catch {
    return 0
  }
}

/** What `drain` was asked to do. */
export interface DrainOptions {
  /** Bypass sampling and return everything — used by the pre-deadline rescue flush, since a hard Lambda timeout throws nothing and the sticky-error path never sees it. */
  force?: boolean
  /** A mid-invocation slice: keeps the sticky-error verdict, since the invocation it describes is still running. */
  midRun?: boolean
}

/**
 * What a wrapper hands to the buffer: everything except the SDK-stamped envelope fields.
 *
 * `signal` is NOT in that omission list on purpose. The buffer stamps what it can compute (`_v`,
 * `eventId`, `ingestTs`); only the producer knows which signal it is emitting, and re-deriving it here
 * from the record's shape is exactly the duck-typing this field exists to delete. Leaving it required
 * makes the compiler name every emit site that forgets it.
 */
export type BufferInput =
  | Omit<LogRecord, '_v' | 'eventId' | 'ingestTs'>
  | Omit<MetricRecord, '_v' | 'eventId' | 'ingestTs'>
  | Omit<TraceRecord, '_v' | 'eventId' | 'ingestTs'>

/** SDK-owned, per-invocation record store — this, not any Powertools instance, is what `Observability.flush` hands to the extension. Stamps `_v`/`eventId`(UUIDv4)/`ingestTs` per record at `push`, not once at drain. `eventId` does NOT dedup against the X-Ray poller's 48-hex ids — running both together double-counts. */
export class ObservabilityBuffer {
  #records: StampedRecord[] = []
  #bufferedBytes = 0
  #droppedCount = 0
  /** Did this invocation log an ERROR/FATAL? Reset by `drain`; the buffer lives per warm container, not per invocation. */
  #sawError = false
  /** Records the sampler discarded, cumulative like `#droppedCount`, so the flush can report true volume. */
  #sampledOutCount = 0
  readonly #enabled: (() => boolean) | undefined
  readonly #onHighWater: (() => void) | undefined

  /** `enabled` absent ⇒ always enabled, so a standalone buffer behaves as before. `onHighWater` fires synchronously on every admit past a high-water mark; the owner dedupes and defers. */
  constructor(options?: { enabled?: () => boolean; onHighWater?: () => void }) {
    this.#enabled = options?.enabled
    this.#onHighWater = options?.onHighWater
  }

  get isPastHighWater(): boolean {
    return this.#records.length >= MID_RUN_HANDOVER_RECORDS || this.#bufferedBytes >= MID_RUN_HANDOVER_BYTES
  }

  /** False where nothing can receive a handover (no extension) — producers skip building records at all. */
  get enabled(): boolean {
    return this.#enabled?.() ?? true
  }

  /**
   * Stamps the envelope and stores the record; returns the stored reference so callers (e.g. `Metrics`)
   * can append to it before flush, or `undefined` when it was refused (already counted as dropped). A
   * refused record must not be returned, or a caller could keep appending to data that is never drained.
   *
   * `reserved` skips the record cap and byte budget. Only the SDK's own loss counters use it (≤3 per
   * handover, ≤2 per collector invocation): they report a full buffer, so the caps would drop them in
   * exactly the case they exist for. They go to the FRONT of the batch: the extension's 10,000-record
   * cycle refuses the tail of a full batch, and a counter at the end was the record it refused.
   */
  push(record: BufferInput, options?: { reserved?: boolean }): StampedRecord | undefined {
    if (!this.enabled) {
      return undefined
    }

    const isReserved = options?.reserved === true

    const stamped = {
      ...record,
      _v: SCHEMA_VERSION,
      eventId: randomUUID(),
      ingestTs: new Date().toISOString(),
    } as StampedRecord

    // Past the cap, drop (count) rather than grow unbounded.
    const cap = matchesErrorLog(record) ? MAX_BUFFERED_RECORDS + MAX_ERROR_RESERVE_RECORDS : MAX_BUFFERED_RECORDS

    if (!isReserved && this.#records.length >= cap) {
      this.#droppedCount += 1

      return undefined
    }

    const bytes = byteLengthOrZero(stamped)

    // ERROR/FATAL is admitted past the byte budget: it is the line that explains the invocation.
    if (!isReserved && !matchesErrorLog(record) && this.#bufferedBytes + bytes > MAX_BUFFERED_BYTES) {
      this.#droppedCount += 1

      return undefined
    }

    // Bounded here, not only in the collector: the extension's delivery stream rejects a backend record over the limit just the same.
    const stored = bytes > MAX_RECORD_BYTES ? boundRecordSize(stamped) : stamped

    if (!stored) {
      this.#droppedCount += 1

      return undefined
    }

    this.#bufferedBytes += Math.min(bytes, MAX_RECORD_BYTES)

    // Sticky per invocation: one with ERROR/FATAL is kept WHOLE (including the DEBUG lines that explain it), since push-time sampling would keep the error but lose its context.
    if (matchesErrorLog(record)) {
      this.#sawError = true
    }

    if (isReserved) {
      this.#records.unshift(stored)
    } else {
      this.#records.push(stored)
    }

    this.#notifyIfPastHighWater()

    return stored
  }

  /** Admits bytes a stored record grew by after `push` (a metric value appended to its array) against the same budget; false ⇒ refused and counted as dropped. */
  admitGrowth(bytes: number): boolean {
    if (this.#bufferedBytes + bytes > MAX_BUFFERED_BYTES) {
      this.#droppedCount += 1

      return false
    }

    this.#bufferedBytes += bytes
    this.#notifyIfPastHighWater()

    return true
  }

  #notifyIfPastHighWater(): void {
    if (!this.#onHighWater || !this.isPastHighWater) {
      return
    }

    try {
      this.#onHighWater()
    } catch {
      // a failing trigger costs the slice, never the caller's log call
    }
  }

  /** Returns the buffered batch (already stamped) and clears it. Return type includes `StampedTrace` — spans ride this same buffer as logs/metrics. */
  drain(options?: DrainOptions): StampedRecord[] {
    const drained = this.#records

    this.#records = []
    this.#bufferedBytes = 0

    // Load-bearing reset: left sticky, this would silently disable sampling for every later invocation on this warm container.
    const sawError = this.#sawError

    if (options?.midRun !== true) {
      this.#sawError = false
    }

    const rate = resolveSampleRate()

    // Fast path: at rate 1 the drained array returns untouched, so an unconfigured deployment is byte-identical to before.
    if (options?.force === true || sawError || rate >= 1) {
      return drained
    }

    const kept: StampedRecord[] = []

    for (const record of drained) {
      // Metrics always survive; logs and spans share one verdict per traceId so a kept trace keeps its logs.
      if (matchesMetric(record)) {
        kept.push(record)

        continue
      }

      if (hasSampledIn(record.traceId, rate)) {
        // Without the stamp the count is unrecoverable: nothing at rest says the survivor stood for
        // `1/rate` others, so every rate and ratio built on logs or spans reads low with no way to
        // correct it. But stamp ONLY what the sampler could bucket — an unbucketable record was kept at
        // probability 1, and claiming `rate` for it over-counts it by a factor of `1/rate`.
        kept.push(canBucket(record.traceId) ? { ...record, sampleRate: rate } : record)

        continue
      }

      this.#sampledOutCount += 1
    }

    return kept
  }

  /** Hand back the accumulated loss counts and zero them, so each flush reports only its own delta. */
  takeLossCounts(): { dropped: number; sampledOut: number } {
    const counts = { dropped: this.#droppedCount, sampledOut: this.#sampledOutCount }

    this.#droppedCount = 0
    this.#sampledOutCount = 0

    return counts
  }

  incrementDropped(count = 1): void {
    this.#droppedCount += count
  }
}

/** Where finished spans go. Lived in the deleted `span-emitter.ts`; kept here rather than `interfaces.ts` because it is a runtime sink contract, not a record shape (record shapes live in `shared/records.ts`). */
export interface SpanSink {
  buffer: ObservabilityBuffer
  service: string
}
