import { AuthError } from '../errors.js'
import type { Permissions } from '../permissions.js'
import type { GuardEvent, SessionSource } from './session-source.js'

const SCHEDULED_EVENT_SOURCE = 'aws.events'

/** `can` is the permission the route asked for, absent when it asked for none. */
export type GuardDecision<TSession> =
  | { outcome: 'allow'; session: TSession; event: GuardEvent; can?: unknown }
  | { outcome: 'schedule'; event: GuardEvent }
  | { outcome: 'deny'; reason: string; session?: TSession; event: GuardEvent; can?: unknown }
  /** The source could not decide or the host maps its own errors; the error is thrown on right after. */
  | { outcome: 'error'; error: unknown; event: GuardEvent }

export interface GuardAccess<TSession, TRequest> {
  permissions: Permissions<TRequest>
  /** Read them from the freshest place the session has. */
  rolesOf: (session: TSession) => readonly string[] | null | undefined
}

/**
 * Refuses a table whose request type is missing, which happens when only some type arguments are written.
 * Without it the config compiles and every `can` fails instead.
 */
export type WithTable<TRequest, TValue> = [TRequest] extends [never] ? never : TValue

export interface GuardOptions<TSession, TDenied, TRequest = never> {
  source: SessionSource<TSession>
  /** The base rule of every handler behind this guard. A route rule adds to it and never replaces it. */
  authorize?: (session: TSession) => boolean
  /** The role table behind `can`, and where this session keeps its roles. */
  access?: WithTable<TRequest, GuardAccess<TSession, TRequest>> | undefined
  /**
   * Reads the caller again from the host's store, for the routes with `fresh: true`. `null` means the access is
   * gone. Throw when the store is down: the request then fails and never runs on the old session.
   *
   * The handler gets the answer as its session, so keep what the old session lacks out of it: a gateway may have
   * cut its roles down on purpose.
   */
  loadFresh?: ((session: TSession, event: GuardEvent) => Promise<TSession | null>) | undefined
  /** Builds the refusal in the host's own envelope, CORS headers included, or throws the host's error. */
  onDenied: (error: AuthError, event: GuardEvent) => TDenied | Promise<TDenied>
  /** For logs and metrics. `event` still holds the session cookie: never log it whole. */
  onDecision?: ((decision: GuardDecision<TSession>) => void) | undefined
}

export interface GuardRules<TSession, TRequest = never> {
  authorize?: (session: TSession) => boolean
  /** Every listed action of every listed resource. Adds to `authorize` and never replaces it. */
  can?: TRequest
  /**
   * Does not take the word of a token that may be minutes old: asks `loadFresh` before the handler runs. For
   * money, personal data and access management.
   */
  fresh?: boolean
  /** Lets an EventBridge invocation through. It has no caller, so the handler's `session` is then nullable. */
  allowSchedule?: boolean
}

export type GuardedHandler<TEvent, TSession, TContext, TResult> = (
  event: TEvent,
  request: { session: TSession; context: TContext },
) => Promise<TResult>

type LambdaFn<TEvent, TContext, TResult> = (event: TEvent, context: TContext) => Promise<TResult>

export interface Guard<TSession, TDenied, TRequest = never> {
  <TEvent extends GuardEvent, TContext, TResult>(
    handler: GuardedHandler<TEvent, TSession, TContext, TResult>,
  ): LambdaFn<TEvent, TContext, TResult | TDenied>
  <TEvent extends GuardEvent, TContext, TResult>(
    rules: GuardRules<TSession, TRequest> & { allowSchedule: true },
    handler: GuardedHandler<TEvent, TSession | null, TContext, TResult>,
  ): LambdaFn<TEvent, TContext, TResult | TDenied>
  <TEvent extends GuardEvent, TContext, TResult>(
    rules: GuardRules<TSession, TRequest> & { allowSchedule?: false },
    handler: GuardedHandler<TEvent, TSession, TContext, TResult>,
  ): LambdaFn<TEvent, TContext, TResult | TDenied>
}

type AnyHandler<TSession> = GuardedHandler<GuardEvent, TSession | null, unknown, unknown>

/** API Gateway always sets `requestContext`, so an HTTP caller cannot pose as a schedule. */
const checkScheduled = (event: GuardEvent): boolean => {
  return !event.requestContext && event.source === SCHEDULED_EVENT_SOURCE
}

/**
 * Wraps a Lambda handler so that it refuses a caller by itself, whatever sits in front of it. Reads
 * nothing until the first request, so creating a guard never throws.
 */
export const createGuard = <TSession, TDenied, TRequest = never>(
  options: GuardOptions<TSession, TDenied, TRequest>,
): Guard<TSession, TDenied, TRequest> => {
  const { source, access, loadFresh, onDenied, onDecision } = options

  const reportFailure = async <TValue>(event: GuardEvent, read: () => TValue | Promise<TValue>): Promise<TValue> => {
    try {
      return await read()
    } catch (error) {
      onDecision?.({ outcome: 'error', error, event })

      throw error
    }
  }

  const protect = (rules: GuardRules<TSession, TRequest>, handler: AnyHandler<TSession>) => {
    // Compared with `true`: an async rule in untyped code returns a promise, which is truthy.
    const checkRules = (session: TSession): boolean => {
      return [options.authorize, rules.authorize].every((rule) => {
        return !rule || rule(session) === true
      })
    }

    // The key and not its value: `can: undefined` is a rule that got lost, so it refuses.
    const asked = 'can' in rules ? { can: rules.can } : {}

    const checkCan = (session: TSession): boolean => {
      if (!('can' in asked)) return true

      return access?.permissions.check(access.rolesOf(session), asked.can as TRequest) === true
    }

    const findRefusal = (session: TSession): 'rule' | 'permission' | null => {
      if (!checkRules(session)) return 'rule'

      return checkCan(session) ? null : 'permission'
    }

    return async (event: GuardEvent, context: unknown): Promise<unknown> => {
      if (rules.allowSchedule === true && checkScheduled(event)) {
        onDecision?.({ outcome: 'schedule', event })

        return handler(event, { session: null, context })
      }

      const read = await reportFailure(event, () => {
        return source.read(event)
      })

      if ('refusal' in read) {
        onDecision?.({ outcome: 'deny', reason: read.reason, event, ...asked })

        return onDenied(read.refusal, event)
      }

      const deny = (reason: string, refused: TSession) => {
        onDecision?.({ outcome: 'deny', reason, session: refused, event, ...asked })

        return onDenied(new AuthError({ message: 'Forbidden', code: 'FORBIDDEN', status: 403 }), event)
      }

      const reason = findRefusal(read.session)

      if (reason) return deny(reason, read.session)

      let { session } = read

      if (rules.fresh) {
        if (!loadFresh) return deny('no_fresh_source', session)

        const loaded = await reportFailure(event, () => {
          return loadFresh(session, event)
        })

        if (!loaded) return deny('revoked', session)

        // After the check of the old session and not in place of it: a fresh row may only take access away, so a
        // session that was restricted on purpose stays restricted.
        const freshReason = findRefusal(loaded)

        if (freshReason) return deny(freshReason, loaded)

        session = loaded
      }

      onDecision?.({ outcome: 'allow', session, event, ...asked })

      return handler(event, { session, context })
    }
  }

  const guard = (
    first: GuardRules<TSession, TRequest> | AnyHandler<TSession>,
    second?: AnyHandler<TSession>,
  ): ReturnType<typeof protect> => {
    return typeof first === 'function' ? protect({}, first) : protect(first, second!)
  }

  // The overloads are the contract; one implementation cannot carry their event and session types.
  return guard as unknown as Guard<TSession, TDenied, TRequest>
}
