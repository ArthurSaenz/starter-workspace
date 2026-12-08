/** Crash-proof access to browser globals: `crypto.randomUUID()` throws in insecure contexts, `sessionStorage` throws on the accessor in some webviews. Every helper degrades instead of throwing. */

const UUID_BYTES = 16
const HEX_RADIX = 16
const HEX_PAD = 2
const BYTE_CEILING = 256
// RFC 4122 version/variant bit masks so a getRandomValues/Math.random UUID is still well-formed.
const VERSION_INDEX = 6
const VARIANT_INDEX = 8
const VERSION_MASK = 0x0f
const VERSION_TAG = 0x40
const VARIANT_MASK = 0x3f
const VARIANT_TAG = 0x80

/** Lowercase hex of `bytes`; the one formatter for UUIDs and W3C trace/span ids. */
export const bytesToHex = (bytes: Uint8Array): string => {
  return Array.from(bytes, (byte) => {
    return byte.toString(HEX_RADIX).padStart(HEX_PAD, '0')
  }).join('')
}

/** Format 16 random bytes as an RFC-4122 v4 UUID string (stamps the version/variant bits). */
const bytesToUuid = (bytes: Uint8Array): string => {
  bytes[VERSION_INDEX] = ((bytes[VERSION_INDEX] ?? 0) & VERSION_MASK) | VERSION_TAG
  bytes[VARIANT_INDEX] = ((bytes[VARIANT_INDEX] ?? 0) & VARIANT_MASK) | VARIANT_TAG

  const hex = bytesToHex(bytes)

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** Random bytes that never throw: `crypto.getRandomValues` first, `Math.random` when `crypto` is absent or rejects. */
export const safeRandomBytes = (byteLength: number): Uint8Array => {
  const cryptoObj = typeof crypto === 'undefined' ? undefined : crypto

  if (cryptoObj?.getRandomValues) {
    try {
      return cryptoObj.getRandomValues(new Uint8Array(byteLength))
    } catch {
      // fall through
    }
  }

  const bytes = new Uint8Array(byteLength)

  for (let index = 0; index < byteLength; index += 1) {
    // not security-sensitive: correlation ids, not secrets, only on the no-crypto path
    // eslint-disable-next-line sonarjs/pseudo-random -- correlation ids, not secrets
    bytes[index] = Math.floor(Math.random() * BYTE_CEILING)
  }

  return bytes
}

/** A UUID that never throws: `crypto.randomUUID()`, then `safeRandomBytes`. */
export const safeRandomId = (): string => {
  const cryptoObj = typeof crypto === 'undefined' ? undefined : crypto

  if (cryptoObj?.randomUUID) {
    try {
      return cryptoObj.randomUUID()
    } catch {
      // fall through
    }
  }

  return bytesToUuid(safeRandomBytes(UUID_BYTES))
}

/** Guarded `sessionStorage.getItem`; one `try` covers both the accessor and the read since some webviews throw on the accessor itself. */
export const readSessionStorage = (key: string): string | undefined => {
  try {
    if (typeof sessionStorage === 'undefined') return undefined

    return sessionStorage.getItem(key) ?? undefined
  } catch {
    return undefined
  }
}

/** Guarded `sessionStorage.setItem`; silently no-ops on failure since persistence is best-effort. */
export const writeSessionStorage = (key: string, value: string): void => {
  try {
    if (typeof sessionStorage === 'undefined') return

    sessionStorage.setItem(key, value)
  } catch {
    // best-effort
  }
}
