import type { AuthEngineConfig } from '../auth-config.js'
import type { AuthEngine } from '../auth-engine.js'
import { createAuthEngine } from '../auth-engine.js'
import { AuthError } from '../errors.js'
import type { CookieOptions } from '../http/cookies.js'
import type { OriginPolicy } from '../http/request-origin.js'
import { checkRequestOrigin } from '../http/request-origin.js'
import { assertBaseUrl, assertSecretPair, defaultRolesOf } from '../magic-link/config.js'
import type { MagicLinkEmailKind } from '../magic-link/email.js'
import type { Permissions } from '../permissions.js'
import type { AuthContext, AuthLogger, AuthUser, MagicTokenStore, RateLimiter, SessionStore } from '../ports.js'
import { createResponseHeaders } from './cors-headers.js'
import type { EngineSession } from './engine-source.js'
import { fromEngine } from './engine-source.js'
import type { Guard, GuardAccess, GuardDecision, GuardOptions, WithTable } from './guard.js'
import { createGuard } from './guard.js'
import { createAuthHandlers, defaultErrorResponse } from './handler.js'
import type { SessionSource } from './session-source.js'
import type { LambdaEvent, LambdaResult } from './types.js'

const DEFAULT_BASE_PATH = '/api/v1/auth'

export interface AuthStorage {
  magicTokens: MagicTokenStore
  sessions: SessionStore
  rateLimiter: RateLimiter
}

export interface SendMagicLinkInput {
  email: string
  /** The complete link to put in the email. */
  url: string
  kind: MagicLinkEmailKind
  expiresInMin: number
}

export interface DefaultMe {
  id: string
  email: string
  roles: string[]
}

type EngineConfig<TUser extends AuthUser, TMe> = AuthEngineConfig<TUser, TMe, AuthContext>

/** The optional engine settings that pass through unchanged. */
type EngineOptions<TUser extends AuthUser, TMe> = Pick<
  EngineConfig<TUser, TMe>,
  | 'google'
  | 'hasAccess'
  | 'minResponseMs'
  | 'notInvitedMessage'
  | 'onSignIn'
  | 'rateLimits'
  | 'rolesOf'
  | 'uninvitedRequest'
>

export interface AuthConfig<TUser extends AuthUser, TMe = DefaultMe, TRequest = never> extends EngineOptions<
  TUser,
  TMe
> {
  /** Names this app in its tokens (issuer and audience), so another app's token never opens it. */
  appId: string
  /** Where the SPA lives. The emailed link points here and requests from this origin are trusted. */
  baseUrl: string | undefined
  /** At least 32 chars each, and different. `undefined` is accepted so that `process.env` fits as is. */
  secrets: { access: string | undefined; refresh: string | undefined }
  users: EngineConfig<TUser, TMe>['users']
  storage: AuthStorage
  /** Throw when the email was not sent: the link is then invalidated. */
  sendMagicLink: (input: SendMagicLinkInput) => Promise<void>
  /** The proxies you run in front of API Gateway; the rate limits key on the client IP. See the readme. */
  trustedProxyHops: number
  /** Where the auth routes are mounted (default `/api/v1/auth`). The refresh cookie is sent only there. */
  basePath?: string
  /** Other hostnames that serve this same app and API. A UI on another origin than the API stays refused. */
  trustedOrigins?: readonly string[]
  /** Turns on `can` in `protect`. The roles come from `rolesOf`, or from `user.roles` without it. */
  permissions?: WithTable<TRequest, Permissions<TRequest>>
  /** What `GET me` answers with (default `{ id, email, roles }`). */
  toMe?: (user: TUser) => TMe
  magicLink?: Omit<EngineConfig<TUser, TMe>['magicLink'], 'baseUrl'>
  jwt?: Partial<Omit<EngineConfig<TUser, TMe>['jwt'], 'accessSecret' | 'refreshSecret'>>
  cookies?: Omit<CookieOptions, 'refreshPath'>
  /** Default: the console, which a Lambda writes to CloudWatch. Gets whole errors of your stores and mailer. */
  logger?: AuthLogger
  /** Every outcome of `protect`, for metrics. `event` holds the session cookie: never log it whole. */
  onDecision?: (decision: GuardDecision<EngineSession<TUser>>) => void
}

const ROUTE_NAMES = [
  'requestMagicLink',
  'verifyMagicLink',
  'refresh',
  'logout',
  'me',
  'googleStart',
  'googleCallback',
] as const

type RouteName = (typeof ROUTE_NAMES)[number]
type AuthHandler = (event: LambdaEvent) => Promise<LambdaResult>

// Google sends the browser to the callback from its own site; the state cookie protects that route.
const NAVIGATION_ROUTES: ReadonlySet<RouteName> = new Set<RouteName>(['googleStart', 'googleCallback'])

export interface Auth<TUser extends AuthUser, TMe, TRequest = never> {
  /** One Lambda handler per auth route. The Google ones answer 404 without a `google` config. */
  handlers: Record<RouteName, AuthHandler>
  /** Wraps a handler so that it runs only for a signed-in user, freshly loaded from `users`. */
  protect: Guard<EngineSession<TUser>, LambdaResult, TRequest>
  /** The engine, for server code: `auth.api.sendInviteLink(…)`. Throws when the config is invalid. */
  readonly api: AuthEngine<TUser, TMe, AuthContext>
}

const responseHeaders = createResponseHeaders(() => {
  return { 'Content-Type': 'application/json' }
})

const errorResponse = (error: unknown): LambdaResult => {
  const { statusCode, body } = defaultErrorResponse(error)

  return { statusCode, headers: responseHeaders(), body: JSON.stringify(body) }
}

const createDefaultToMe = <TUser extends AuthUser>(rolesOf: (user: TUser) => string[]) => {
  return (user: TUser): DefaultMe => {
    return { id: String(user.id), email: user.email, roles: rolesOf(user) }
  }
}

const toEngineConfig = <TUser extends AuthUser, TMe>(
  config: Omit<AuthConfig<TUser, TMe>, 'permissions'>,
  logger: AuthLogger,
): EngineConfig<TUser, TMe> => {
  const { appId, baseUrl, secrets, storage, sendMagicLink } = config

  // Checked here first, so the message names the key of this config and not the engine's.
  if (!appId) throw new Error('auth: appId is required')

  assertSecretPair({ access: 'secrets.access', refresh: 'secrets.refresh' }, secrets.access, secrets.refresh)
  assertBaseUrl('baseUrl', baseUrl)

  return {
    ...config,
    magicTokens: storage.magicTokens,
    sessions: storage.sessions,
    rateLimiter: storage.rateLimiter,
    jwt: {
      ...config.jwt,
      // Never empty: the token check skips an empty issuer or audience.
      issuer: config.jwt?.issuer || appId,
      audience: config.jwt?.audience || appId,
      accessSecret: secrets.access!,
      refreshSecret: secrets.refresh!,
    },
    magicLink: { ...config.magicLink, baseUrl: baseUrl! },
    cookies: { ...config.cookies, refreshPath: config.basePath ?? DEFAULT_BASE_PATH },
    // Without `toMe`, `TMe` is its default, `DefaultMe`.
    toMe: config.toMe ?? (createDefaultToMe(config.rolesOf ?? defaultRolesOf) as unknown as (user: TUser) => TMe),
    // `sendMagicLink` renders and sends in one step. The engine treats a throwing renderer like a
    // throwing mailer, so it runs here and nothing is left for the mailer.
    renderEmail: async ({ to, link, expMin, kind }) => {
      try {
        await sendMagicLink({ email: to, url: link, kind, expiresInMin: expMin })
      } catch (error) {
        // The caller always gets a success and the engine logs only the error name, so the cause is kept here.
        logger.error('sendMagicLink failed', { error })

        throw error
      }

      return { to, subject: '', text: '', html: '' }
    },
    mailer: { send: async () => {} },
  }
}

/**
 * The whole server side of auth from one config: the routes, the handler guard and the engine.
 *
 * Nothing is checked or built until the first request, so a missing secret fails auth requests with a
 * logged error and never the import of a module.
 */
export const createAuth = <TUser extends AuthUser, TMe = DefaultMe, TRequest = never>(
  config: AuthConfig<TUser, TMe, TRequest>,
): Auth<TUser, TMe, TRequest> => {
  const { permissions, rolesOf = defaultRolesOf } = config
  const logger = config.logger ?? globalThis.console
  const ctx: AuthContext = { logger }

  const build = () => {
    const engine = createAuthEngine<TUser, TMe>(toEngineConfig(config, logger))

    const policy: OriginPolicy = {
      trustedOrigins: [new URL(config.baseUrl!).origin, ...(config.trustedOrigins ?? [])],
    }

    const handlers: Partial<Record<RouteName, AuthHandler>> = createAuthHandlers(engine, {
      corsHeaders: responseHeaders,
      clientIp: { trustedProxyHops: config.trustedProxyHops },
      context: () => {
        return ctx
      },
      onError: (error) => {
        // A refused sign-in is an expected outcome.
        if (error instanceof AuthError && error.status < 500) return

        logger.error('Auth route failed', { error })
      },
    })

    const source: SessionSource<EngineSession<TUser>> = fromEngine(
      () => {
        return engine
      },
      {
        ...policy,
        context: () => {
          return ctx
        },
      },
    )

    return { engine, policy, handlers, source }
  }

  let built: ReturnType<typeof build> | undefined

  // A failed build is not kept, so the next request reports it again.
  const resolve = () => {
    built ??= build()

    return built
  }

  const toHandler = (route: RouteName): AuthHandler => {
    return async (event) => {
      try {
        const { policy, handlers } = resolve()
        const handler = handlers[route]

        if (!handler) throw new AuthError({ message: 'Not found', code: 'NOT_FOUND', status: 404 })

        const origin = NAVIGATION_ROUTES.has(route) ? 'ok' : checkRequestOrigin({ headers: event.headers, ...policy })

        if (origin !== 'ok') {
          logger.warn('Auth route refused the request origin', { data: { route, reason: origin } })

          throw new AuthError({ message: 'Request origin refused', code: 'FORBIDDEN', status: 403 })
        }

        return await handler(event)
      } catch (error) {
        if (!(error instanceof AuthError)) logger.error('Auth is not configured', { error })

        return errorResponse(error)
      }
    }
  }

  const access: GuardAccess<EngineSession<TUser>, TRequest> | undefined = permissions && {
    permissions,
    rolesOf: ({ user }) => {
      return rolesOf(user)
    },
  }

  return {
    handlers: Object.fromEntries(
      ROUTE_NAMES.map((route) => {
        return [route, toHandler(route)]
      }),
    ) as Record<RouteName, AuthHandler>,

    protect: createGuard<EngineSession<TUser>, LambdaResult, TRequest>({
      source: {
        read: (event) => {
          return resolve().source.read(event)
        },
      },
      // TypeScript cannot resolve `WithTable` for a type parameter.
      access: access as GuardOptions<EngineSession<TUser>, LambdaResult, TRequest>['access'],
      // The source has just loaded the user.
      loadFresh: async (session) => {
        return session
      },
      onDenied: errorResponse,
      onDecision: config.onDecision,
    }),

    get api() {
      return resolve().engine
    },
  }
}
