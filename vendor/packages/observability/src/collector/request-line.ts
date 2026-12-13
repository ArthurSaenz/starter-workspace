import process from 'node:process'

import type { CollectorRequestLine } from './collect.js'

export interface RequestLineOptions {
  /** CloudWatch namespace of the EMF metrics; the project's, so no default. */
  emfNamespace: string
  /** Value of the `Stage` dimension. */
  stage: string
  /** Defaults to stdout, which a Web Function ships to CloudWatch Logs. */
  write?: (text: string) => void
  now?: () => number
}

const HTTP_STATUS = {
  BadRequest: 400,
  PayloadTooLarge: 413,
} as const

const METRIC_NAMES = ['Accepted', 'Rejected', 'BudgetCut', 'DeliveryFailed', 'PayloadTooLarge', 'BadRequest'] as const

const writeStdout = (text: string): void => {
  process.stdout.write(text)
}

/**
 * One JSON line per request with an EMF block, plus an ERROR line when `collect` caught a throw.
 * CloudWatch, not the lake: a failing delivery cannot report itself through the stream that fails.
 * The line holds no IP, user agent or body — `CollectorRequestLine` has no field for them.
 */
export const toRequestLines = (
  line: CollectorRequestLine,
  options: Omit<RequestLineOptions, 'write'>,
): Array<Record<string, unknown>> => {
  const { error, ...facts } = line

  const metrics: Record<(typeof METRIC_NAMES)[number], number> = {
    Accepted: line.accepted,
    // Disjoint, so an abuse burst (`BudgetCut`) never reads as a Firehose failure (`DeliveryFailed`).
    Rejected: line.rejected,
    BudgetCut: line.budgetCut,
    DeliveryFailed: line.deliveryFailed,
    PayloadTooLarge: line.status === HTTP_STATUS.PayloadTooLarge ? 1 : 0,
    BadRequest: line.status === HTTP_STATUS.BadRequest ? 1 : 0,
  }

  const requestLine = {
    level: 'INFO',
    message: 'collector request',
    ...facts,
    _aws: {
      Timestamp: (options.now ?? Date.now)(),
      CloudWatchMetrics: [
        {
          Namespace: options.emfNamespace,
          Dimensions: [['Stage']],
          Metrics: METRIC_NAMES.map((name) => {
            return { Name: name, Unit: 'Count' }
          }),
        },
      ],
    },
    Stage: options.stage,
    ...metrics,
  }

  if (!error) {
    return [requestLine]
  }

  return [requestLine, { level: 'ERROR', message: 'collector request failed', requestId: line.requestId, error }]
}

export const createRequestLineWriter = (options: RequestLineOptions): ((line: CollectorRequestLine) => void) => {
  const write = options.write ?? writeStdout

  return (line) => {
    for (const entry of toRequestLines(line, options)) {
      write(`${JSON.stringify(entry)}\n`)
    }
  }
}
