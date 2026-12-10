/**
 * Not a suite (no `.test.` in the name, so vitest does not collect it) — a helper shared by every test
 * that asserts on the REAL emitted line rather than on an injected double.
 *
 * Powertools writes straight to `process.stderr`, so spying `console` observes nothing.
 */
export const captureStderr = (emit: () => void): string[] => {
  const lines: string[] = []
  const original = process.stderr.write.bind(process.stderr)

  process.stderr.write = (chunk: unknown): boolean => {
    lines.push(String(chunk))

    return true
  }

  try {
    emit()
  } finally {
    process.stderr.write = original
  }

  return lines
}

/** `captureStderr` across an `await`, for a line written inside an async handler. */
export const captureStderrAsync = async (emit: () => Promise<unknown>): Promise<string[]> => {
  const lines: string[] = []
  const original = process.stderr.write.bind(process.stderr)

  process.stderr.write = (chunk: unknown): boolean => {
    lines.push(String(chunk))

    return true
  }

  try {
    await emit()
  } finally {
    process.stderr.write = original
  }

  return lines
}
