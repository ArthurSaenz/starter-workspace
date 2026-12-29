import { AuthError } from '../errors.js'
import type { GuardEvent, SessionSource } from './session-source.js'

const SCHEDULED_EVENT_SOURCE = 'aws.events'

export type GuardDecision<TSession> =
  | { outcome: 'allow'; session: TSession; event: GuardEvent }
  | { outcome: 'schedule'; event: GuardEvent }
  | { outcome: 'deny'; reason: string; session?: TSession; event: GuardEvent }
  /** The source could not decide or the host maps its own errors; the error is thrown on right after. */
  | { outcome: 'error'; error: unknown; event: GuardEvent }

export interface GuardOptions<TSession, TDenied> {
  source: SessionSource<TSession>
  /** The base rule of every handler behind this guard. A route rule adds to it and never replaces it. */
  authorize?: (session: TSession) => boolean
  /** Builds the refusal in the host's own envelope, CORS headers included, or throws the host's error. */
  onDenied: (error: AuthError, event: GuardEvent) => TDenied | Promise<TDenied>
  /** For logs and metrics. `event` still holds the session cookie: never log it whole. */
  onDecision?: ((decision: GuardDecision<TSession>) => void) | undefined
}

export interface GuardRules<TSession> {
  authorize?: (session: TSession) => boolean
  /** Lets an EventBridge invocation through. It has no caller, so the handler's `session` is then nullable. */
  allowSchedule?: boolean
}

export type GuardedHandler<TEvent, TSession, TContext, TResult> = (
  event: TEvent,
  request: { session: TSession; context: TContext },
) => Promise<TResult>

type LambdaFn<TEvent, TContext, TResult> = (event: TEvent, context: TContext) => Promise<TResult>

export interface Guard<TSession, TDenied> {
  <TEvent extends GuardEvent, TContext, TResult>(
    handler: GuardedHandler<TEvent, TSession, TContext, TResult>,
  ): LambdaFn<TEvent, TContext, TResult | TDenied>
  <TEvent extends GuardEvent, TContext, TResult>(
    rules: GuardRules<TSession> & { allowSchedule: true },
    handler: GuardedHandler<TEvent, TSession | null, TContext, TResult>,
  ): LambdaFn<TEvent, TContext, TResult | TDenied>
  <TEvent extends GuardEvent, TContext, TResult>(
    rules: GuardRules<TSession> & { allowSchedule?: false },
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
export const createGuard = <TSession, TDenied>(options: GuardOptions<TSession, TDenied>): Guard<TSession, TDenied> => {
  const { source, onDenied, onDecision } = options

  const readSession = async (event: GuardEvent) => {
    try {
      return await source.read(event)
    } catch (error) {
      onDecision?.({ outcome: 'error', error, event })

      throw error
    }
  }

  const protect = (rules: GuardRules<TSession>, handler: AnyHandler<TSession>) => {
    // Compared with `true`: an async rule in untyped code returns a promise, which is truthy.
    const checkRules = (session: TSession): boolean => {
      return [options.authorize, rules.authorize].every((rule) => {
        return !rule || rule(session) === true
      })
    }

    return async (event: GuardEvent, context: unknown): Promise<unknown> => {
      if (rules.allowSchedule === true && checkScheduled(event)) {
        onDecision?.({ outcome: 'schedule', event })

        return handler(event, { session: null, context })
      }

      const read = await readSession(event)

      if ('refusal' in read) {
        onDecision?.({ outcome: 'deny', reason: read.reason, event })

        return onDenied(read.refusal, event)
      }

      const { session } = read

      if (!checkRules(session)) {
        onDecision?.({ outcome: 'deny', reason: 'rule', session, event })

        return onDenied(new AuthError({ message: 'Forbidden', code: 'FORBIDDEN', status: 403 }), event)
      }

      onDecision?.({ outcome: 'allow', session, event })

      return handler(event, { session, context })
    }
  }

  const guard = (
    first: GuardRules<TSession> | AnyHandler<TSession>,
    second?: AnyHandler<TSession>,
  ): ReturnType<typeof protect> => {
    return typeof first === 'function' ? protect({}, first) : protect(first, second!)
  }

  // The overloads are the contract; one implementation cannot carry their event and session types.
  return guard as unknown as Guard<TSession, TDenied>
}
