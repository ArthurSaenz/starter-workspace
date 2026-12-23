import { GetParameterCommand } from '@aws-sdk/client-ssm'
import type { GetParameterCommandOutput } from '@aws-sdk/client-ssm'
import { describe, expect, it, vi } from 'vitest'

import { createSsmSecretLoader } from '../ssm-secret.js'
import type { SsmClientLike } from '../ssm-secret.js'

const PARAMETER = '/acme/observability/ip_hash_salt'
const SALT = 'salt-value'
const SHORT_TIMEOUT_MS = 30

const answer = (value: string | undefined): GetParameterCommandOutput => {
  return { $metadata: {}, Parameter: value === undefined ? {} : { Value: value } }
}

const fakeClient = (send: SsmClientLike['send']) => {
  const spy = vi.fn(send)

  return { client: { send: spy } satisfies SsmClientLike, send: spy }
}

describe('createSsmSecretLoader', () => {
  it('asks for the decrypted parameter by name', async () => {
    const { client, send } = fakeClient(async () => {
      return answer(SALT)
    })

    expect(await createSsmSecretLoader({ parameterName: PARAMETER, region: 'eu-west-1', client })()).toBe(SALT)

    const [command] = send.mock.calls[0] ?? []

    expect(command).toBeInstanceOf(GetParameterCommand)
    expect(command?.input).toEqual({ Name: PARAMETER, WithDecryption: true })
  })

  it('shares one GetParameter between two concurrent calls and caches the value', async () => {
    let resolve: (output: GetParameterCommandOutput) => void = () => {}

    const { client, send } = fakeClient(async () => {
      return new Promise<GetParameterCommandOutput>((settle) => {
        resolve = settle
      })
    })

    const load = createSsmSecretLoader({ parameterName: PARAMETER, region: 'eu-west-1', client })
    const both = Promise.all([load(), load()])

    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledTimes(1)
    })

    resolve(answer(SALT))

    expect(await both).toEqual([SALT, SALT])
    expect(await load()).toBe(SALT)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('resolves undefined on an error and tries again on the next call', async () => {
    const onError = vi.fn()
    let calls = 0

    const { client, send } = fakeClient(async () => {
      calls += 1

      if (calls === 1) {
        throw new Error('AccessDeniedException')
      }

      return answer(SALT)
    })

    const load = createSsmSecretLoader({ parameterName: PARAMETER, region: 'eu-west-1', client, onError })

    expect(await load()).toBeUndefined()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(await load()).toBe(SALT)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('treats a parameter without a value as a failed read', async () => {
    const { client } = fakeClient(async () => {
      return answer(undefined)
    })

    const onError = vi.fn()
    const load = createSsmSecretLoader({ parameterName: PARAMETER, region: 'eu-west-1', client, onError })

    expect(await load()).toBeUndefined()
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('resolves undefined after the timeout, aborts the call, and tries again next time', async () => {
    const signals: AbortSignal[] = []
    let calls = 0

    const { client, send } = fakeClient(async (_command, { abortSignal }) => {
      signals.push(abortSignal)
      calls += 1

      // the first call never answers, as a stuck socket would
      return calls === 1 ? new Promise<GetParameterCommandOutput>(() => {}) : answer(SALT)
    })

    const onError = vi.fn()

    const load = createSsmSecretLoader({
      parameterName: PARAMETER,
      region: 'eu-west-1',
      client,
      onError,
      timeoutMs: SHORT_TIMEOUT_MS,
    })

    expect(await load()).toBeUndefined()
    expect(signals[0]?.aborted).toBe(true)
    expect((onError.mock.calls[0]?.[0] as Error).name).toBe('SecretTimeoutError')
    expect(await load()).toBe(SALT)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('builds the real SSM client with the explicit region when none is injected', async () => {
    const send = vi.fn(async () => {
      return answer(SALT)
    })

    const { SSMClient } = await import('@aws-sdk/client-ssm')
    const sendSpy = vi.spyOn(SSMClient.prototype, 'send').mockImplementation(send as never)

    try {
      expect(await createSsmSecretLoader({ parameterName: PARAMETER, region: 'eu-central-1' })()).toBe(SALT)

      const instance = sendSpy.mock.contexts[0] as InstanceType<typeof SSMClient>

      expect(await instance.config.region()).toBe('eu-central-1')
    } finally {
      sendSpy.mockRestore()
    }
  })
})
