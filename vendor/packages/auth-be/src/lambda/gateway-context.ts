import { AuthError } from '../errors.js'
import type { GuardEvent, SessionSource } from './session-source.js'

/** The identity `createGatewayAuthorizer` hands to the handlers behind it. */
export interface GatewaySession {
  sub: string
  roles: string[]
}

export interface FromGatewayOptions {
  /**
   * The session of a runtime that has no gateway (a local dev server). Asked only when the event has no
   * authorizer context; return `null` anywhere that is deployed.
   */
  localSession?: () => GatewaySession | null
}

const ROLE_SEPARATOR = ','

/** Context values are scalars, so roles travel as one string; a role holding the separator could smuggle in a second. */
export const toRoleList = (roles: unknown): string[] => {
  if (!Array.isArray(roles)) return []

  return roles.filter((role): role is string => {
    return typeof role === 'string' && role !== '' && !role.includes(ROLE_SEPARATOR)
  })
}

export const encodeRoles = (roles: readonly string[]): string => {
  return toRoleList(roles).join(ROLE_SEPARATOR)
}

const decodeRoles = (roles: unknown): string[] => {
  if (typeof roles !== 'string') return []

  return roles.split(ROLE_SEPARATOR).filter(Boolean)
}

/** Untrusted shape: another authorizer, or none, may have filled it. */
interface RawContext {
  principalId?: unknown
  roles?: unknown
}

const readGatewaySession = (event: GuardEvent): GatewaySession | null => {
  const authorizer: RawContext | null | undefined = event.requestContext?.authorizer
  const sub = authorizer?.principalId

  if (typeof sub !== 'string' || !sub) return null

  return { sub, roles: decodeRoles(authorizer?.roles) }
}

/**
 * The identity a gateway authorizer already verified; needs no secret. An event without it means the
 * authorizer is not attached. That is a 403 and not a 401, so a check that expects the gateway's own 401
 * (a deploy probe) still notices that the gateway layer is gone.
 */
export const fromGateway = (options: FromGatewayOptions = {}): SessionSource<GatewaySession> => {
  return {
    read: (event) => {
      const session = readGatewaySession(event) ?? options.localSession?.()

      if (session) return { session }

      return {
        refusal: new AuthError({ message: 'Forbidden', code: 'FORBIDDEN', status: 403 }),
        reason: 'no_gateway_context',
      }
    },
  }
}
