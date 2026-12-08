import { Buffer } from 'node:buffer'
import { request } from 'node:http'
import type { ClientRequest } from 'node:http'
import process from 'node:process'

import { toAtRestRecord } from './at-rest.js'
import { isOtelLayerExpected } from './otel-env.js'
import type { CollectorRecord } from './record-size.js'

/** Loopback address of the first-party observability extension — must never be reachable from outside the sandbox. */
const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PORT = 9009

/** Wall-clock ceiling on one whole handover (every body, connect to ack), not a delivery budget — a small handover acks in a few ms; the ceiling only stops a wedged extension from holding the response. An idle-socket timeout would not do: a receiver trickling bytes resets it forever. */
const HANDOVER_DEADLINE_MS = 300

/**
 * Added per MiB handed over: the extension acks only after parsing the whole body, and that scales with
 * size and with the sandbox's CPU share. Measured on arthur, 2026-11-23: up to ~200 ms/MiB at 350 MB
 * (2.6 MB took 342 ms), ~25 ms/MiB at 2048 MB. A flat 300 ms timed out healthy 5,000-record slices,
 * counted them lost although the extension had them, and two in a row opened the breaker for 60 s.
 */
const HANDOVER_DEADLINE_MS_PER_MIB = 300

const BYTES_PER_MIB = 1024 * 1024

/**
 * Floor for a mid-invocation slice. It is not on the response path (the handler keeps running), and a
 * timed-out slice counts toward the breaker — on prod 2026-11-24/25 every syncHotelsCatalogProcess
 * 5,000-record slice overran the response-path floor while the extension had in fact taken it.
 */
const MID_RUN_HANDOVER_DEADLINE_MS = 2000

export const handoverDeadlineMs = (bodyBytes: number, midRun = false): number => {
  const floorMs = midRun ? MID_RUN_HANDOVER_DEADLINE_MS : HANDOVER_DEADLINE_MS

  return floorMs + Math.ceil((bodyBytes / BYTES_PER_MIB) * HANDOVER_DEADLINE_MS_PER_MIB)
}

/** Largest body per POST: half the extension's 8 MiB ingress ceiling, so one noisy invocation loses at most the chunk that overflowed, not every record it produced. */
const MAX_HANDOVER_BODY_BYTES = 4 * 1024 * 1024

/**
 * A deadline timer that fires this much later than scheduled means the event loop was held by the handler, not
 * the receiver: Node runs expired timers before it polls sockets, so an ack already sitting in the socket (or a
 * body not yet flushed into it) loses to the timer. Such a deadline is re-armed for a fresh budget instead of
 * booking a timeout — a long synchronous stretch in a cron otherwise reads as a dead extension.
 */
const EVENT_LOOP_LAG_TOLERANCE_MS = 50
/** Bounds the re-arms, so a handler that keeps the loop busy cannot hold a handover open indefinitely. */
const MAX_LAG_REARMS = 3

/** After this many consecutive timed-out handovers the extension is treated as wedged... */
const TIMEOUT_BREAKER_THRESHOLD = 2
/** ...and skipped for this long — each timeout costs the request HANDOVER_DEADLINE_MS of latency. */
const TIMEOUT_BREAKER_COOLDOWN_MS = 60_000

/** Shape the extension acknowledges with, so the caller can reconcile emitted against accepted. */
export interface HandoverResult {
  /** Records the extension took ownership of. */
  accepted: number
  /** Records it refused (oversize, malformed, or its buffer was full). */
  rejected: number
  /** True when the extension could not be reached at all — every record is lost. */
  unreachable: boolean
  /** Set when that was a deadline (receiver up but silent, or wedged) rather than a refused connection. */
  timedOut?: true
  /**
   * Records whose body was fully handed to the loopback socket but not acked before the deadline. Not
   * counted as rejected: the extension reads a body it was handed unless its process dies, and on prod
   * every such "timeout" was found in the lake (2026-11-25).
   */
  unacked?: number
}

export interface HandoverOptions {
  /**
   * Forces the buffer's drain past sampling. Set by the pre-deadline timer: a hard Lambda timeout
   * skips both the handler return and the wrapper's `finally`, and throws nothing the sticky-error
   * path could see. Not sent on the wire — the extension flushes on its own at the deadline.
   */
  rescue?: boolean
  /** A mid-invocation slice: off the response path, so it gets the longer deadline floor. */
  midRun?: boolean
}

/** Latched so the warning fires once per container, not once per invocation — the condition is constant for the container's life. */
let unreachableReported = false

/** Same latch discipline for a refused batch — a persistent 413 would otherwise warn on every handover. */
let refusedReported = false

let timedOutReported = false

let unackedReported = false

let consecutiveTimeouts = 0
let skipHandoversUntil = 0

/** Returns true when this timeout opened the breaker. */
const recordTimeoutOutcome = (timedOut: boolean): boolean => {
  if (!timedOut) {
    consecutiveTimeouts = 0

    return false
  }

  consecutiveTimeouts += 1

  if (consecutiveTimeouts < TIMEOUT_BREAKER_THRESHOLD) {
    return false
  }

  consecutiveTimeouts = 0
  skipHandoversUntil = Date.now() + TIMEOUT_BREAKER_COOLDOWN_MS

  return true
}

/**
 * A non-2xx means the extension is UP but refused the batch (oversize, malformed, buffer full) — the
 * records are gone just as surely as on an unreachable receiver, yet until this it was silent. Reported
 * like `reportUnreachable`, with the status code so a 413 is not chased as a connectivity fault. Not
 * gated on `isOtelLayerExpected()`: an HTTP answer on the loopback IS the proof a receiver is there.
 */
const reportRefused = (statusCode: number | undefined, records: number): void => {
  if (refusedReported) {
    return
  }

  refusedReported = true

  console.warn(
    `[observability] the extension refused a handover with HTTP ${statusCode ?? 'unknown'}; ` +
      `${records} records in the first affected invocation were dropped.`,
  )
}

/**
 * Gated on the layer being expected (derived from the exec wrapper, which is set exactly where the
 * extension is attached): without the gate "extension down" is indistinguishable from "no extension",
 * the default everywhere but the pilot, and this would warn fleet-wide.
 * Reports via `console.warn`, not a buffered record — the extension is the only channel a record
 * could leave through, so reporting its own failure that way would just die with the sandbox.
 */
const reportUnreachable = (records: number): void => {
  if (unreachableReported || !isOtelLayerExpected()) {
    return
  }

  unreachableReported = true

  console.warn(
    '[observability] the extension layer is declared expected but its loopback receiver is unreachable; ' +
      `telemetry is being dropped (${records} records in the first affected invocation). ` +
      'Check that the layer ARN is attached to this function and that the extension started.',
  )
}

/**
 * A timeout is not "unreachable": the connection was accepted and the event loop was free for the whole budget,
 * so the extension is up but not answering. Kept apart so the warning never sends triage after the layer ARN.
 */
const reportTimedOut = (records: number, elapsedMs: number, loopLagMs: number, unacked: boolean): void => {
  // latched per fate, so an early unacked warning cannot silence a later real loss
  if ((unacked ? unackedReported : timedOutReported) || !isOtelLayerExpected()) {
    return
  }

  if (unacked) {
    unackedReported = true
  } else {
    timedOutReported = true
  }

  const fate = unacked ? 'were handed to the socket and are counted as unacked, not lost' : 'are counted as lost'

  console.warn(
    `[observability] a handover to the extension timed out after ${elapsedMs}ms ` +
      `(${loopLagMs}ms of it the event loop was held by the handler); ` +
      `${records} records in the first affected invocation ${fate}.`,
  )
}

const endpoint = (): { host: string; port: number } => {
  // Destructured, not indexed — the repo's `dot-notation` rule and TS's
  // `noPropertyAccessFromIndexSignature` disagree on `process.env`; this form satisfies both.
  const { OBS_EXTENSION_LISTEN: configured } = process.env

  if (!configured) {
    return { host: DEFAULT_HOST, port: DEFAULT_PORT }
  }

  const separator = configured.lastIndexOf(':')

  if (separator === -1) {
    return { host: DEFAULT_HOST, port: DEFAULT_PORT }
  }

  const port = Number.parseInt(configured.slice(separator + 1), 10)

  return {
    host: configured.slice(0, separator) || DEFAULT_HOST,
    port: Number.isFinite(port) ? port : DEFAULT_PORT,
  }
}

/** Serialized records grouped into JSON-array bodies of at most `MAX_HANDOVER_BODY_BYTES` (one oversized record travels alone). */
const toBodies = (encoded: readonly string[]): { payload: Buffer; count: number }[] => {
  const bodies: { payload: Buffer; count: number }[] = []
  let current: string[] = []
  let size = 2

  const close = (): void => {
    bodies.push({ payload: Buffer.from(`[${current.join(',')}]`, 'utf8'), count: current.length })
    current = []
    size = 2
  }

  for (const item of encoded) {
    const itemBytes = Buffer.byteLength(item, 'utf8') + 1

    if (current.length > 0 && size + itemBytes > MAX_HANDOVER_BODY_BYTES) {
      close()
    }

    current.push(item)
    size += itemBytes
  }

  if (current.length > 0) {
    close()
  }

  return bodies
}

/** Hands records to the extension and resolves once they are BUFFERED, never once delivered — the handler's process freezes the moment it returns, so records must be out before then, but waiting for Firehose would put telemetry back on the customer's response path. Never throws or rejects: telemetry loss is always preferable to failing the request that produced it. */
export const handOverRecords = async (
  records: readonly CollectorRecord[],
  options?: HandoverOptions,
): Promise<HandoverResult> => {
  if (records.length === 0) {
    return { accepted: 0, rejected: 0, unreachable: false }
  }

  // No extension on this stage: skip the serialization and the refused loopback connect on every invocation.
  if (!isOtelLayerExpected()) {
    return { accepted: 0, rejected: records.length, unreachable: true }
  }

  if (Date.now() < skipHandoversUntil) {
    return { accepted: 0, rejected: records.length, unreachable: true }
  }

  const { encoded, unserializable } = encodeRecords(records)
  const result: HandoverResult = { accepted: 0, rejected: unserializable, unreachable: false }

  if (encoded.length === 0) {
    return result
  }

  const bodies = toBodies(encoded)

  const totalBytes = bodies.reduce((sum, body) => {
    return sum + body.payload.byteLength
  }, 0)

  const midRun = options?.midRun === true

  return sendBodies(bodies, result, Date.now() + handoverDeadlineMs(totalBytes, midRun), midRun)
}

/** Per record, so one unserializable leaf costs that record, not the whole invocation. Every record is normalized to its at-rest shape here — the one exit for the SDK buffer and the collector alike. */
const encodeRecords = (records: readonly CollectorRecord[]): { encoded: string[]; unserializable: number } => {
  const encoded: string[] = []
  let unserializable = 0

  for (const record of records) {
    try {
      encoded.push(JSON.stringify(toAtRestRecord(record)))
    } catch {
      unserializable += 1
    }
  }

  return { encoded, unserializable }
}

const sendBodies = async (
  bodies: readonly { payload: Buffer; count: number }[],
  result: HandoverResult,
  deadline: number,
  midRun: boolean,
): Promise<HandoverResult> => {
  let remainingDeadline = deadline

  for (const [index, body] of bodies.entries()) {
    const outcome = await postBody(body.payload, body.count, remainingDeadline - Date.now(), midRun)

    // time the handler held the loop was never the receiver's to spend
    remainingDeadline += outcome.loopLagMs

    result.accepted += outcome.accepted
    result.rejected += outcome.rejected

    if (outcome.timedOut) {
      result.timedOut = true
    }

    const unsent = bodies.slice(index + 1).reduce((sum, rest) => {
      return sum + rest.count
    }, 0)

    if (outcome.unacked) {
      result.unacked = (result.unacked ?? 0) + outcome.unacked

      // the deadline is spent: the bodies after this one are never sent, which IS loss
      if (unsent > 0) {
        result.rejected += unsent
        result.timedOut = true
      }

      break
    }

    if (outcome.unreachable) {
      result.rejected += unsent
      result.unreachable = true

      break
    }
  }

  return result
}

interface BodyOutcome extends HandoverResult {
  /** Event-loop lag absorbed by re-arming this body's deadline; the caller extends the overall deadline by it. */
  loopLagMs: number
}

const postBody = async (payload: Buffer, count: number, budgetMs: number, midRun: boolean): Promise<BodyOutcome> => {
  const rearmMs = midRun ? MID_RUN_HANDOVER_DEADLINE_MS : HANDOVER_DEADLINE_MS
  const { host, port } = endpoint()
  const startedAt = Date.now()

  return new Promise<BodyOutcome>((resolve) => {
    // Resolution is guarded so a socket that both errors and times out cannot settle twice.
    let settled = false
    let timedOut = false
    // 'finish' = the whole body is in the OS socket buffer; on loopback the extension reads it unless it dies
    let bodySent = false
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    let loopLagMs = 0
    let lagRearms = 0

    const settle = (result: HandoverResult): void => {
      if (settled) {
        return
      }

      settled = true
      clearTimeout(deadlineTimer)

      // the deadline path feeds the breaker itself, because whether it trips decides the outcome
      if (!timedOut) {
        recordTimeoutOutcome(false)
      }

      resolve({ ...result, loopLagMs })
    }

    const unreachable = (): void => {
      // the deadline's own `req.destroy()` emits 'error' after it settled; that is not a second, unreachable failure
      if (settled) {
        return
      }

      reportUnreachable(count)
      settle({ accepted: 0, rejected: count, unreachable: true })
    }

    let req: ClientRequest

    // `request` throws synchronously on an invalid endpoint (e.g. a bad port in OBS_EXTENSION_LISTEN).
    try {
      req = request(
        {
          host,
          port,
          path: '/records',
          method: 'POST',
          // A fresh loopback connection per handover (~100 µs), never a pooled one. Node's `globalAgent`
          // keeps sockets alive and a frozen sandbox runs no timers, so after a freeze/thaw the pooled
          // socket can be dead on the receiver's side while the pool still hands it out: the POST dies
          // with ECONNRESET, the whole invocation's records are lost, and `reportUnreachable` latches a
          // false "check the layer ARN" warning. Reproduced against the real receiver (the extension now
          // also sets a long `IdleTimeout`; this side is the belt to that brace).
          agent: false,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': payload.byteLength,
          },
        },
        (res) => {
          const chunks: Buffer[] = []

          res.on('data', (chunk: Buffer) => {
            chunks.push(chunk)
          })

          res.on('end', () => {
            // A non-2xx means the extension is up but refused the batch — reported as rejected, not unreachable.
            if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
              reportRefused(res.statusCode, count)
              settle({ accepted: 0, rejected: count, unreachable: false })

              return
            }

            try {
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Partial<HandoverResult>

              settle({
                accepted: typeof body.accepted === 'number' ? body.accepted : count,
                rejected: typeof body.rejected === 'number' ? body.rejected : 0,
                unreachable: false,
              })
            } catch {
              // Ack unparseable, but the extension took the records — assume acceptance rather than
              // manufacture a phantom gap in reconciliation.
              settle({ accepted: count, rejected: 0, unreachable: false })
            }
          })
        },
      )
    } catch {
      unreachable()

      return
    }

    // A refused connection is the init-race case (extension hasn't bound its listener yet) —
    // degrade to counted loss, never throw inside the handler.
    req.on('error', unreachable)
    req.on('finish', () => {
      bodySent = true
    })

    const expire = (): void => {
      if (settled) {
        return
      }

      // counts toward the breaker either way: a slow ack still costs the response this deadline
      timedOut = true

      const breakerTripped = recordTimeoutOutcome(true)

      // a sent body is only unacked while the extension may be merely slow; two deadlines in a row is
      // the wedge the breaker exists for, and a wedged extension never reads what it was handed
      const unacked = bodySent && !breakerTripped

      req.destroy()
      reportTimedOut(count, Date.now() - startedAt, loopLagMs, unacked)

      if (unacked) {
        settle({ accepted: 0, rejected: 0, unreachable: false, unacked: count })

        return
      }

      settle({ accepted: 0, rejected: count, unreachable: true, timedOut: true })
    }

    const armDeadline = (delayMs: number): void => {
      const armedAt = Date.now()

      deadlineTimer = setTimeout(() => {
        const lateByMs = Date.now() - armedAt - delayMs

        if (lateByMs > EVENT_LOOP_LAG_TOLERANCE_MS && lagRearms < MAX_LAG_REARMS) {
          lagRearms += 1
          loopLagMs += lateByMs
          armDeadline(rearmMs)

          return
        }

        // Node runs expired timers before socket callbacks: a write completed while the loop was held
        // still has its 'finish' queued, so look once more after the I/O phase before calling it unsent
        if (!bodySent) {
          setImmediate(expire)

          return
        }

        expire()
      }, delayMs)
    }

    armDeadline(Math.max(0, budgetMs))

    req.end(payload)
  })
}
