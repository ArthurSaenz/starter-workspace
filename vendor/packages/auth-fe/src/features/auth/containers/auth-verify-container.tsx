import { useEffect, useState } from 'react'

import { useAuthClient } from '../../../lib/auth-context.js'
import { useLatest } from '../../../lib/use-latest.js'
import { safeRedirect } from '../services/libs.js'
import type { AuthVerifyContainerProps, AuthVerifyRenderProps } from '../types.js'

export const AuthVerifyContainer = (props: AuthVerifyContainerProps) => {
  const { token, redirectTo, onVerified, render } = props

  const { client } = useAuthClient()

  const [state, setState] = useState<AuthVerifyRenderProps>({ status: 'idle', error: null })

  const onVerifiedRef = useLatest(onVerified)

  useEffect(() => {
    let cancelled = false

    const run = async () => {
      if (!token) {
        setState({ status: 'error', error: null })

        return
      }

      setState({ status: 'loading', error: null })

      const { data, error } = await client.verifyMagicLink({ token })

      if (cancelled) return

      if (error) {
        setState({ status: 'error', error })

        return
      }

      onVerifiedRef.current(safeRedirect(data.redirectTo ?? redirectTo))
    }

    void run()

    return () => {
      cancelled = true
    }
  }, [token, redirectTo, client, onVerifiedRef])

  return render(state)
}
