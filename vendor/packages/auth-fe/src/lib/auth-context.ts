import { createContext, useContext, useEffect, useSyncExternalStore } from 'react'

import type { AuthClient, AuthFormState, AuthSession, SessionStore } from './auth-types.js'

export const AuthContext = createContext<AuthClient<unknown> | null>(null)

// Beside the client and not on it, so a host's editor suggests only the public methods.
interface ClientInternals {
  store: SessionStore<unknown>
  hasGoogle: boolean
}

const internalsByClient = new WeakMap<object, ClientInternals>()

export const setClientInternals = <TUser>(
  client: AuthClient<TUser>,
  internals: { store: SessionStore<TUser>; hasGoogle: boolean },
): void => {
  internalsByClient.set(client, internals as ClientInternals)
}

export const getClientInternals = (client: object): ClientInternals | undefined => {
  return internalsByClient.get(client)
}

/** The client `AuthProvider` was given, with the parts only the containers use. */
export const useAuthClient = <TUser>() => {
  const client = useContext(AuthContext)

  if (!client) throw new Error('auth containers must be used inside <AuthProvider client={auth}>')

  const internals = getClientInternals(client)

  if (!internals) throw new Error('<AuthProvider client> must come from createAuthClient')

  return {
    client: client as AuthClient<TUser>,
    store: internals.store as SessionStore<TUser>,
    hasGoogle: internals.hasGoogle,
  }
}

/** The session of `store`; the first reader of an unresolved one loads it. */
export const useStoreSession = <TUser>(store: SessionStore<TUser>): AuthSession<TUser> => {
  // The server snapshot is the same read: during SSR it is the initial session.
  const session = useSyncExternalStore(store.subscribe, store.getSession, store.getSession)

  useEffect(() => {
    if (session.status === 'unknown') void store.loadSession()
  }, [session.status, store])

  return session
}

export const useStoreForm = (store: SessionStore<unknown>): AuthFormState => {
  return useSyncExternalStore(store.subscribe, store.getForm, store.getForm)
}
