import type { GetParameterCommand, GetParameterCommandOutput } from '@aws-sdk/client-ssm'

/** The one call the loader makes; a test passes a fake. */
export interface SsmClientLike {
  send: (command: GetParameterCommand, options: { abortSignal: AbortSignal }) => Promise<GetParameterCommandOutput>
}

export interface SsmSecretLoaderOptions {
  parameterName: string
  /** Explicit: an SDK region resolved from the environment fails late and silently. */
  region: string
  timeoutMs?: number
  /** Called on a failed or timed-out read; the loader still resolves `undefined`. */
  onError?: (error: unknown) => void
  client?: SsmClientLike
}

const DEFAULT_TIMEOUT_MS = 3000

class SecretTimeoutError extends Error {
  override name = 'SecretTimeoutError'
}

/**
 * Reads a SecureString parameter once per process. Concurrent callers share the in-flight read; a
 * failed, empty or timed-out read is not cached, so the next call tries again. Never rejects:
 * `undefined` is the fail-closed answer (for the IP salt: no `ipHash`).
 */
export const createSsmSecretLoader = (options: SsmSecretLoaderOptions): (() => Promise<string | undefined>) => {
  const { parameterName, region, onError } = options
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let client = options.client
  let inFlight: Promise<string | undefined> | undefined

  const getClient = async (): Promise<SsmClientLike> => {
    if (!client) {
      // Dynamic: only a process that reads a secret loads the SDK.
      const { SSMClient } = await import('@aws-sdk/client-ssm')

      client = new SSMClient({ region }) as SsmClientLike
    }

    return client
  }

  const read = async (): Promise<string> => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined

    // The race settles on time even when a stuck socket ignores the abort signal.
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new SecretTimeoutError(`no answer for ${parameterName} within ${timeoutMs} ms`))
      }, timeoutMs)
    })

    const send = async (): Promise<GetParameterCommandOutput> => {
      const { GetParameterCommand: Command } = await import('@aws-sdk/client-ssm')
      const ssm = await getClient()

      return ssm.send(new Command({ Name: parameterName, WithDecryption: true }), { abortSignal: controller.signal })
    }

    try {
      // One race over the import too: a cold import can be what runs out the time.
      const output = await Promise.race([send(), timeout])
      const value = output.Parameter?.Value

      if (!value) {
        throw new Error(`${parameterName} has no value`)
      }

      return value
    } finally {
      clearTimeout(timer)
    }
  }

  return () => {
    inFlight ??= read().catch((error: unknown) => {
      inFlight = undefined
      onError?.(error)

      return undefined
    })

    return inFlight
  }
}
