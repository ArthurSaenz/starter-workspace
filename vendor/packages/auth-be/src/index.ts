export type { AuthEngineConfig } from './auth-config.js'
export { createAuthEngine } from './auth-engine.js'
export type { AuthEngine } from './auth-engine.js'
export { createE2eLogin, parseAllowedEmails, safeSecretEqual } from './e2e-login.js'
export type { E2eLoginConfig, E2eLoginInput } from './e2e-login.js'
export { AuthError, defaultCreateAuthError } from './errors.js'
export type { AuthErrorCode, AuthErrorInit, CreateAuthError } from './errors.js'
export type { GoogleIdentity, GoogleSignInConfig, GoogleSignInError } from './google/config.js'
export type {
  GoogleCallbackInput,
  GoogleCallbackResult,
  GoogleSignIn,
  GoogleStartResult,
} from './google/google-sign-in.js'
export {
  ACCESS_COOKIE_NAME,
  buildAccessCookie,
  buildClearCookies,
  buildRefreshCookie,
  extractAccessToken,
  extractRefreshToken,
  parseCookieHeader,
  REFRESH_COOKIE_NAME,
  resolveCookieOptions,
} from './http/cookies.js'
export type { CookieOptions, ResolvedCookieOptions } from './http/cookies.js'
export { readHeader } from './http/headers.js'
export type { HeaderBag } from './http/headers.js'
export { sanitizeRedirectUrl } from './http/redirect.js'
export { checkRequestOrigin } from './http/request-origin.js'
export type { OriginPolicy, RequestOriginInput, RequestOriginOutcome } from './http/request-origin.js'
export { createAuth } from './lambda/auth.js'
export type { Auth, AuthConfig, AuthStorage, DefaultMe, SendMagicLinkInput } from './lambda/auth.js'
export { extractSourceIp, extractUserAgent } from './lambda/client-ip.js'
export type { ClientIpOptions } from './lambda/client-ip.js'
export { fromEngine } from './lambda/engine-source.js'
export type { EngineSession, FromEngineOptions, SessionEngine } from './lambda/engine-source.js'
export { createGatewayAuthorizer, GATEWAY_UNAUTHORIZED_MESSAGE } from './lambda/gateway-authorizer.js'
export type {
  GatewayAuthorizerDecision,
  GatewayAuthorizerEvent,
  GatewayAuthorizerOptions,
  GatewayAuthorizerResult,
  GatewayRequest,
  GatewayVerdict,
} from './lambda/gateway-authorizer.js'
export { fromGateway } from './lambda/gateway-context.js'
export type { FromGatewayOptions, GatewaySession } from './lambda/gateway-context.js'
export { createGuard } from './lambda/guard.js'
export type { Guard, GuardAccess, GuardDecision, GuardedHandler, GuardOptions, GuardRules } from './lambda/guard.js'
export { createAuthHandlers, toLambdaHandler } from './lambda/handler.js'
export type { AuthHandlersOptions, ToLambdaHandlerOptions } from './lambda/handler.js'
export { createAuthRoutes } from './lambda/routes.js'
export type { AuthRoutesOptions } from './lambda/routes.js'
export type { GuardEvent, SessionRead, SessionSource } from './lambda/session-source.js'
export type { AuthRoute, LambdaEvent, LambdaResult } from './lambda/types.js'
export { DEFAULT_INVITE_TOKEN_TTL_MIN, DEFAULT_MAGIC_TOKEN_TTL_MIN } from './magic-link/config.js'
export type { RequestMagicLinkInput, VerifyMagicLinkInput, VerifyMagicLinkResult } from './magic-link/config.js'
export { buildMagicLinkUrl, formatExpiry, renderMagicLinkEmail } from './magic-link/email.js'
export type {
  MagicLinkEmailInput,
  MagicLinkEmailKind,
  MagicLinkEmailText,
  RenderMagicLinkEmail,
} from './magic-link/email.js'
export type { RequestValidationInput } from './magic-link/validation.js'
export type {
  AuthContext,
  AuthLogger,
  AuthUser,
  MagicLinkEmail,
  MagicTokenStore,
  Mailer,
  NewMagicToken,
  NewSession,
  RateLimiter,
  SessionStore,
  StoredMagicToken,
  StoredSession,
  UserStore,
} from './ports.js'
export type { RateLimitConfig } from './rate-limit.js'
export type { AccessOnlyPair, RefreshResult, RefreshSessionInput, RequestMeta, TokenPair } from './session/types.js'
export { verifySession } from './session/verify-session.js'
export type { VerifySessionOptions } from './session/verify-session.js'
export {
  DEFAULT_ACCESS_TTL_SEC,
  DEFAULT_REFRESH_GRACE_SEC,
  DEFAULT_REFRESH_TTL_SEC,
  generateRawToken,
  hashToken,
  MIN_SECRET_LENGTH,
  signAccessToken,
  signRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
} from './tokens.js'
export type { AccessTokenPayload, AuthMethod, JwtIdentity, RefreshTokenPayload, SignedToken } from './tokens.js'
