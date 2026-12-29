import { useEffect } from 'react'

import { useAuthClient, useStoreSession } from '../../../lib/auth-context.js'
import { useLatest } from '../../../lib/use-latest.js'
import { useSignOut } from '../../../lib/use-sign-out.js'
import type { RequireAuthContainerProps } from '../types.js'

export const RequireAuthContainer = <TUser,>(props: RequireAuthContainerProps<TUser>) => {
  const { onUnauthenticated, onSignedOut, fallback, hasAccess, renderDenied, children } = props

  const { store } = useAuthClient<TUser>()

  const { status, user } = useStoreSession(store)

  const onUnauthenticatedRef = useLatest(onUnauthenticated)

  const onSignOut = useSignOut(onSignedOut)

  useEffect(() => {
    if (status === 'unauthenticated') onUnauthenticatedRef.current()
  }, [status, onUnauthenticatedRef])

  if (status === 'authenticated' && user) {
    // A signed-in user the host does not allow never mounts the protected tree.
    if (hasAccess && !hasAccess(user)) {
      return <>{renderDenied?.({ user, onSignOut })}</>
    }

    return <>{children}</>
  }

  return <>{fallback}</>
}
