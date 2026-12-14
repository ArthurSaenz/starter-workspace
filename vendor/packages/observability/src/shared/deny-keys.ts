// The ONE copy of the key deny rules. The backend logger, the browser SDK and the collector import from
// here, so a key denied in one tier is denied in all of them.
//
// This file must stay IMPORT-FREE, like `./redact.ts`: it is bundled into the browser build as well.

/** "This KEY is denied" — distinct from `[redacted]`, which means the VALUE matched a pattern. */
export const DENIED = '[denied]'

// Substring match on the normalised key: credential keys come in endless spellings (`x-api-token`,
// `creditCardToken`, `strPassword`), and a miss puts a live secret in the lake.
const CREDENTIAL_KEY_FRAGMENTS = [
  'secret',
  'token',
  'password',
  'passwd',
  'apikey',
  'signature',
  'credential',
  'cvv',
  'cvc',
  'authorization',
  'cookie',
  'sessionid',
  'privatekey',
  'accesskey',
  'bearer',
] as const

// Too short to be fragments: `pin` would blank `shipping` and `mapping`.
const CREDENTIAL_EXACT_KEYS = new Set(['pin', 'otp'])
// Pagination and accounting keys that the substring rule would otherwise blank.
const CREDENTIAL_KEY_EXCEPTIONS = new Set(['tokencount', 'pagetoken', 'nexttoken', 'tokentype'])
const KEY_SEPARATORS = /[_-]/g

const normaliseKey = (key: string): string => {
  return key.toLowerCase().replace(KEY_SEPARATORS, '')
}

export const toDenyKeySet = (keys: readonly string[]): ReadonlySet<string> => {
  return new Set(keys.map(normaliseKey))
}

/**
 * The one key classifier for lake context and payload. Both classes compare the key lower-cased and
 * without `_`/`-`, so `card_number` meets `cardNumber`. Person/payment class: an exact name from
 * `personDeny` (built by `toDenyKeySet`). Credential class: an exact short name, or a fragment minus the
 * exact exceptions; it has no opt-out, because no caller has a reason to log a secret.
 */
export const hasDeniedKey = (key: string, personDeny: ReadonlySet<string>): boolean => {
  const normalised = normaliseKey(key)

  if (personDeny.has(normalised) || CREDENTIAL_EXACT_KEYS.has(normalised)) {
    return true
  }

  if (CREDENTIAL_KEY_EXCEPTIONS.has(normalised)) {
    return false
  }

  return CREDENTIAL_KEY_FRAGMENTS.some((fragment) => {
    return normalised.includes(fragment)
  })
}

/**
 * The person/payment class: keys blanked to `[denied]` at any depth, by exact name, ignoring case, `_` and `-`.
 * Request carriers hold raw input; the rest is customer data. `email` and `phone` are listed although
 * `scrubText` masks them by shape: a shape check misses a contact in an unusual format. `clientDetails`
 * and `passengers` are denied whole because their items carry a bare `name`, and denying `name` itself
 * would blank every hotel and product name. Credentials need no entry: `hasDeniedKey` matches them by fragment.
 */
export const DEFAULT_CONTEXT_DENY_LIST: readonly string[] = [
  'event',
  'body',
  'headers',
  'cookie',
  'cookies',
  'authorization',
  'password',
  'token',
  'apiKey',
  'firstName',
  'lastName',
  'fullName',
  'first_name',
  'last_name',
  'userName',
  'passengerName',
  'customerName',
  'clientDetails',
  'passengers',
  'dateOfBirth',
  'birthDate',
  'dob',
  'passport',
  'passports',
  'passportNumber',
  'passportIssued',
  'passportExpired',
  'personalIdNumber',
  'idNumber',
  'address',
  'fullAddress',
  'cityAddress',
  'sourceIp',
  'ip',
  'clientIp',
  'cardNumber',
  'expiry',
  'email',
  'emails',
  'phone',
  'phoneNumber',
]
