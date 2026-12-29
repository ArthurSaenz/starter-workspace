import { setClientInternals, useStoreSession } from '../../../lib/auth-context.js'
import { createAuthFetch } from '../../../lib/auth-fetch.js'
import { createSessionStore } from '../../../lib/session-store.js'
import type { AuthClient, AuthClientOptions } from '../types.js'
import { DEFAULT_BASE_PATH, createAuthApi } from './api.js'
import { safeRedirect } from './libs.js'

/**
 * Everything the UI needs for auth, in one object. No method reads `this`, so each can be taken out.
 *
 * @example
 *     export const auth = createAuthClient<User>({ basePath: '/api/v1/auth' })
 *     export const { useSession } = auth
 */
export const createAuthClient = <TUser>(options: AuthClientOptions<TUser> = {}): AuthClient<TUser> => {
  const { google: hasGoogle = false, baseUrl = '', basePath = DEFAULT_BASE_PATH } = options

  // Wrapped (not captured) so a global `fetch` stubbed after creation is still the one called.
  const doFetch: typeof fetch =
    options.fetch ??
    ((input, init) => {
      // eslint-disable-next-line no-restricted-globals -- auth-fe is the transport itself; apps inject theirs via `options.fetch`
      return fetch(input, init)
    })

  const navigate =
    options.navigate ??
    ((url: string) => {
      // eslint-disable-next-line no-restricted-syntax -- full-page redirect to the API's OAuth start
      window.location.assign(url)
    })

  const api = createAuthApi(options, doFetch)
  const store = createSessionStore(api, { scope: `${baseUrl}${basePath}`, initialSession: options.initialSession })

  const client: AuthClient<TUser> = {
    signIn: {
      magicLink: store.sendMagicLink,
      google: (input = {}) => {
        if (!hasGoogle) throw new Error('auth: google is not enabled; pass `google: true` to createAuthClient')

        const target = safeRedirect(input.redirectTo)
        const query = target === '/' ? '' : `?redirectTo=${encodeURIComponent(target)}`

        navigate(`${api.googleStartUrl}${query}`)
      },
    },
    verifyMagicLink: ({ token }) => {
      return store.verifyMagicLink(token)
    },
    getSession: store.loadSession,
    peekSession: store.getSession,
    signOut: store.signOut,
    refreshSession: store.refreshSession,
    fetch: createAuthFetch({ doFetch, baseUrl, authUrls: api.authUrls, session: store }),
    expireSession: store.expireSession,
    useSession: () => {
      return useStoreSession(store)
    },
  }

  setClientInternals(client, { store, hasGoogle })

  return client
}
