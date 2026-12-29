import { extractAccessToken, resolveCookieOptions } from '../http/cookies.js'
import type { HeaderBag } from '../http/headers.js'
import type { OriginPolicy } from '../http/request-origin.js'
import { checkRequestOrigin, checkTokenFromCookie } from '../http/request-origin.js'
import type { AccessTokenPayload, JwtIdentity } from '../tokens.js'
import { MIN_SECRET_LENGTH, verifyAccessToken } from '../tokens.js'
import type { GatewaySession } from './gateway-context.js'
import { encodeRoles, toRoleList } from './gateway-context.js'

/** API Gateway turns exactly this message into a 401; any other thrown message becomes a 500. */
export const GATEWAY_UNAUTHORIZED_MESSAGE = 'Unauthorized'

/** The slice of a REST API `REQUEST` authorizer event it reads. */
export interface GatewayAuthorizerEvent {
  headers?: HeaderBag
  methodArn: string
  httpMethod: string
}

export type GatewayVerdict =
  /** `roles` are the ones the handlers will see: drop here what a restricted session must not use. */
  | { effect: 'allow'; roles: readonly string[] }
  | { effect: 'deny'; reason: string }
  | { effect: 'unauthorized'; reason: string }

export interface GatewayRequest {
  method: string
  methodArn: string
}

/** Never carries the token. `session.sub` may be personal data: hash it before you log it. */
export interface GatewayAuthorizerDecision extends GatewayRequest {
  outcome: 'allow' | 'deny' | 'unauthorized'
  /** `cookie` or `bearer` on an allow. */
  reason: string
  session?: GatewaySession
}

export interface GatewayAuthorizerOptions extends JwtIdentity, OriginPolicy {
  /** A missing or short one refuses every request instead of failing the deploy. */
  accessSecret: string | undefined
  accessCookieName?: string
  /** Default: allow every verified session with its own roles. */
  authorize?: (input: GatewayRequest & { session: GatewaySession }) => GatewayVerdict
  /** Extra scalars for the handlers. `roles` and `principalId` belong to the package and are ignored here. */
  context?: (session: GatewaySession) => Record<string, string | number | boolean>
  onDecision?: (decision: GatewayAuthorizerDecision) => void
}

/** Structurally an `APIGatewayAuthorizerResult`. */
export interface GatewayAuthorizerResult {
  principalId: string
  policyDocument: {
    Version: string
    Statement: { Action: string; Effect: 'Allow' | 'Deny'; Resource: string }[]
  }
  context?: Record<string, string | number | boolean>
}

const allowOwnRoles = ({ session }: { session: GatewaySession }): GatewayVerdict => {
  return { effect: 'allow', roles: session.roles }
}

const readTokenReason = (error: unknown): string => {
  const cause = (error as { cause?: unknown }).cause

  return cause instanceof Error && cause.name === 'TokenExpiredError' ? 'token_expired' : 'token_invalid'
}

const buildPolicy = (principalId: string, effect: 'Allow' | 'Deny', methodArn: string): GatewayAuthorizerResult => {
  return {
    principalId,
    policyDocument: {
      Version: '2012-10-17',
      Statement: [{ Action: 'execute-api:Invoke', Effect: effect, Resource: methodArn }],
    },
  }
}

/**
 * The optional first layer for several services behind one REST API: a `REQUEST` authorizer that refuses
 * early and hands the identity to `fromGateway`. The handlers still need their own guard.
 *
 * The policy names the one method that was called, so set `AuthorizerResultTtlInSeconds: 0`: a cached
 * policy would answer for other methods too.
 */
export const createGatewayAuthorizer = (options: GatewayAuthorizerOptions) => {
  const { accessSecret, onDecision, authorize = allowOwnRoles } = options
  const accessCookieName = options.accessCookieName ?? resolveCookieOptions().accessName

  return (event: GatewayAuthorizerEvent): GatewayAuthorizerResult => {
    const { headers, methodArn } = event
    const request: GatewayRequest = { method: event.httpMethod, methodArn }

    const unauthorized = (reason: string, session?: GatewaySession): Error => {
      onDecision?.({ ...request, outcome: 'unauthorized', reason, ...(session ? { session } : {}) })

      return new Error(GATEWAY_UNAUTHORIZED_MESSAGE)
    }

    const deny = (reason: string, session: GatewaySession): GatewayAuthorizerResult => {
      onDecision?.({ ...request, outcome: 'deny', reason, session })

      return buildPolicy(session.sub, 'Deny', methodArn)
    }

    if (!accessSecret || accessSecret.length < MIN_SECRET_LENGTH) throw unauthorized('not_configured')

    const token = extractAccessToken(headers, accessCookieName)

    if (!token) throw unauthorized('no_token')

    let payload: AccessTokenPayload

    try {
      payload = verifyAccessToken(token, accessSecret, options)
    } catch (error) {
      throw unauthorized(readTokenReason(error))
    }

    const session: GatewaySession = { sub: payload.sub, roles: toRoleList(payload.roles) }
    const verdict = authorize({ ...request, session })

    if (verdict.effect === 'unauthorized') throw unauthorized(verdict.reason, session)

    const isFromCookie = checkTokenFromCookie(headers, accessCookieName)

    if (isFromCookie) {
      const origin = checkRequestOrigin({ ...options, headers })

      if (origin !== 'ok') return deny(origin, session)
    }

    // Not `=== 'deny'`: a verdict that untyped code misspelled must not pass.
    if (verdict.effect !== 'allow') return deny(verdict.reason, session)

    const allowed: GatewaySession = { sub: session.sub, roles: toRoleList(verdict.roles) }

    onDecision?.({ ...request, outcome: 'allow', reason: isFromCookie ? 'cookie' : 'bearer', session: allowed })

    const context = Object.entries(options.context?.(allowed) ?? {}).filter(([key]) => {
      return key !== 'principalId'
    })

    return {
      ...buildPolicy(allowed.sub, 'Allow', methodArn),
      context: { ...Object.fromEntries(context), roles: encodeRoles(allowed.roles) },
    }
  }
}
