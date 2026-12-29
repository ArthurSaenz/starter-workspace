import type { AuthClientError, AuthResult } from './auth-types.js'

export const ok = <T>(data: T): AuthResult<T> => {
  return { data, error: null }
}

export const fail = (error: AuthClientError): { data: null; error: AuthClientError } => {
  return { data: null, error }
}
