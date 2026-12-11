import type { Buffer } from 'node:buffer'
import { createHash, timingSafeEqual } from 'node:crypto'

// Digests have a fixed length, so `timingSafeEqual` never throws on a length mismatch and the
// comparison time does not leak the secret's length.
const digest = (value: string): Buffer => {
  return createHash('sha256').update(value).digest()
}

/**
 * `accepted` holds the current secret and, during a rotation, the previous one. An empty list or an
 * empty value never matches: a missing secret must fail closed, not open.
 */
export const isOriginSecretValid = (received: unknown, accepted: readonly string[]): boolean => {
  if (typeof received !== 'string' || received === '') {
    return false
  }

  const receivedDigest = digest(received)
  let valid = false

  // No early exit: every accepted secret is compared, so the time does not tell which one matched.
  for (const secret of accepted) {
    if (secret !== '' && timingSafeEqual(receivedDigest, digest(secret))) {
      valid = true
    }
  }

  return valid
}
