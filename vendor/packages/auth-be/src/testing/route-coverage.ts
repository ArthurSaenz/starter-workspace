export interface HttpRoute {
  functionName: string
  /** `handler:` as written, e.g. `dist/controllers/get-order.handler`. */
  handler: string
  /** The TypeScript source of the handler, relative to the package root, e.g. `src/controllers/get-order.ts`. */
  handlerFile: string
  /** Lower case. */
  method: string
  path: string
  authorizer: unknown
  cors: unknown
}

/** `"<method> <path>"` (lower-case method, path as in the manifest) → why it needs no protection. */
export type PublicRouteList = Record<string, string>

interface ManifestHttpEvent {
  method?: unknown
  path?: unknown
  authorizer?: unknown
  cors?: unknown
}

/** `http` is `unknown` because an event of another kind has none. */
interface ManifestEvent {
  [kind: string]: unknown
  http?: unknown
}

/** A parsed `serverless.yml`; the host parses it, so this package needs no YAML dependency. */
export interface ServerlessManifest {
  functions?: Record<string, { handler?: string; events?: ManifestEvent[] }>
}

export const toHandlerFile = (handler: string): string => {
  const modulePath = handler.slice(0, handler.lastIndexOf('.'))

  return `${modulePath.replace(/^dist\//, 'src/')}.ts`
}

export const routeKey = (route: Pick<HttpRoute, 'method' | 'path'>): string => {
  return `${route.method.toLowerCase()} ${route.path}`
}

export const listHttpRoutes = (manifest: ServerlessManifest): HttpRoute[] => {
  return Object.entries(manifest.functions ?? {}).flatMap(([functionName, fn]) => {
    const handler = fn.handler ?? ''

    return (fn.events ?? []).flatMap((event) => {
      const http = event.http as ManifestHttpEvent | undefined

      if (!http) return []

      return [
        {
          functionName,
          handler,
          handlerFile: toHandlerFile(handler),
          method: String(http.method ?? '').toLowerCase(),
          path: String(http.path ?? ''),
          authorizer: http.authorizer,
          cors: http.cors,
        },
      ]
    })
  })
}

/** Every route that is neither protected nor on the public list. Protected means: it has an authorizer. */
export const findUnprotectedRoutes = (
  manifest: ServerlessManifest,
  publicRoutes: PublicRouteList,
  checkProtected: (route: HttpRoute) => boolean = (route) => {
    return Boolean(route.authorizer)
  },
): HttpRoute[] => {
  return listHttpRoutes(manifest).filter((route) => {
    return !Object.hasOwn(publicRoutes, routeKey(route)) && !checkProtected(route)
  })
}

/** Public-list entries that match no route: a renamed route must not leave a stale exemption behind. */
export const findStalePublicRoutes = (manifest: ServerlessManifest, publicRoutes: PublicRouteList): string[] => {
  const keys = new Set(listHttpRoutes(manifest).map(routeKey))

  return Object.keys(publicRoutes).filter((key) => {
    return !keys.has(key)
  })
}

/** Routes with an authorizer whose `cors.origins` is not exactly `expectedOrigin` (a string or a one-item list). */
export const findCorsViolations = (manifest: ServerlessManifest, expectedOrigin: string): HttpRoute[] => {
  return listHttpRoutes(manifest).filter((route) => {
    if (!route.authorizer) return false

    const origins = [(route.cors as { origins?: unknown } | undefined)?.origins].flat()

    return origins.length !== 1 || origins[0] !== expectedOrigin
  })
}

/** Functions with an authorizer on a non-`http` event (schedule, sqs, …), where API Gateway never calls it. */
export const findNonHttpEventsWithAuthorizer = (manifest: ServerlessManifest): string[] => {
  return Object.entries(manifest.functions ?? {}).flatMap(([functionName, fn]) => {
    return (fn.events ?? [])
      .filter((event) => {
        return !event.http && JSON.stringify(event).includes('"authorizer"')
      })
      .map(() => {
        return functionName
      })
  })
}
