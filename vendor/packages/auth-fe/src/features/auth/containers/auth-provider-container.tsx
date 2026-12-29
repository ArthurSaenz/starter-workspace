import { AuthContext } from '../../../lib/auth-context.js'
import type { AuthClient, AuthProviderContainerProps } from '../types.js'

/** Gives the auth containers their client. `auth.useSession` works without it. */
export const AuthProviderContainer = <TUser,>(props: AuthProviderContainerProps<TUser>) => {
  const { client, children } = props

  return <AuthContext value={client as AuthClient<unknown>}>{children}</AuthContext>
}
