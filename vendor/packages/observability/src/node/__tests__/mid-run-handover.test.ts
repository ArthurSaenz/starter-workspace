import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MID_RUN_HANDOVER_RECORDS } from '../buffer.js'
import { Observability } from '../facade.js'
import { METRIC_KIND, METRIC_UNIT } from '../interfaces.js'
import { useLayerExpected } from './layer-env.js'

interface HandedRecord {
  message?: string
  name?: string
  value?: number[]
}

const { handOverMock } = vi.hoisted(() => {
  return {
    handOverMock: vi.fn(async (records: readonly unknown[]) => {
      return { accepted: records.length, rejected: 0, unreachable: false }
    }),
  }
})

vi.mock('../local-transport.js', () => {
  return { handOverRecords: handOverMock }
})

const settle = async (): Promise<void> => {
  await new Promise((resolve) => {
    setImmediate(resolve)
  })
}

const logMany = (obs: Observability, count: number, prefix = 'm'): void => {
  for (let index = 0; index < count; index += 1) {
    obs.logger.info(`${prefix}${index}`)
  }
}

const handedMessages = (): string[] => {
  return handOverMock.mock.calls.flatMap(([records]) => {
    return (records as HandedRecord[]).flatMap((record) => {
      return record.message === undefined ? [] : [record.message]
    })
  })
}

beforeEach(() => {
  // thousands of CloudWatch lines per case are noise here; the lake copy is what is asserted
  vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  handOverMock.mockReset()
  handOverMock.mockImplementation(async (records: readonly unknown[]) => {
    return { accepted: records.length, rejected: 0, unreachable: false }
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

// a 15-minute cron only handed over at the end, so it filled the caps early and lost its tail
describe('mid-invocation handover', () => {
  describe('with the layer expected', () => {
    useLayerExpected()

    it('hands over a slice once the high-water mark is crossed, without waiting for the flush', async () => {
      const obs = new Observability({ serviceName: 'cron', namespace: 'acme', contextAllowList: [] })

      logMany(obs, MID_RUN_HANDOVER_RECORDS)
      expect(handOverMock).not.toHaveBeenCalled()

      await settle()

      expect(handOverMock).toHaveBeenCalledTimes(1)
      expect(handOverMock.mock.calls[0]?.[0].length).toBeGreaterThanOrEqual(MID_RUN_HANDOVER_RECORDS)
    })

    it('keeps one slice in flight and makes the final flush wait for it, preserving order', async () => {
      let release: (() => void) | undefined

      handOverMock.mockImplementationOnce(async (records: readonly unknown[]) => {
        await new Promise<void>((resolve) => {
          release = resolve
        })

        return { accepted: records.length, rejected: 0, unreachable: false }
      })

      const obs = new Observability({ serviceName: 'cron', namespace: 'acme', contextAllowList: [] })

      logMany(obs, MID_RUN_HANDOVER_RECORDS, 'a')
      await settle()
      logMany(obs, MID_RUN_HANDOVER_RECORDS, 'b')
      await settle()

      expect(handOverMock).toHaveBeenCalledTimes(1)

      const flushed = obs.flush()

      await settle()
      expect(handOverMock).toHaveBeenCalledTimes(1)

      release?.()
      await flushed

      const messages = handedMessages()

      expect(messages).toHaveLength(MID_RUN_HANDOVER_RECORDS * 2)
      expect(messages[0]).toBe('a0')
      expect(messages.at(-1)).toBe(`b${MID_RUN_HANDOVER_RECORDS - 1}`)
    })

    it('skips the slice when a flush in the same tick already took everything', async () => {
      const obs = new Observability({ serviceName: 'cron', namespace: 'acme', contextAllowList: [] })

      logMany(obs, MID_RUN_HANDOVER_RECORDS)
      await obs.flush()
      await settle()

      expect(handOverMock).toHaveBeenCalledTimes(1)
    })

    it('closes the metric window with the slice, so later values are not appended to an encoded record', async () => {
      const obs = new Observability({ serviceName: 'cron', namespace: 'acme', contextAllowList: [] })

      obs.metrics.addMetric('processed', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
      logMany(obs, MID_RUN_HANDOVER_RECORDS)
      await settle()
      obs.metrics.addMetric('processed', METRIC_UNIT.Count, METRIC_KIND.Counter, 2)
      await obs.flush()

      const values = handOverMock.mock.calls.flatMap(([records]) => {
        return (records as HandedRecord[]).flatMap((record) => {
          return record.name === 'processed' ? (record.value ?? []) : []
        })
      })

      expect(values).toEqual([1, 2])
    })

    it('never surfaces a failed slice in the caller', async () => {
      handOverMock.mockRejectedValueOnce(new Error('wedged'))

      const obs = new Observability({ serviceName: 'cron', namespace: 'acme', contextAllowList: [] })

      logMany(obs, MID_RUN_HANDOVER_RECORDS)
      await settle()

      await expect(obs.flush()).resolves.toBeUndefined()
    })
  })

  it('stays inert without the layer', async () => {
    const obs = new Observability({ serviceName: 'cron', namespace: 'acme', contextAllowList: [] })

    logMany(obs, MID_RUN_HANDOVER_RECORDS)
    await settle()

    expect(handOverMock).not.toHaveBeenCalled()
  })
})
