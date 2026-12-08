import { describe, expect, it, vi } from 'vitest'

import {
  MAX_BUFFERED_BYTES,
  MAX_BUFFERED_RECORDS,
  MAX_ERROR_RESERVE_RECORDS,
  MID_RUN_HANDOVER_RECORDS,
  ObservabilityBuffer,
} from '../buffer.js'
import type { BufferInput } from '../buffer.js'
import { METRIC_KIND, METRIC_UNIT, SEVERITY_NUMBER, SIGNAL } from '../interfaces.js'
import type { LogLevel } from '../interfaces.js'
import { Metrics } from '../metrics.js'

const log = (level: LogLevel): BufferInput => {
  return {
    signal: SIGNAL.Logs,
    service: 'cron',
    origin: 'backend',
    ts: new Date(0).toISOString(),
    level,
    severityNumber: SEVERITY_NUMBER[level],
    message: 'm',
  }
}

const fill = (buffer: ObservabilityBuffer, count: number): void => {
  for (let pushed = 0; pushed < count; pushed += 1) {
    buffer.push(log('DEBUG'))
  }
}

// a span-heavy cron reached the record cap long before the ERROR that explained it
describe('record cap ERROR reserve', () => {
  it('admits ERROR/FATAL past the record cap', () => {
    const buffer = new ObservabilityBuffer()

    fill(buffer, MAX_BUFFERED_RECORDS)
    buffer.push(log('ERROR'))
    buffer.push(log('FATAL'))
    buffer.push(log('INFO'))

    const drained = buffer.drain()

    const levels = drained.slice(-2).map((record) => {
      return 'level' in record ? record.level : undefined
    })

    expect(drained).toHaveLength(MAX_BUFFERED_RECORDS + 2)
    expect(levels).toEqual(['ERROR', 'FATAL'])
    expect(buffer.takeLossCounts().dropped).toBe(1)
  })

  it('bounds an error storm at the reserve and counts the rest', () => {
    const buffer = new ObservabilityBuffer()
    const overflow = 7

    fill(buffer, MAX_BUFFERED_RECORDS)

    for (let pushed = 0; pushed < MAX_ERROR_RESERVE_RECORDS + overflow; pushed += 1) {
      buffer.push(log('ERROR'))
    }

    expect(buffer.drain()).toHaveLength(MAX_BUFFERED_RECORDS + MAX_ERROR_RESERVE_RECORDS)
    expect(buffer.takeLossCounts().dropped).toBe(overflow)
  })
})

describe('high-water notification', () => {
  it('fires once the record mark is reached, not before', () => {
    const onHighWater = vi.fn()
    const buffer = new ObservabilityBuffer({ onHighWater })

    fill(buffer, MID_RUN_HANDOVER_RECORDS - 1)
    expect(onHighWater).not.toHaveBeenCalled()

    fill(buffer, 1)
    expect(onHighWater).toHaveBeenCalled()
    expect(buffer.isPastHighWater).toBe(true)

    buffer.drain()
    expect(buffer.isPastHighWater).toBe(false)
  })

  it('never lets a throwing trigger reach the caller', () => {
    const buffer = new ObservabilityBuffer({
      onHighWater: () => {
        throw new Error('boom')
      },
    })

    expect(() => {
      fill(buffer, MID_RUN_HANDOVER_RECORDS)
    }).not.toThrow()
  })

  it('keeps the sticky-error verdict across a mid-run drain and resets it on the final one', () => {
    vi.stubEnv('OBS_SAMPLE_RATE', '0')

    const buffer = new ObservabilityBuffer()

    buffer.push(log('ERROR'))
    expect(buffer.drain({ midRun: true })).toHaveLength(1)

    buffer.push(log('DEBUG'))
    expect(buffer.drain()).toHaveLength(1)

    buffer.push(log('DEBUG'))
    expect(buffer.drain()).toHaveLength(0)

    vi.unstubAllEnvs()
  })
})

// appended values were budgeted once at push, so a hot metric grew the buffer past its byte budget
describe('metric value growth', () => {
  it('counts appended values against the byte budget', () => {
    const buffer = new ObservabilityBuffer()
    const metrics = new Metrics({ serviceName: 'cron', namespace: 'acme' }, buffer)
    const admit = vi.spyOn(buffer, 'admitGrowth')

    metrics.addMetric('latency', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, 12)
    metrics.addMetric('latency', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, 345)

    expect(admit).toHaveBeenCalledWith('345'.length + 1)
  })

  it('drops (and counts) a value the budget cannot admit', () => {
    const buffer = new ObservabilityBuffer()
    const metrics = new Metrics({ serviceName: 'cron', namespace: 'acme' }, buffer)

    metrics.addMetric('latency', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, 1)
    buffer.drain()
    // the whole budget spent by other growth before the next value arrives
    expect(buffer.admitGrowth(MAX_BUFFERED_BYTES)).toBe(true)

    metrics.addMetric('latency', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, 2)

    expect(buffer.takeLossCounts().dropped).toBe(1)
  })
})
