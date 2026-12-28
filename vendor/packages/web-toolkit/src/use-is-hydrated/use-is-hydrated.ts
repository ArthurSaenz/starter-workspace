import { useSyncExternalStore } from 'react'

const unsubscribe = () => {}

const subscribe = () => {
  return unsubscribe
}

const getSnapshot = () => {
  return true
}

const getServerSnapshot = () => {
  return false
}

/**
 * `false` on the server and in the render that hydrates its HTML, `true` right after it; a client-only mount gets
 * `true` from its first render. Gate on it whatever the prerendered HTML cannot know (the viewport, the URL query, data
 * that may load before hydration): a first client render that differs makes React drop the server HTML (error #418).
 *
 * @see https://react.dev/reference/react/useSyncExternalStore#adding-support-for-server-rendering
 * @example
 *     const title = useIsHydrated() && search.title ? search.title : DEFAULT_TITLE
 */
export const useIsHydrated = (): boolean => {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}
