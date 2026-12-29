import { AuthError } from '../errors.js'
import type { ResolvedCookieOptions } from '../http/cookies.js'
import type { HeaderBag } from '../http/headers.js'
import type { OriginPolicy } from '../http/request-origin.js'
import { checkRequestOrigin, checkTokenFromCookie } from '../http/request-origin.js'
import type { AuthContext } from '../ports.js'
import type { GuardEvent, SessionSource } from './session-source.js'

/** The part of the `createAuthEngine` engine the source calls. */
export interface SessionEngine<TUser, TCtx extends AuthContext = AuthContext> {
  cookies: Pick<ResolvedCookieOptions, 'accessName'>
  authenticate: (headers: HeaderBag, ctx?: TCtx) => Promise<{ payload: { sub: string }; user: TUser }>
}

/** No token roles on purpose: they can be stale, so authorise from the freshly loaded `user`. */
export interface EngineSession<TUser> {
  sub: string
  user: TUser
}

export interface FromEngineOptions<TCtx extends AuthContext> extends OriginPolicy {
  /**
   * What the engine and the stores get as their context. Pass `{ logger }` at least: without it the engine
   * cannot log that it has revoked every session of a user who may no longer sign in.
   */
  context?: (event: GuardEvent) => TCtx
}

/**
 * The user row loaded on every request, so a revoke or a demotion applies at once. Takes a function
 * because the engine throws on a missing secret, and a handler module must survive its import.
 *
 * A host that maps errors with `createError` gets its own error thrown, not a refusal.
 */
export const fromEngine = <TUser, TCtx extends AuthContext = AuthContext>(
  getEngine: () => SessionEngine<TUser, TCtx>,
  options: FromEngineOptions<TCtx>,
): SessionSource<EngineSession<TUser>> => {
  const { context, ...policy } = options

  return {
    read: async (event) => {
      const engine = getEngine()

      // Before `authenticate`, which may revoke every session of the user: a foreign page must not reach it.
      if (checkTokenFromCookie(event.headers, engine.cookies.accessName)) {
        const outcome = checkRequestOrigin({ headers: event.headers, ...policy })

        if (outcome !== 'ok') {
          return {
            refusal: new AuthError({ message: 'Request origin refused', code: 'FORBIDDEN', status: 403 }),
            reason: outcome,
          }
        }
      }

      try {
        const { payload, user } = await engine.authenticate(event.headers, context?.(event))

        return { session: { sub: payload.sub, user } }
      } catch (error) {
        if (error instanceof AuthError && error.status < 500) {
          return { refusal: error, reason: error.code.toLowerCase() }
        }

        throw error
      }
    },
  }
}
