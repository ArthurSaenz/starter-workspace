import type { FirehoseClientConfig, PutRecordBatchCommand, PutRecordBatchCommandOutput } from '@aws-sdk/client-firehose'
import { Buffer } from 'node:buffer'
import { Agent } from 'node:https'

import { toAtRestRecord } from '../node/at-rest.js'
import { MAX_RECORD_BYTES, boundRecordSize } from '../node/record-size.js'
import type { CollectorRecord } from '../node/record-size.js'
import type { DeliverRecords, DeliveryResult } from './collect.js'

// The constants below port `vendor/packages/observability-extension/sink.go` and `buffer.go`, the
// extension that writes the same obs-lake stream. Change them there first.

/** PutRecordBatch ceilings, counted in API records (packs): `sink.go` `maxBatchRecords`, `maxBatchBytes`. */
export const MAX_BATCH_RECORDS = 500
export const MAX_BATCH_BYTES = 3 * 1024 * 1024 - 64 * 1024

/** Firehose deaggregation cap inside one API record: `buffer.go` `maxSubRecordsPerPack`. */
export const MAX_SUB_RECORDS_PER_PACK = 500

/** `sink.go` `maxDeliveryAttempts`, `baseBackoff`. */
export const MAX_DELIVERY_ATTEMPTS = 4
export const BASE_BACKOFF_MS = 20

/** `sink.go` `breakerThreshold`, `breakerCooldown`, `breakerCooldownGrowth`, `breakerMaxCooldown`. */
export const BREAKER_THRESHOLD = 3
export const BREAKER_COOLDOWN_MS = 60_000
const BREAKER_COOLDOWN_GROWTH = 2

export const BREAKER_MAX_COOLDOWN_MS = 10 * 60_000

/** `sink.go` `minHealthyPlacedRatio`, `slowDeliveryDivisor`. */
const MIN_HEALTHY_PLACED_RATIO = 0.5
const SLOW_DELIVERY_DIVISOR = 2

const DEFAULT_DEADLINE_MS = 3000

const RETRY_ALL = 'retry-all'
const STOP = 'stop'

// A Web Function serves up to 64 requests at once per environment (`maxConcurrencyPerEnvironment`
// default); fewer sockets would queue deliveries behind each other.
export const MAX_SOCKETS = 64

/**
 * `sink.go` `nonRetryable`: the stream, its permissions or its KMS key are wrong, so a retry only
 * spends the deadline. Applies to a whole-call error and to a per-record `ErrorCode` alike.
 */
export const NON_RETRYABLE_CODES: ReadonlySet<string> = new Set([
  'AccessDeniedException',
  'AccessDenied',
  'ResourceNotFoundException',
  'InvalidArgumentException',
  'ValidationException',
  'InvalidKMSResourceException',
  'UnrecognizedClientException',
  'KMS.AccessDeniedException',
  'KMS.DisabledException',
  'KMS.InvalidStateException',
  'KMS.NotFoundException',
  'KMS.OptInRequired',
])

/** One Firehose API record: newline-framed sub-records, concatenated. */
export interface Pack {
  data: Buffer
  count: number
}

/** The one call the delivery makes; a test passes a fake. */
export interface FirehoseLike {
  send: (command: PutRecordBatchCommand, options: { abortSignal: AbortSignal }) => Promise<PutRecordBatchCommandOutput>
}

export interface FirehoseDeliveryOptions {
  streamName: string
  /** Explicit: an SDK region resolved from the environment fails late, behind a 202. */
  region: string
  /** Budget of all attempts of one delivery; also the yardstick of a slow delivery. */
  deadlineMs?: number
  client?: FirehoseLike
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** `[0, 1)`, for the backoff jitter. */
  random?: () => number
}

/** SDK options for the production client: our own retry ladder, so the SDK makes one attempt. */
export const firehoseClientConfig = (region: string): FirehoseClientConfig => {
  return {
    region,
    maxAttempts: 1,
    requestHandler: { httpsAgent: new Agent({ keepAlive: true, maxSockets: MAX_SOCKETS }) },
  }
}

/** `undefined` when the record cannot be placed: too large even after `boundRecordSize`, or unserializable. */
const frameRecord = (record: CollectorRecord): Buffer | undefined => {
  try {
    // `boundRecordSize` serializes too, so it sits inside the same guard.
    const bounded = boundRecordSize(record)

    if (!bounded) {
      return undefined
    }

    // One object per line, never an array: Firehose's JSON deaggregation rejects `[{…},{…}]`.
    const framed = Buffer.from(`${JSON.stringify(toAtRestRecord(bounded))}\n`)

    return framed.length > MAX_RECORD_BYTES ? undefined : framed
  } catch {
    return undefined
  }
}

/** `buffer.go` `packRecords`: as few API records as both ceilings allow; Firehose bills per API record. */
export const packRecords = (framed: readonly Buffer[]): Pack[] => {
  const packs: Pack[] = []
  let current: Buffer[] = []
  let size = 0

  const close = (): void => {
    packs.push({ data: Buffer.concat(current, size), count: current.length })
  }

  for (const record of framed) {
    const exceeds = current.length >= MAX_SUB_RECORDS_PER_PACK || size + record.length > MAX_RECORD_BYTES

    if (current.length > 0 && exceeds) {
      close()
      current = []
      size = 0
    }

    current.push(record)
    size += record.length
  }

  if (current.length > 0) {
    close()
  }

  return packs
}

/** `sink.go` `chunkPacks`: PutRecordBatch calls planned against both call ceilings. */
export const chunkPacks = (packs: readonly Pack[]): Pack[][] => {
  const chunks: Pack[][] = []
  let current: Pack[] = []
  let size = 0

  for (const pack of packs) {
    if (current.length >= MAX_BATCH_RECORDS || size + pack.data.length > MAX_BATCH_BYTES) {
      if (current.length > 0) {
        chunks.push(current)
      }

      current = []
      size = 0
    }

    current.push(pack)
    size += pack.data.length
  }

  if (current.length > 0) {
    chunks.push(current)
  }

  return chunks
}

const countRecords = (packs: readonly Pack[]): number => {
  return packs.reduce((sum, pack) => {
    return sum + pack.count
  }, 0)
}

/**
 * Per-pack verdicts of one PutRecordBatch: the packs to resend and the sub-records no retry can place.
 * One verdict covers a whole pack: Firehose accepts or rejects an API record, never part of one. A
 * short `RequestResponses` has no verdict for its tail, which is resent.
 */
const sortVerdicts = (pending: readonly Pack[], output: PutRecordBatchCommandOutput) => {
  const retry: Pack[] = []
  let permanent = 0

  for (const [index, pack] of pending.entries()) {
    const code = output.RequestResponses?.[index]?.ErrorCode

    if (index >= (output.RequestResponses?.length ?? 0)) {
      retry.push(pack)
    } else if (code && NON_RETRYABLE_CODES.has(code)) {
      permanent += pack.count
    } else if (code) {
      retry.push(pack)
    }
  }

  return { retry, permanent }
}

// The SDK puts the service error code in `name`.
const errorCodeOf = (error: unknown): string => {
  const name = (error as { name?: unknown } | undefined)?.name

  return typeof name === 'string' ? name : ''
}

const defaultSleep = async (ms: number): Promise<void> => {
  await new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * Delivers collector records to the obs-lake stream in the extension's wire format. One instance per
 * process: its circuit breaker and client are shared by every concurrent request. Never throws.
 */
export const createFirehoseDelivery = (options: FirehoseDeliveryOptions): DeliverRecords => {
  const { streamName, region } = options
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? defaultSleep
  const random = options.random ?? Math.random

  let client: Promise<FirehoseLike> | undefined = options.client ? Promise.resolve(options.client) : undefined
  let sdk: Promise<typeof import('@aws-sdk/client-firehose')> | undefined

  // `sink.go` breaker state. `openUntil` stays set past its expiry until a healthy delivery: a
  // delivery made after it is the half-open probe; `cooldown` is the length of the last opening.
  let failStreak = 0
  let openUntil: number | undefined
  let openedAt: number | undefined
  let cooldown = 0

  // Dynamic: only the process that delivers loads the SDK.
  const loadSdk = async () => {
    sdk ??= import('@aws-sdk/client-firehose')

    return sdk
  }

  const getClient = async (): Promise<FirehoseLike> => {
    client ??= loadSdk().then(({ FirehoseClient }) => {
      return new FirehoseClient(firehoseClientConfig(region))
    })

    return client
  }

  const hasOpenBreaker = (at: number): boolean => {
    return openUntil !== undefined && at < openUntil
  }

  const openBreaker = (at: number): void => {
    openUntil = at + cooldown
    openedAt = at
  }

  // `sink.go` `recordOutcome`.
  const recordOutcome = (healthy: boolean, startedAt: number, finishedAt: number): void => {
    if (healthy) {
      // Started before the breaker opened: it says nothing about Firehose since then.
      if (openedAt !== undefined && startedAt < openedAt) {
        return
      }

      failStreak = 0
      openUntil = undefined
      openedAt = undefined
      cooldown = 0

      return
    }

    if (openUntil !== undefined) {
      // Inside the cooldown: a delivery that started before the opening, not a probe.
      if (finishedAt < openUntil) {
        return
      }

      cooldown = Math.min(Math.max(cooldown, BREAKER_COOLDOWN_MS) * BREAKER_COOLDOWN_GROWTH, BREAKER_MAX_COOLDOWN_MS)
      openBreaker(finishedAt)

      return
    }

    failStreak += 1

    if (failStreak >= BREAKER_THRESHOLD) {
      failStreak = 0
      cooldown = BREAKER_COOLDOWN_MS
      openBreaker(finishedAt)
    }
  }

  // `sink.go` `jittered`: over [d/2, d], so processes that failed together do not retry in lockstep.
  const jittered = (ms: number): number => {
    const half = ms / 2

    return half + random() * half
  }

  // `sink.go` `sendChunk`: waits out the backoff before a retry; `false` when it would pass the deadline.
  const waitBeforeRetry = async (attempt: number, deadlineAt: number, signal: AbortSignal): Promise<boolean> => {
    const backoff = jittered(BASE_BACKOFF_MS * 2 ** (attempt - 1))

    if (signal.aborted || now() + backoff >= deadlineAt) {
      return false
    }

    await sleep(backoff)

    return true
  }

  // One PutRecordBatch. A whole-call error is `RETRY_ALL`, or `STOP` when no retry can fix it.
  const putBatch = async (firehose: FirehoseLike, pending: readonly Pack[], signal: AbortSignal) => {
    const { PutRecordBatchCommand: Command } = await loadSdk()

    const command = new Command({
      DeliveryStreamName: streamName,
      Records: pending.map((pack) => {
        return { Data: pack.data }
      }),
    })

    try {
      return await firehose.send(command, { abortSignal: signal })
    } catch (error) {
      return NON_RETRYABLE_CODES.has(errorCodeOf(error)) ? STOP : RETRY_ALL
    }
  }

  // `sink.go` `sendChunk`: the retry ladder over one PutRecordBatch worth of packs. Returns the
  // number of sub-records it could not place.
  const sendChunk = async (firehose: FirehoseLike, chunk: Pack[], deadlineAt: number, signal: AbortSignal) => {
    let pending = chunk
    let permanent = 0

    for (let attempt = 0; attempt < MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      if (attempt > 0 && !(await waitBeforeRetry(attempt, deadlineAt, signal))) {
        break
      }

      const output = await putBatch(firehose, pending, signal)

      if (output === STOP) {
        break
      }

      if (output === RETRY_ALL) {
        continue
      }

      if (!output.FailedPutCount) {
        return permanent
      }

      // Retry only rejected packs: `eventId` is per record, so a resent accepted one is a duplicate
      // row until the Athena dedup views.
      const { retry, permanent: placedNever } = sortVerdicts(pending, output)

      permanent += placedNever

      if (retry.length === 0 && placedNever > 0) {
        return permanent
      }

      // A failure count without a single per-record code contradicts itself: retry the whole set.
      if (retry.length > 0) {
        pending = retry
      }
    }

    return permanent + countRecords(pending)
  }

  const deliver = async (records: readonly CollectorRecord[]): Promise<DeliveryResult> => {
    const framed: Buffer[] = []

    for (const record of records) {
      const line = frameRecord(record)

      if (line) {
        framed.push(line)
      }
    }

    const unframed = records.length - framed.length

    if (framed.length === 0) {
      return { delivered: 0, failed: unframed }
    }

    const startedAt = now()

    // Open: count the records failed without touching the network, so an outage does not multiply
    // the load on a stream every producer shares.
    if (hasOpenBreaker(startedAt)) {
      return { delivered: 0, failed: records.length }
    }

    const chunks = chunkPacks(packRecords(framed))
    const controller = new AbortController()

    const timer = setTimeout(() => {
      controller.abort()
    }, deadlineMs)

    let unplaced = 0

    try {
      const firehose = await getClient()

      // One after another, as the extension does: the slow-delivery yardstick is per chunk.
      for (const chunk of chunks) {
        unplaced += await sendChunk(firehose, chunk, startedAt + deadlineMs, controller.signal)
      }
    } finally {
      clearTimeout(timer)
    }

    const finishedAt = now()
    const placedRatio = (framed.length - unplaced) / framed.length
    const slow = (finishedAt - startedAt) / chunks.length > deadlineMs / SLOW_DELIVERY_DIVISOR

    recordOutcome(placedRatio >= MIN_HEALTHY_PLACED_RATIO && !slow, startedAt, finishedAt)

    return { delivered: framed.length - unplaced, failed: unframed + unplaced }
  }

  return async (records) => {
    try {
      return await deliver(records)
    } catch {
      // The SDK could not load or the client could not be built: nothing reached the stream.
      return { delivered: 0, failed: records.length }
    }
  }
}
