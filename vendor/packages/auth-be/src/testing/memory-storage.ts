import crypto from 'node:crypto'
import process from 'node:process'

import type { AuthStorage } from '../lambda/auth.js'
import type { NewMagicToken, NewSession, StoredSession } from '../ports.js'

type SessionRow = NewSession & StoredSession & { id: string; replacedBy?: string }

/**
 * Storage for tests and a first local run. Every process has its own copy, so on a deployed Lambda a
 * link requested in one container is unknown in the next: use a real store there.
 */
export const createMemoryStorage = (): AuthStorage => {
  const { AWS_LAMBDA_FUNCTION_NAME: lambdaName } = process.env

  if (lambdaName) {
    globalThis.console.warn('auth: createMemoryStorage on a Lambda loses sessions and links between containers')
  }

  const tokens = new Map<string, NewMagicToken>()
  const sessions = new Map<string, SessionRow>()
  const counters = new Map<string, { count: number; resetAt: number }>()

  const findSession = (tokenHash: string): SessionRow | undefined => {
    return [...sessions.values()].find((row) => {
      return row.tokenHash === tokenHash
    })
  }

  const insertSession = (data: NewSession): SessionRow => {
    const row: SessionRow = { ...data, id: crypto.randomUUID(), revokedAt: null }

    sessions.set(row.id, row)

    return row
  }

  // A copy, so a caller that keeps a row does not see later writes, as with a database.
  const copy = (row: SessionRow | undefined): StoredSession | null => {
    return row ? { ...row } : null
  }

  return {
    magicTokens: {
      create: async (data) => {
        tokens.set(data.tokenHash, data)
      },
      consumeByHash: async (tokenHash) => {
        const token = tokens.get(tokenHash)

        tokens.delete(tokenHash)

        if (!token?.expiresAt || token.expiresAt.getTime() <= Date.now()) return null

        return { email: token.email, redirectUrl: token.redirectUrl ?? null, expiresAt: token.expiresAt }
      },
      release: async (tokenHash, record) => {
        const superseded = [...tokens.values()].some((token) => {
          return token.email === record.email
        })

        if (superseded) return

        tokens.set(tokenHash, {
          email: record.email,
          tokenHash,
          expiresAt: new Date(record.expiresAt),
          ...(record.redirectUrl ? { redirectUrl: record.redirectUrl } : {}),
        })
      },
      invalidateByEmail: async (email) => {
        for (const [tokenHash, token] of tokens) if (token.email === email) tokens.delete(tokenHash)
      },
    },
    sessions: {
      create: async (data) => {
        insertSession(data)
      },
      findByTokenHash: async (tokenHash) => {
        return copy(findSession(tokenHash))
      },
      rotate: async (oldId, next) => {
        const old = sessions.get(oldId)

        if (!old || old.revokedAt) return null

        const successor = insertSession(next)

        old.revokedAt = new Date()
        old.replacedBy = successor.id

        return copy(successor)
      },
      findSuccessor: async (id) => {
        return copy(sessions.get(sessions.get(id)?.replacedBy ?? ''))
      },
      revokeByTokenHash: async (tokenHash) => {
        const row = findSession(tokenHash)

        if (row) row.revokedAt ??= new Date()
      },
      revokeAllForUser: async (userId) => {
        for (const row of sessions.values()) if (row.userId === userId) row.revokedAt ??= new Date()
      },
    },
    rateLimiter: {
      incrementAndCheck: async (key, limit, windowSec) => {
        const now = Date.now()
        const current = counters.get(key)
        const counter = current && current.resetAt > now ? current : { count: 0, resetAt: now + windowSec * 1000 }

        counter.count += 1
        counters.set(key, counter)

        return { allowed: counter.count <= limit }
      },
    },
  }
}
