/** Collapses repeats of one error inside a window, so a throw in a render loop or a timer costs one record, not a queue full. */

export interface ErrorDedupeDecision {
  isEmitted: boolean
  /** Repeats swallowed since this error was last emitted; reported on the emitted copy. */
  suppressedRepeats: number
}

interface ErrorDedupeOptions {
  windowMs: number
  /** Bound on remembered fingerprints — errors whose text embeds an id would otherwise grow the map forever. */
  maxFingerprints: number
}

interface Entry {
  emittedAt: number
  suppressed: number
}

/** Name + message + the top stack frame: same throw site, same text — a different call site is a different error. */
export const getErrorFingerprint = (error: Pick<Error, 'name' | 'message' | 'stack'>): string => {
  const topFrame =
    error.stack
      ?.split('\n')
      .map((line) => {
        return line.trim()
      })
      .find((line) => {
        return line.startsWith('at ') || line.includes('@')
      }) ?? ''

  return `${error.name}\u0000${error.message}\u0000${topFrame}`
}

export const createErrorDeduper = (options: ErrorDedupeOptions) => {
  const { windowMs, maxFingerprints } = options
  const entries = new Map<string, Entry>()

  return (fingerprint: string, now: number): ErrorDedupeDecision => {
    const entry = entries.get(fingerprint)

    if (entry && now - entry.emittedAt < windowMs) {
      entry.suppressed += 1

      return { isEmitted: false, suppressedRepeats: entry.suppressed }
    }

    const suppressedRepeats = entry?.suppressed ?? 0

    // Re-inserted so Map order is least-recently-emitted first, which is what eviction drops.
    entries.delete(fingerprint)
    entries.set(fingerprint, { emittedAt: now, suppressed: 0 })

    if (entries.size > maxFingerprints) {
      const oldest = entries.keys().next().value

      if (oldest !== undefined) {
        entries.delete(oldest)
      }
    }

    return { isEmitted: true, suppressedRepeats }
  }
}
