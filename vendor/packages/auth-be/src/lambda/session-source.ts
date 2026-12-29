import type { AuthError } from '../errors.js'
import type { HeaderBag } from '../http/headers.js'

/** The slice of an API Gateway or EventBridge event the guard and its sources read. */
export interface GuardEvent {
  headers?: HeaderBag
  requestContext?: { authorizer?: Record<string, unknown> | null | undefined } | null | undefined
  source?: unknown
}

/** `reason` is for the host's logs and metrics; `refusal` is what the caller may see. */
export type SessionRead<TSession> = { session: TSession } | { refusal: AuthError; reason: string }

/**
 * Where a guard gets the caller's identity from. `read` refuses a caller it does not accept and throws
 * only when it could not decide (a store that is down), so an outage never looks like "signed out".
 */
export interface SessionSource<TSession> {
  read: (event: GuardEvent) => SessionRead<TSession> | Promise<SessionRead<TSession>>
}
