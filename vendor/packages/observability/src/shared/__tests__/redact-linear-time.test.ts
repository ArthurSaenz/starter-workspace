import { describe, expect, it } from 'vitest'

import { scrubPatterns } from '../redact.js'

// One storm per rule family, each aimed at the shape that makes a backtracking rule quadratic: the
// anchor repeated with no terminator, or a near-miss repeated so every position starts a match.
// The JWT regex this file was written against took 11 s on the `eyJ` row (control: 26 ms); every row
// below MEASURED ≤35 ms alone, so the budget is a class boundary, not a tuning target. It is 10x the
// baseline because a full parallel `qa` (148 turbo tasks) was MEASURED to slow a single case ~8x.
const BYTES = 250 * 1024
const BUDGET_MS = 400

const repeatTo = (unit: string): string => {
  return unit.repeat(Math.ceil(BYTES / unit.length))
}

const STORMS: [string, string][] = [
  ['control: plain letters', repeatTo('a')],
  ['JWT anchor repeated inside one run', repeatTo('eyJ')],
  ['JWT anchor with dots but never three segments', repeatTo('eyJ.')],
  ['JWT anchor separated by spaces', repeatTo('eyJa ')],
  ['URL scheme repeated', repeatTo('https://')],
  ['Bearer with no credential', repeatTo('Bearer ')],
  ['authorization JSON key with no closing quote', `{"authorization":"${repeatTo('q')}`],
  ['authorization= repeated', repeatTo('authorization=')],
  ['Authorization header with a long scheme word', `Authorization: ${repeatTo('a')}`],
  ['token= repeated', repeatTo('token=')],
  ['access_token near-miss', repeatTo('access_toke ')],
  ['-token label repeated', repeatTo('-token=')],
  ['x-amz-signature= repeated', repeatTo('x-amz-signature=')],
  ['cookie: repeated', repeatTo('cookie:')],
  ['set-cookie near-miss', repeatTo('set-cooki ')],
  ['x-api-key with no terminator', `x-api-key: ${repeatTo('a')}`],
  ['password= repeated', repeatTo('password= ')],
  ['secret= repeated', repeatTo('secret=')],
  ['secret then 39-char near-miss', repeatTo(`secret ${'A'.repeat(39)} `)],
  ['email: @ with dotted labels and no TLD', repeatTo('a@b.c.')],
  ['email: @ repeated', repeatTo('x@')],
  ['phone: + then digit wall', `+${repeatTo('9')}`],
  ['phone: + with separators', repeatTo('+9 ')],
  ['phone: 00 trunk with separators', repeatTo('009 ')],
  ['phone: 00 trunk digit wall', `00${repeatTo('9')}`],
  ['phone: 972 digit wall', `972${repeatTo('9')}`],
  ['phone: local separators', repeatTo('050-')],
  ['phone: grouped near-miss', repeatTo('05 0123 456 ')],
  ['phone: zero wall', repeatTo('0')],
  ['israeli id label repeated', repeatTo('tz ')],
  ['card: digit wall', repeatTo('1')],
  ['card: digits with separators', repeatTo('1 ')],
]

describe('every rule family is linear on a 250 KB storm', () => {
  it.each(STORMS)('%s', (_label, input) => {
    const started = performance.now()

    scrubPatterns(input)

    expect(performance.now() - started).toBeLessThan(BUDGET_MS)
  })
})
