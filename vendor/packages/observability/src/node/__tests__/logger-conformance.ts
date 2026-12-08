/**
 * Type-level conformance harness. Not a vitest suite — it has no runtime assertions and is checked by
 * this package's `ts-check`, which is where a broken seam must fail.
 *
 * Every implementation behind `createLogger`, AND the value each one's `createChild()` returns, must
 * be assignable to `ObservabilityLoggerContract`. That the contract still matches the consumer's domain
 * logger is the consumer's check, in its own tests. The child return is asserted separately because that is the
 * member the two ladders disagree on: Powertools rejects `FATAL` as a child level and has no `fatal`
 * method at all, so a regression there would otherwise only surface at a call site in another package.
 *
 * NEGATIVE CONTROLS — a conformance file that cannot fail proves nothing. Both were run once and
 * reverted; the errors they produce are recorded in the seam's landing notes:
 *   1. giving a contract log method the vendor's rest-tuple signature ⇒ TS2322 on `debug`;
 *   2. adding `'FATAL'` to `ChildLogLevel` ⇒ TS2322 on `createChild`.
 */
import type { IObservabilityLogger } from '../interfaces.js'
import type { ObservabilityLoggerContract } from '../logger-contract.js'
import type { BufferedLogger } from '../logger.js'
import type { PowertoolsLoggerAdapter } from '../powertools-adapter.js'

/** Compiles only for a `T` the compiler accepts as an `ObservabilityLoggerContract`. */
type ConformsToContract<T extends ObservabilityLoggerContract> = T

/** The value a logger hands back from `createChild()` — what the consumer's service layer actually holds. */
type ChildOf<T extends ObservabilityLoggerContract> = ReturnType<T['createChild']>

export type PowertoolsAdapterConforms = ConformsToContract<PowertoolsLoggerAdapter>
export type PowertoolsAdapterChildConforms = ConformsToContract<ChildOf<PowertoolsLoggerAdapter>>

export type BufferedLoggerConforms = ConformsToContract<BufferedLogger>
export type BufferedLoggerChildConforms = ConformsToContract<ChildOf<BufferedLogger>>

export type ObservabilityLoggerConforms = ConformsToContract<IObservabilityLogger>
export type ObservabilityLoggerChildConforms = ConformsToContract<ChildOf<IObservabilityLogger>>
