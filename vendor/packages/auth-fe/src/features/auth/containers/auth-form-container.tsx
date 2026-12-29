import { useEffect } from 'react'

import { useAuthClient, useStoreForm, useStoreSession } from '../../../lib/auth-context.js'
import { useLatest } from '../../../lib/use-latest.js'
import { parseAuthRedirectError, safeRedirect } from '../services/libs.js'
import type { AuthFormContainerProps } from '../types.js'

export const AuthFormContainer = (props: AuthFormContainerProps) => {
  const { redirectTo, onAuthenticated, authError, render } = props

  const { client, store, hasGoogle } = useAuthClient()

  const { status } = useStoreSession(store)

  const form = useStoreForm(store)

  const onAuthenticatedRef = useLatest(onAuthenticated)

  // Hand an already-authenticated visitor back to the host.
  useEffect(() => {
    if (status === 'authenticated') onAuthenticatedRef.current(safeRedirect(redirectTo))
  }, [status, redirectTo, onAuthenticatedRef])

  return render({
    status,
    loading: form.loading,
    sentToEmail: form.sentToEmail,
    error: form.error,
    onSubmit: (values) => {
      return client.signIn.magicLink({ email: values.email, redirectTo: safeRedirect(redirectTo) })
    },
    onUseDifferentEmail: store.resetSentEmail,
    google: hasGoogle
      ? {
          onStart: () => {
            client.signIn.google({ redirectTo })
          },
        }
      : null,
    authError: parseAuthRedirectError(authError),
  })
}
