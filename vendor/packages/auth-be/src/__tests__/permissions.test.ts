import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { createPermissions } from '../permissions.js'

const permissions = createPermissions({
  operator: {},
  billing: { billing: ['read', 'write'] },
  support: { orders: ['read'] },
  auditor: { billing: ['read'], orders: ['read'] },
} as const)

/** What untyped code, or a token from another app, may pass. */
const checkUntyped = (roles: unknown, request: unknown): boolean => {
  return permissions.check(roles as string[], request as { billing: ['read'] })
}

describe('createPermissions', () => {
  it('grants what a role names and nothing else', () => {
    expect(permissions.check(['billing'], { billing: ['read'] })).toBe(true)
    expect(permissions.check(['auditor'], { billing: ['read'] })).toBe(true)
    expect(permissions.check(['auditor'], { billing: ['write'] })).toBe(false)
    expect(permissions.check(['support'], { billing: ['read'] })).toBe(false)
  })

  it('adds the roles of one user together', () => {
    expect(permissions.check(['operator', 'billing'], { billing: ['write'] })).toBe(true)
    expect(permissions.check(['billing', 'support'], { billing: ['write'], orders: ['read'] })).toBe(true)
  })

  it('needs every action of every resource', () => {
    expect(permissions.check(['auditor'], { billing: ['read', 'write'] })).toBe(false)
    expect(permissions.check(['billing'], { billing: ['read'], orders: ['read'] })).toBe(false)
    expect(permissions.check(['billing'], { orders: ['read'], billing: ['read'] })).toBe(false)
  })

  it.each([
    ['a role with an empty entry', ['operator']],
    ['an unknown role', ['admin']],
    ['a near miss', ['Billing', 'billing ']],
    ['a name from the prototype', ['constructor', '__proto__', 'toString']],
    ['no role', []],
    ['null', null],
    ['undefined', undefined],
    ['a string', 'billing'],
    ['a role that only reads like a name', [['billing']]],
    ['a role that has no string form', [Object.create(null)]],
  ])('refuses %s', (_name, roles) => {
    expect(checkUntyped(roles, { billing: ['read'] })).toBe(false)
  })

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['an empty request', {}],
    ['no action', { billing: [] }],
    ['a list with a hole', { billing: new Array(1) }],
    ['an undefined resource', { billing: undefined }],
    ['a string in place of the list', { billing: 'read' }],
    ['an unknown resource', { orderz: ['read'] }],
    ['an unknown action', { billing: ['raed'] }],
    ['a resource from the prototype', { constructor: ['name'] }],
    ['one good and one empty resource', { billing: ['read'], orders: [] }],
  ])('refuses a request for %s', (_name, request) => {
    expect(checkUntyped(['billing', 'support'], request)).toBe(false)
  })

  it('does not compile with a name the table does not have', () => {
    // @ts-expect-error a typo in the resource
    expect(permissions.check(['billing'], { biling: ['read'] })).toBe(false)
    // @ts-expect-error a typo in the action
    expect(permissions.check(['billing'], { billing: ['raed'] })).toBe(false)
    // @ts-expect-error an empty list asks for nothing
    expect(permissions.check(['billing'], { billing: [] })).toBe(false)
    // @ts-expect-error `write` belongs to another resource
    expect(permissions.check(['support'], { orders: ['write'] })).toBe(false)
  })

  it('imports nothing, so a browser bundle can take it', () => {
    const source = readFileSync(path.join(import.meta.dirname, '../permissions.ts'), 'utf8')

    expect(source).not.toMatch(/\bimport[ (]/)
    expect(source).not.toContain('require(')
    expect(source).not.toContain("from '")
  })
})
