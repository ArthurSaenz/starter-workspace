import type { ResolvedCookieOptions } from '../http/cookies.js'
import type { TokenPair } from '../session/types.js'

/** What `createAuth` returns, or `{ api: engine }` for a `createMagicLinkAuth` engine. */
export interface SignInAsAuth<TUser> {
  readonly api: {
    cookies: Pick<ResolvedCookieOptions, 'accessName' | 'refreshName'>
    issueSession: (user: TUser) => Promise<TokenPair>
  }
}

/**
 * Opens a real session for `user` without the email. The user must also be in the `users` store:
 * `protect` loads the row again on every request.
 */
export const signInAs = async <TUser>(
  auth: SignInAsAuth<TUser>,
  user: NoInfer<TUser>,
): Promise<{ headers: { cookie: string } }> => {
  const { cookies, issueSession } = auth.api
  const { accessToken, refreshToken } = await issueSession(user)

  return {
    headers: { cookie: `${cookies.accessName}=${accessToken}; ${cookies.refreshName}=${refreshToken}` },
  }
}
