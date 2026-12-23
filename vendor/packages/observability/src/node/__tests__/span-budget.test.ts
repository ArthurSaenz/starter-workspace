import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ERROR_SPAN_CAP,
  SLOW_SPAN_CAP_ENV,
  SLOW_SPAN_MS_ENV,
  SPAN_BUDGET_ENV,
  admitSpan,
  resetSpanBudget,
  takeSpanDrops,
} from '../span-budget.js'
import { AWS_SDK_SCOPE, HTTP_SCOPE, LAMBDA_SCOPE, clearSpanBudget, fakeSpan } from './otel-context.js'
import type { FakeSpanOptions } from './otel-context.js'

const BUDGET = 3
const SLOW_MS = 500
const SLOW_CAP = 2
const FAST_MS = 10
const OTEL_KIND_SERVER = 1
const OTEL_KIND_CLIENT = 2

const configure = (budget?: string, slowMs?: string, slowCap?: string): void => {
  vi.stubEnv(SPAN_BUDGET_ENV, budget)
  vi.stubEnv(SLOW_SPAN_MS_ENV, slowMs)
  vi.stubEnv(SLOW_SPAN_CAP_ENV, slowCap)
}

const admitMany = (count: number, options: FakeSpanOptions): boolean[] => {
  return Array.from({ length: count }, () => {
    return admitSpan(fakeSpan(options) as never)
  })
}

beforeEach(() => {
  clearSpanBudget()
})

afterEach(() => {
  vi.unstubAllEnvs()
  clearSpanBudget()
})

describe('span budget', () => {
  it('always keeps non-leaf spans, past any budget', () => {
    configure('1', '500', '1')

    expect(admitMany(5, { scope: HTTP_SCOPE, kind: OTEL_KIND_CLIENT })).not.toContain(false)
    expect(admitMany(5, { scope: LAMBDA_SCOPE, kind: OTEL_KIND_SERVER, durationMs: 900 })).not.toContain(false)
    expect(takeSpanDrops()).toEqual([])
  })

  it('drops the (budget+1)-th fast leaf span with reason budget', () => {
    configure(String(BUDGET), String(SLOW_MS), String(SLOW_CAP))

    expect(admitMany(BUDGET + 1, { durationMs: FAST_MS })).toEqual([true, true, true, false])

    expect(takeSpanDrops()).toEqual([
      { reason: 'budget', span: 'mongodb.find', count: 1, durationSumMs: FAST_MS, maxDurationMs: FAST_MS },
    ])
  })

  it('keeps slow leaf spans (duration == slowMs) up to the cap, then drops with slow_cap', () => {
    configure(String(BUDGET), String(SLOW_MS), String(SLOW_CAP))

    expect(admitMany(SLOW_CAP + 1, { durationMs: SLOW_MS })).toEqual([true, true, false])
    // the fast budget is untouched by slow spans
    expect(admitMany(BUDGET, { durationMs: FAST_MS })).not.toContain(false)

    expect(takeSpanDrops()).toEqual([
      { reason: 'slow_cap', span: 'mongodb.find', count: 1, durationSumMs: SLOW_MS, maxDurationMs: SLOW_MS },
    ])
  })

  it('keeps ERROR leaf spans up to ERROR_SPAN_CAP even after the slow cap is full, then drops with error_cap', () => {
    configure(String(BUDGET), String(SLOW_MS), String(SLOW_CAP))
    admitMany(SLOW_CAP, { durationMs: SLOW_MS })

    const errors = admitMany(ERROR_SPAN_CAP + 1, {
      error: true,
      durationMs: SLOW_MS,
      scope: AWS_SDK_SCOPE,
      name: 'S3.HeadObject',
    })

    expect(errors.slice(0, ERROR_SPAN_CAP)).not.toContain(false)
    expect(errors.at(-1)).toBe(false)

    expect(takeSpanDrops()).toEqual([
      { reason: 'error_cap', span: 'S3.HeadObject', count: 1, durationSumMs: SLOW_MS, maxDurationMs: SLOW_MS },
    ])
  })

  it('never lets an ERROR span consume the slow cap', () => {
    configure(String(BUDGET), String(SLOW_MS), String(SLOW_CAP))
    admitMany(ERROR_SPAN_CAP, { error: true, durationMs: SLOW_MS })

    expect(admitMany(SLOW_CAP, { durationMs: SLOW_MS })).not.toContain(false)
  })

  it.each([
    ['absent', undefined],
    ['zero', '0'],
    ['unparseable', 'abc'],
    ['negative', '-5'],
  ])('keeps every leaf span when the budget is %s', (_label, budget) => {
    configure(budget, String(SLOW_MS), '1')

    expect(admitMany(50, { durationMs: FAST_MS })).not.toContain(false)
    expect(admitMany(50, { durationMs: SLOW_MS })).not.toContain(false)
    expect(takeSpanDrops()).toEqual([])
  })

  it.each([
    ['absent', undefined],
    ['zero', '0'],
    ['invalid', 'lots'],
  ])('falls back to cap = budget when the slow cap is %s', (_label, slowCap) => {
    configure(String(BUDGET), String(SLOW_MS), slowCap)

    expect(admitMany(BUDGET + 1, { durationMs: SLOW_MS })).toEqual([true, true, true, false])
  })

  it('tallies count, duration sum and max per {reason, span}', () => {
    configure('1', String(SLOW_MS), '1')
    admitSpan(fakeSpan({ durationMs: 1 }) as never)
    admitSpan(fakeSpan({ durationMs: 2 }) as never)
    admitSpan(fakeSpan({ durationMs: 7 }) as never)
    admitSpan(fakeSpan({ durationMs: 4, name: 'mongodb.update' }) as never)
    admitSpan(fakeSpan({ durationMs: 600 }) as never)
    admitSpan(fakeSpan({ durationMs: 900 }) as never)
    admitSpan(fakeSpan({ durationMs: 700 }) as never)

    expect(takeSpanDrops()).toEqual([
      { reason: 'budget', span: 'mongodb.find', count: 2, durationSumMs: 9, maxDurationMs: 7 },
      { reason: 'budget', span: 'mongodb.update', count: 1, durationSumMs: 4, maxDurationMs: 4 },
      { reason: 'slow_cap', span: 'mongodb.find', count: 2, durationSumMs: 1600, maxDurationMs: 900 },
    ])
  })

  it('resetSpanBudget restores the full budget, and keeps the open tallies', () => {
    configure(String(BUDGET), String(SLOW_MS), String(SLOW_CAP))
    admitMany(BUDGET + 1, { durationMs: FAST_MS })
    admitMany(SLOW_CAP, { durationMs: SLOW_MS })
    admitMany(ERROR_SPAN_CAP, { error: true })

    resetSpanBudget()

    expect(admitMany(BUDGET, { durationMs: FAST_MS })).not.toContain(false)
    expect(admitMany(SLOW_CAP, { durationMs: SLOW_MS })).not.toContain(false)
    expect(admitMany(ERROR_SPAN_CAP, { error: true })).not.toContain(false)
    expect(takeSpanDrops()).toHaveLength(1)
  })

  it('takeSpanDrops returns the tallies and clears them', () => {
    configure('1', String(SLOW_MS), '1')
    admitMany(3, { durationMs: FAST_MS })

    expect(takeSpanDrops()).toEqual([
      { reason: 'budget', span: 'mongodb.find', count: 2, durationSumMs: 2 * FAST_MS, maxDurationMs: FAST_MS },
    ])

    expect(takeSpanDrops()).toEqual([])
  })
})
