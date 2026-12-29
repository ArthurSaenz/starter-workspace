import { useAuthClient } from './auth-context.js'

/**
 * The `onSignOut` the session containers hand to the host's markup: ends the session, then awaits
 * the host's `onSignedOut`.
 *
 * @example
 *     const onSignOut = useSignOut(onSignedOut)
 */
export const useSignOut = (onSignedOut: () => void | Promise<void>) => {
  const { client } = useAuthClient()

  return async (): Promise<void> => {
    await client.signOut()
    await onSignedOut()
  }
}
