import { encodeRoles } from '../lambda/gateway-context.js'

export interface GatewayEventInput {
  sub: string
  roles?: readonly string[]
  /** What the host's `context` option adds, e.g. `{ staffRef: '…' }`. */
  context?: Record<string, string | number | boolean>
}

/** The `requestContext` a handler gets behind `createGatewayAuthorizer`. Spread your own event fields around it. */
export const gatewayEvent = (input: GatewayEventInput) => {
  return {
    requestContext: {
      authorizer: { ...input.context, principalId: input.sub, roles: encodeRoles(input.roles ?? []) },
    },
  }
}
