export { AuthFormContainer } from './containers/auth-form-container.js'
export { AuthProviderContainer as AuthProvider } from './containers/auth-provider-container.js'
export { AuthVerifyContainer } from './containers/auth-verify-container.js'
export { RequireAuthContainer } from './containers/require-auth-container.js'
export { UserMenuContainer } from './containers/user-menu-container.js'
export { parseAuthRedirectError, safeRedirect } from './services/libs.js'
export { createAuthClient } from './services/main.js'
export type {
  AuthClient,
  AuthClientError,
  AuthClientOptions,
  AuthErrorCode,
  AuthFormContainerProps,
  AuthFormRenderProps,
  AuthPaths,
  AuthProviderContainerProps as AuthProviderProps,
  AuthRedirectError,
  AuthResult,
  AuthSession,
  AuthStatus,
  AuthVerifyContainerProps,
  AuthVerifyRenderProps,
  MagicLinkInput,
  RefreshOutcome,
  RequireAuthContainerProps,
  SessionRenderProps,
  UserMenuContainerProps,
} from './types.js'
