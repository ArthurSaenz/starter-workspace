import type { Context } from 'aws-lambda'

import type { Observability } from './facade.js'
import { classifyTraceCarrier, inboundTraceparent, normalizedHeaders } from './inbound-headers.js'
import type { HeaderBag } from './inbound-headers.js'
import { INTERNAL_METRIC } from './interfaces.js'
import { resetSpanBudget } from './span-budget.js'
import { parseTraceparent } from './trace-bridge.js'

/** How long before the deadline the timeout rescue hands over; `rescueLeadMs` in wire-contract.json. */
export const TIMEOUT_FLUSH_MARGIN_MS = 3000

/** Wraps a raw Lambda handler with first-party observability, no middy. `obs` is module-scoped (one shared buffer per warm container). */
export const withObservability = <TSeverity>(obs: Observability<TSeverity>) => {
  return <TEvent, TResult>(
    handler: (event: TEvent, context: Context) => Promise<TResult>,
  ): ((event: TEvent, context: Context) => Promise<TResult>) => {
    return async (event: TEvent, context: Context): Promise<TResult> => {
      // Both resets are per-invocation state and must not depend on the event parsing: a skipped
      // reset leaks the previous warm invocation's budget or minted trace id into this one.
      try {
        resetSpanBudget()
      } catch {
        // a budget fault costs span bounding, never the request
      }

      try {
        obs.tracer.resetMintedTraceId()
      } catch {
        // the next invocation's mint is at worst shared with this one
      }

      let headers: HeaderBag = {}

      let traceparent: unknown

      try {
        headers = normalizedHeaders(event)
        traceparent = inboundTraceparent(event, headers)
      } catch {
        // an unparseable event costs this invocation its trace link, never the request
      }

      try {
        obs.tracer.adoptInboundTrace(parseTraceparent(traceparent))
      } catch {
        // as above
      }

      try {
        const carrier = classifyTraceCarrier(headers, traceparent)

        // Not a loss counter, yet minted through the reserved internal path: it is the evidence gate
        // for inbound-trace adoption, so it must not be shed by the buffer caps. Only propagated
        // invocations emit it, which keeps the reserved volume small.
        if (carrier) {
          obs.metrics.pushInternalCounter(INTERNAL_METRIC.InboundTraceCarrier, 1, { carrier })
        }
      } catch {
        // a missed probe costs one data point, never the request
      }

      const flushGuarded = async (options: { rescue?: boolean }): Promise<void> => {
        try {
          await obs.flush(options)
        } catch {
          // telemetry loss is preferable to failing the invocation
        }
      }

      // a hard timeout runs neither the return nor the `finally` below, so schedule a pre-deadline flush
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined

      try {
        const remaining = context?.getRemainingTimeInMillis?.()

        // inside the margin the rescue would fire at once, before the handler emitted anything to rescue
        if (typeof remaining === 'number' && remaining > TIMEOUT_FLUSH_MARGIN_MS) {
          const delay = remaining - TIMEOUT_FLUSH_MARGIN_MS

          timeoutTimer = setTimeout(() => {
            // the handler may still emit; this puts what's buffered in the extension before a hard timeout
            // kills the process, and `rescue` keeps sampling from shedding the very logs that explain it
            void flushGuarded({ rescue: true })
          }, delay)

          timeoutTimer.unref?.()
        }
      } catch {
        // no rescue flush for this invocation; the handler still runs
      }

      try {
        // no first-party root span here — the layer's `instrumentation-aws-lambda` already opens one
        return await handler(event, context)
      } finally {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer)
        }

        // the extension flushes on the platform's runtimeDone, which only follows the return, so awaiting
        // this handover is what guarantees the records are buffered before that flush
        await flushGuarded({})

        try {
          obs.logger.resetKeys()
        } catch {
          // never let a key-reset failure replace the handler's original error/outcome
        }
      }
    }
  }
}
