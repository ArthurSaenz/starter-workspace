import { describe, expect, it } from 'vitest'

import {
  findCorsViolations,
  findNonHttpEventsWithAuthorizer,
  findStalePublicRoutes,
  findUnprotectedRoutes,
  listHttpRoutes,
  routeKey,
} from '../route-coverage.js'

const ORIGIN = 'https://admin.example.com'
const authorizer = { type: 'CUSTOM' }

const manifest = {
  functions: {
    health: { handler: 'dist/controllers/health.handler', events: [{ http: { path: 'health', method: 'GET' } }] },
    orders: {
      handler: 'dist/controllers/orders.handler',
      events: [
        { http: { path: 'orders', method: 'get', authorizer, cors: { origins: ORIGIN } } },
        { http: { path: 'orders', method: 'post', authorizer, cors: { origins: [ORIGIN] } } },
        { schedule: 'rate(1 day)' },
      ],
    },
    open: { handler: 'dist/controllers/open.handler', events: [{ http: { path: 'open', method: 'post' } }] },
    task: { events: [{ sqs: { arn: 'x', authorizer } }] },
    bare: {},
    odd: { events: [{ http: {} }] },
  },
}

const keys = (routes: ReturnType<typeof listHttpRoutes>): string[] => {
  return routes.map(routeKey)
}

describe('route coverage', () => {
  it('lists the http routes with their source file', () => {
    expect(listHttpRoutes({})).toEqual([])
    expect(keys(listHttpRoutes(manifest))).toEqual(['get health', 'get orders', 'post orders', 'post open', ' '])

    expect(listHttpRoutes(manifest)[1]).toEqual({
      functionName: 'orders',
      handler: 'dist/controllers/orders.handler',
      handlerFile: 'src/controllers/orders.ts',
      method: 'get',
      path: 'orders',
      authorizer,
      cors: { origins: ORIGIN },
    })
  })

  it('finds a route that is neither protected nor public', () => {
    expect(keys(findUnprotectedRoutes(manifest, { 'get health': 'probe', ' ': 'odd' }))).toEqual(['post open'])
  })

  it('takes the host rule for what protected means', () => {
    const unprotected = findUnprotectedRoutes(manifest, {}, (route) => {
      return route.path !== 'orders'
    })

    expect(keys(unprotected)).toEqual(['get orders', 'post orders'])
  })

  it('does not take an Object.prototype key for a public route', () => {
    const odd = { functions: { f: { events: [{ http: { method: '', path: '' } }] } } }

    expect(findUnprotectedRoutes(odd, {})).toHaveLength(1)
  })

  it('finds a public entry with no route', () => {
    expect(findStalePublicRoutes(manifest, { 'get health': 'probe', 'get gone': 'renamed' })).toEqual(['get gone'])
  })

  it('finds a protected route with other origins', () => {
    expect(findCorsViolations(manifest, ORIGIN)).toEqual([])
    expect(keys(findCorsViolations(manifest, 'https://other.example'))).toEqual(['get orders', 'post orders'])

    const withCors = (cors: unknown) => {
      return { functions: { f: { events: [{ http: { method: 'get', path: 'p', authorizer, cors } }] } } }
    }

    expect(findCorsViolations(withCors(undefined), ORIGIN)).toHaveLength(1)
    expect(findCorsViolations(withCors({ origins: [ORIGIN, '*'] }), ORIGIN)).toHaveLength(1)
    expect(findCorsViolations(withCors({ origins: [] }), ORIGIN)).toHaveLength(1)
  })

  it('finds an authorizer on an event API Gateway never sees', () => {
    expect(findNonHttpEventsWithAuthorizer({})).toEqual([])
    expect(findNonHttpEventsWithAuthorizer(manifest)).toEqual(['task'])
  })
})
