import { Buffer } from 'node:buffer'

import type { InteractionRecord, LogRecord, MetricRecord, TraceRecord } from './interfaces.js'

const TRUNCATED_TEXT = '[truncated]'

/** The extension's delivery stream rejects a record over 1,000 KiB (not 1 MiB: the two differ by 24 KiB). */
export const MAX_RECORD_BYTES = 1000 * 1024

export type CollectorRecord = LogRecord | MetricRecord | TraceRecord | InteractionRecord

/** Bytes a record occupies as one newline-framed line on the wire. */
export const recordByteLength = (record: CollectorRecord): number => {
  return Buffer.byteLength(`${JSON.stringify(record)}\n`)
}

/** A record deep-clone with the optional fields the truncation steps may shrink. */
export interface TruncatableRecord {
  _truncated?: boolean
  payload?: Record<string, unknown>
  context?: Record<string, unknown>
  metadata?: Record<string, unknown>
  /** `TraceRecord`/`InteractionRecord`'s third map. Its two siblings above always had truncation steps. */
  attributes?: Record<string, unknown>
  error?: { stack?: string; message?: string; cause?: string }
  message?: string
  value?: number | number[]
}

/**
 * Enforces the delivery stream's 1,000 KiB per-record limit by shrinking fields in priority order, least
 * diagnostic first. The ONE truncation ladder; the extension packs whatever the SDK hands it.
 */
export const boundRecordSize = <T extends CollectorRecord>(record: T): T | undefined => {
  if (recordByteLength(record) <= MAX_RECORD_BYTES) {
    return record
  }

  const draft = JSON.parse(JSON.stringify(record)) as TruncatableRecord

  draft._truncated = true

  const steps: Array<() => void> = [
    // First: `payload` is the largest field and no alert reads it.
    () => {
      if (draft.payload) {
        draft.payload = {}
      }
    },
    () => {
      if (draft.context) {
        draft.context = {}
      }
    },
    () => {
      if (draft.metadata) {
        draft.metadata = {}
      }
    },
    () => {
      if (draft.attributes) {
        draft.attributes = {}
      }
    },
    () => {
      // cut before `stack`: `cause` is usually smaller and less diagnostic, so dropping it first costs less
      if (draft.error?.cause) {
        delete draft.error.cause
      }
    },
    () => {
      if (draft.error?.stack) {
        delete draft.error.stack
      }
    },
    () => {
      if (draft.error?.message) {
        draft.error.message = TRUNCATED_TEXT
      }
    },
    () => {
      if (typeof draft.message === 'string') {
        draft.message = TRUNCATED_TEXT
      }
    },
    () => {
      if (Array.isArray(draft.value)) {
        draft.value = []
      }
    },
  ]

  for (const step of steps) {
    step()

    if (recordByteLength(draft as CollectorRecord) <= MAX_RECORD_BYTES) {
      return draft as unknown as T
    }
  }

  // Still oversized after every truncation step — drop it entirely.
  return undefined
}
