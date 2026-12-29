import { afterEach, describe, expect, it, vi } from 'vitest'

import { createMemoryStorage, magicTokenStoreContract, rateLimiterContract, sessionStoreContract } from '../index.js'

const inOneMinute = () => {
  return new Date(Date.now() + 60_000)
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('createMemoryStorage', () => {
  for (const contractCase of magicTokenStoreContract) {
    it(`magic tokens: ${contractCase.name}`, async () => {
      await expect(
        contractCase.run(() => {
          return createMemoryStorage().magicTokens
        }),
      ).resolves.toBeUndefined()
    })
  }

  for (const contractCase of sessionStoreContract) {
    it(`sessions: ${contractCase.name}`, async () => {
      await expect(
        contractCase.run(() => {
          return createMemoryStorage().sessions
        }),
      ).resolves.toBeUndefined()
    })
  }

  for (const contractCase of rateLimiterContract) {
    it(`rate limiter: ${contractCase.name}`, async () => {
      await expect(
        contractCase.run(() => {
          return createMemoryStorage().rateLimiter
        }),
      ).resolves.toBeUndefined()
    })
  }

  it('warns on a Lambda, and only there', () => {
    const warn = vi.spyOn(globalThis.console, 'warn').mockImplementation(() => {})

    vi.stubEnv('AWS_LAMBDA_FUNCTION_NAME', '')
    createMemoryStorage()

    expect(warn).not.toHaveBeenCalled()

    vi.stubEnv('AWS_LAMBDA_FUNCTION_NAME', 'my-fn')
    createMemoryStorage()

    expect(warn).toHaveBeenCalledOnce()
  })

  it('keeps the redirect of a released link', async () => {
    const { magicTokens } = createMemoryStorage()

    await magicTokens.create({ email: 'a@b.test', tokenHash: 'h', redirectUrl: '/trips', expiresAt: inOneMinute() })

    const record = await magicTokens.consumeByHash('h')

    await magicTokens.release('h', record!)

    expect(await magicTokens.consumeByHash('h')).toEqual(record)
    expect(record).toMatchObject({ redirectUrl: '/trips' })
  })

  it('releases a link without a redirect as it was', async () => {
    const { magicTokens } = createMemoryStorage()

    await magicTokens.create({ email: 'a@b.test', tokenHash: 'h', expiresAt: inOneMinute() })

    const record = await magicTokens.consumeByHash('h')

    await magicTokens.release('h', record!)

    expect(await magicTokens.consumeByHash('h')).toEqual({ ...record, redirectUrl: null })
  })

  it('invalidates the links of one address only', async () => {
    const { magicTokens } = createMemoryStorage()

    await magicTokens.create({ email: 'a@b.test', tokenHash: 'a', expiresAt: inOneMinute() })
    await magicTokens.create({ email: 'c@d.test', tokenHash: 'c', expiresAt: inOneMinute() })
    await magicTokens.invalidateByEmail('a@b.test')

    expect(await magicTokens.consumeByHash('a')).toBeNull()
    expect(await magicTokens.consumeByHash('c')).toMatchObject({ email: 'c@d.test' })
  })

  it('ignores a revoke of an unknown session and keeps the first revokedAt', async () => {
    const { sessions } = createMemoryStorage()

    await sessions.create({ userId: 'u1', tokenHash: 'h', jti: 'j', expiresAt: inOneMinute() })
    await sessions.revokeByTokenHash('unknown')

    expect(await sessions.findByTokenHash('h')).toMatchObject({ revokedAt: null })

    await sessions.revokeByTokenHash('h')

    const first = await sessions.findByTokenHash('h')

    vi.useFakeTimers({ now: Date.now() + 5000 })
    await sessions.revokeByTokenHash('h')
    await sessions.revokeAllForUser('u1')

    expect(await sessions.findByTokenHash('h')).toEqual(first)
  })

  it('opens a new rate window once the old one ends', async () => {
    vi.useFakeTimers()

    const { rateLimiter } = createMemoryStorage()

    expect(await rateLimiter.incrementAndCheck('k', 1, 60)).toEqual({ allowed: true })
    expect(await rateLimiter.incrementAndCheck('k', 1, 60)).toEqual({ allowed: false })

    vi.advanceTimersByTime(60_000)

    expect(await rateLimiter.incrementAndCheck('k', 1, 60)).toEqual({ allowed: true })
  })
})
