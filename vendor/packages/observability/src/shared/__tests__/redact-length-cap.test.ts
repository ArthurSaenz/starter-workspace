import { describe, expect, it } from 'vitest'

import { MAX_SCRUB_TEXT_LENGTH, scrubText } from '../redact.js'

describe('scrubText length cap', () => {
  it('leaves text under the cap untouched by the cut', () => {
    const text = 'a'.repeat(MAX_SCRUB_TEXT_LENGTH)

    expect(scrubText(text)).toBe(text)
  })

  it('bounds an oversized value and marks the cut', () => {
    const scrubbed = scrubText(`${'word '.repeat(MAX_SCRUB_TEXT_LENGTH)}`)

    expect(scrubbed.length).toBeLessThanOrEqual(MAX_SCRUB_TEXT_LENGTH + '…[truncated]'.length)
    expect(scrubbed.endsWith('…[truncated]')).toBe(true)
  })

  it('never leaves half an email behind at the cut', () => {
    const email = 'jane.doe@example.com'
    const padding = 'x '.repeat((MAX_SCRUB_TEXT_LENGTH - 8) / 2)
    // the cap falls inside the address: a raw slice would keep `jane.doe` with no domain for EMAIL to match
    const scrubbed = scrubText(`${padding}${email} tail`)

    expect(scrubbed).not.toContain('jane.doe')
  })

  it('never leaves part of a spaced card number behind, wherever the cut falls', () => {
    const card = '4111 1111 1111 1111'

    for (const offset of [-30, -10, 0, 200, 250, 260]) {
      const padding = 'x'.repeat(MAX_SCRUB_TEXT_LENGTH + offset)
      const scrubbed = scrubText(`${padding} ${card} tail`)

      expect(scrubbed, `offset ${offset}`).not.toMatch(/4111|1111/u)
    }
  })

  it('cuts a whitespace-free blob at the cap itself', () => {
    const scrubbed = scrubText('q'.repeat(MAX_SCRUB_TEXT_LENGTH * 2))

    expect(scrubbed).toBe(`${'q'.repeat(MAX_SCRUB_TEXT_LENGTH)}…[truncated]`)
  })
})
