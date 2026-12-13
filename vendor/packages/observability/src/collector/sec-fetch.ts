// Closed sets, so a caller cannot write free text into the lake or the request line.
const SEC_FETCH_MODES = ['cors', 'no-cors', 'navigate', 'same-origin', 'websocket'] as const
const SEC_FETCH_SITES = ['same-origin', 'same-site', 'cross-site', 'none'] as const

const OTHER = 'other'

/**
 * A real value, never `undefined`: `toFlatStringMap` skips an `undefined` leaf before the shadowing
 * check, so a client `context.SecFetchMode` would otherwise survive as the at-rest `secfetchmode`.
 */
export const SEC_FETCH_ABSENT = 'absent'

export type SecFetchMode = (typeof SEC_FETCH_MODES)[number] | typeof OTHER | typeof SEC_FETCH_ABSENT
export type SecFetchSite = (typeof SEC_FETCH_SITES)[number] | typeof OTHER | typeof SEC_FETCH_ABSENT

const normalize = <T extends string>(allowed: readonly string[], value: string | undefined): T => {
  if (value === undefined) {
    return SEC_FETCH_ABSENT as T
  }

  return (allowed.includes(value) ? value : OTHER) as T
}

/** `Sec-Fetch-Mode` shows whether a beacon went out as `no-cors`, the mode the `*` CORS answer relies on. */
export const normalizeSecFetchMode = (value: string | undefined): SecFetchMode => {
  return normalize<SecFetchMode>(SEC_FETCH_MODES, value)
}

export const normalizeSecFetchSite = (value: string | undefined): SecFetchSite => {
  return normalize<SecFetchSite>(SEC_FETCH_SITES, value)
}
