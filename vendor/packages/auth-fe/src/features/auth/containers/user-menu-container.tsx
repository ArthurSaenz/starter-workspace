import { useAuthClient, useStoreSession } from '../../../lib/auth-context.js'
import { useSignOut } from '../../../lib/use-sign-out.js'
import type { UserMenuContainerProps } from '../types.js'

export const UserMenuContainer = <TUser,>(props: UserMenuContainerProps<TUser>) => {
  const { onSignedOut, render } = props

  const { store } = useAuthClient<TUser>()

  const { status, user } = useStoreSession(store)

  const onSignOut = useSignOut(onSignedOut)

  if (status !== 'authenticated' || !user) return null

  return render({ user, onSignOut })
}
