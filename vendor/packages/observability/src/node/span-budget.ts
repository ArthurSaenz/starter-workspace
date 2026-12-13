/**
 * Per-invocation ceiling on LEAF spans (one DB or AWS call each, never a parent of another service's
 * span). An N+1 job closed 60k+ of them per trace; past the budget they survive only as drop tallies.
 * Non-leaf spans are never dropped: losing an http CLIENT or the invocation span orphans a subtree.
 */
import process from 'node:process'

import { hrTimeToMs } from './otel-exporter.js'
import type { OtelReadableSpan } from './otel-exporter.js'

export const SPAN_BUDGET_ENV = 'OBS_SPAN_BUDGET'
export const SLOW_SPAN_MS_ENV = 'OBS_SLOW_SPAN_MS'
export const SLOW_SPAN_CAP_ENV = 'OBS_SLOW_SPAN_CAP'

/** Must match the stored `scopeName` exactly — a near-miss silently turns the budget off for that scope. */
export const LEAF_SCOPE_NAMES: ReadonlySet<string> = new Set([
  '@opentelemetry/instrumentation-mongodb',
  '@opentelemetry/instrumentation-aws-sdk',
])

/** A code constant by decision: ~400 leaf ERROR spans/day fleet-wide, so a config key would tune nothing. */
export const ERROR_SPAN_CAP = 100

export const SPAN_DROP_REASON = {
  Budget: 'budget',
  SlowCap: 'slow_cap',
  ErrorCap: 'error_cap',
} as const

export type SpanDropReason = (typeof SPAN_DROP_REASON)[keyof typeof SPAN_DROP_REASON]

export interface SpanDropTally {
  reason: SpanDropReason
  span: string
  count: number
  durationSumMs: number
  maxDurationMs: number
}

interface SpanBudgetLimits {
  budget: number
  slowMs: number
  slowCap: number
}

interface SpanBudgetState {
  /** `undefined` ⇒ no budget: every span is kept. */
  limits: SpanBudgetLimits | undefined
  keptFast: number
  keptSlow: number
  keptError: number
  drops: Map<string, SpanDropTally>
}

/** OTel `StatusCode.ERROR`. */
const OTEL_STATUS_ERROR = 2

/** On `globalThis`, like the span sink: the processor (an `--import` copy) and the handler wrapper may load different copies of this module. */
const SPAN_BUDGET_GLOBAL_KEY: unique symbol = Symbol.for('observability/node/otel/span-budget') as never

const budgetGlobal = globalThis as typeof globalThis & { [SPAN_BUDGET_GLOBAL_KEY]?: SpanBudgetState }

/** A positive finite number, else `undefined` — so a typo or `'0'` reads as "unset", never as a limit of 0. */
const parsePositive = (raw: string | undefined): number | undefined => {
  if (!raw) {
    return undefined
  }

  const value = Number(raw.trim())

  return Number.isFinite(value) && value > 0 ? value : undefined
}

const readLimits = (env: NodeJS.ProcessEnv): SpanBudgetLimits | undefined => {
  const budget = parsePositive(env[SPAN_BUDGET_ENV])

  // fail-open: no valid budget is the kill switch, and means today's keep-everything behaviour
  if (!budget) {
    return undefined
  }

  return {
    budget: Math.floor(budget),
    // no valid threshold ⇒ no slow class: every non-ERROR leaf counts against the budget, still bounded
    slowMs: parsePositive(env[SLOW_SPAN_MS_ENV]) ?? Number.POSITIVE_INFINITY,
    // the cap never means "unbounded" once a budget is on
    slowCap: Math.floor(parsePositive(env[SLOW_SPAN_CAP_ENV]) ?? budget),
  }
}

/** Env is read once per container, on first use. */
const getState = (): SpanBudgetState => {
  budgetGlobal[SPAN_BUDGET_GLOBAL_KEY] ??= {
    limits: readLimits(process.env),
    keptFast: 0,
    keptSlow: 0,
    keptError: 0,
    drops: new Map(),
  }

  return budgetGlobal[SPAN_BUDGET_GLOBAL_KEY]
}

const matchesLeafSpan = (span: OtelReadableSpan): boolean => {
  const scopeName = (span.instrumentationScope ?? span.instrumentationLibrary)?.name

  return scopeName !== undefined && LEAF_SCOPE_NAMES.has(scopeName)
}

const recordDrop = (state: SpanBudgetState, reason: SpanDropReason, span: string, durationMs: number): void => {
  const key = `${reason}|${span}`
  const tally = state.drops.get(key)

  if (!tally) {
    state.drops.set(key, { reason, span, count: 1, durationSumMs: durationMs, maxDurationMs: durationMs })

    return
  }

  tally.count += 1
  tally.durationSumMs += durationMs
  tally.maxDurationMs = Math.max(tally.maxDurationMs, durationMs)
}

/** `true` ⇒ export the span. ERROR, then slow, then fast: each class has its own ceiling, so slow spans cannot crowd out the failures. */
export const admitSpan = (span: OtelReadableSpan): boolean => {
  const state = getState()
  const { limits } = state

  if (!limits || !matchesLeafSpan(span)) {
    return true
  }

  const durationMs = Math.max(0, hrTimeToMs(span.endTime) - hrTimeToMs(span.startTime))

  if (span.status?.code === OTEL_STATUS_ERROR) {
    if (state.keptError < ERROR_SPAN_CAP) {
      state.keptError += 1

      return true
    }

    recordDrop(state, SPAN_DROP_REASON.ErrorCap, span.name, durationMs)

    return false
  }

  if (durationMs >= limits.slowMs) {
    if (state.keptSlow < limits.slowCap) {
      state.keptSlow += 1

      return true
    }

    recordDrop(state, SPAN_DROP_REASON.SlowCap, span.name, durationMs)

    return false
  }

  if (state.keptFast < limits.budget) {
    state.keptFast += 1

    return true
  }

  recordDrop(state, SPAN_DROP_REASON.Budget, span.name, durationMs)

  return false
}

/** Runs at invocation start. Tallies are NOT cleared here: drops that land after a handover ride the next one. */
export const resetSpanBudget = (): void => {
  const state = getState()

  state.keptFast = 0
  state.keptSlow = 0
  state.keptError = 0
}

/** Returns the drop tallies since the last call, and clears them. */
export const takeSpanDrops = (): SpanDropTally[] => {
  const state = getState()
  const drops = [...state.drops.values()]

  state.drops.clear()

  return drops
}
