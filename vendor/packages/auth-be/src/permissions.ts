/** Role → resource → actions. Write it `as const`: a wider type accepts any resource and any action. */
export type RoleTable = Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>

type ResourceOf<TTable extends RoleTable> = { [TRole in keyof TTable]: keyof TTable[TRole] }[keyof TTable] & string

type ActionOf<TTable extends RoleTable, TResource extends string> = {
  [TRole in keyof TTable]: TResource extends keyof TTable[TRole] ? TTable[TRole][TResource][number] : never
}[keyof TTable]

/** `{ billing: ['read'] }`, limited to what the table names. */
export type PermissionRequest<TTable extends RoleTable> = {
  readonly [TResource in ResourceOf<TTable>]?: readonly [ActionOf<TTable, TResource>, ...ActionOf<TTable, TResource>[]]
}

export interface Permissions<TRequest> {
  /**
   * True when the roles together grant every action of the request. An unknown role grants nothing, and an
   * empty request is refused: a caller that asks for nothing has a mistake in its rule.
   */
  check: (roles: readonly string[] | null | undefined, request: TRequest) => boolean
}

/**
 * One table for the server and the UI. This file imports nothing, so that a browser bundle can take it
 * without the token code. In a UI the answer only hides things; the server decides.
 */
export const createPermissions = <const TTable extends RoleTable>(
  table: TTable,
): Permissions<PermissionRequest<TTable>> => {
  // Own keys only: a role named `constructor` must not find something on the prototype.
  const checkAction = (roles: readonly string[], resource: string, action: string): boolean => {
    return roles.some((role) => {
      const granted = typeof role === 'string' && Object.hasOwn(table, role) ? table[role]! : {}

      return Object.hasOwn(granted, resource) && granted[resource]!.includes(action)
    })
  }

  return {
    check: (roles, request) => {
      // The roles come from a token or a response, so their type is only a promise.
      if (!Array.isArray(roles)) return false

      const wanted = Object.entries<readonly string[] | undefined>(request ?? {})

      return (
        wanted.length > 0 &&
        wanted.every(([resource, actions]) => {
          return (
            Array.isArray(actions) &&
            actions.length > 0 &&
            // Spread, because `every` skips the holes of a sparse list.
            [...actions].every((action) => {
              return checkAction(roles, resource, action)
            })
          )
        })
      )
    },
  }
}
