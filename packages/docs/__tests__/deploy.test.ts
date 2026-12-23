import { describe, expect, it, vi } from 'vitest'

import deploy from '../deploy.ts'

const STAGE_PARAMETER = '/hulyo/environment'
const BUCKET_PARAMETER = '/hulyo/s3/docs/bucket_name'
const DISTRIBUTION_PARAMETER = '/hulyo/cloudfront/docs/id'

const ALL = { [STAGE_PARAMETER]: 'dev', [BUCKET_PARAMETER]: 'docs-bucket', [DISTRIBUTION_PARAMETER]: 'E1' }

const createToolkit = (parameters: Record<string, string>) => {
  return {
    project: 'hulyo' as string | undefined,
    ssm: vi.fn(async () => {
      return parameters
    }),
    deployStaticSite: vi.fn(async () => {}),
  }
}

const runDeploy = (toolkit: ReturnType<typeof createToolkit>) => {
  return deploy(toolkit as unknown as Parameters<typeof deploy>[0])
}

describe('docs-fe deploy', () => {
  it.each([
    [STAGE_PARAMETER, { [BUCKET_PARAMETER]: 'docs-bucket', [DISTRIBUTION_PARAMETER]: 'E1' }],
    [BUCKET_PARAMETER, { [STAGE_PARAMETER]: 'dev', [DISTRIBUTION_PARAMETER]: 'E1' }],
    [BUCKET_PARAMETER, { ...ALL, [BUCKET_PARAMETER]: '' }],
    [DISTRIBUTION_PARAMETER, { [STAGE_PARAMETER]: 'dev', [BUCKET_PARAMETER]: 'docs-bucket' }],
  ])('refuses before building or syncing when %s has no value', async (parameter, parameters) => {
    const toolkit = createToolkit(parameters)

    await expect(runDeploy(toolkit)).rejects.toThrow(`SSM parameter ${parameter} has no value`)
    expect(toolkit.deployStaticSite).not.toHaveBeenCalled()
  })

  it('refuses without a project before reading SSM', async () => {
    const toolkit = createToolkit({})

    toolkit.project = undefined

    await expect(runDeploy(toolkit)).rejects.toThrow(/set `project`/)
    expect(toolkit.ssm).not.toHaveBeenCalled()
  })

  it('deploys the engine output from the full checkout, never a prune', async () => {
    const toolkit = createToolkit(ALL)

    await runDeploy(toolkit)

    expect(toolkit.ssm).toHaveBeenCalledWith([STAGE_PARAMETER, BUCKET_PARAMETER, DISTRIBUTION_PARAMETER])

    expect(toolkit.deployStaticSite).toHaveBeenCalledExactlyOnceWith({
      stage: 'dev',
      bucket: 'docs-bucket',
      cloudfrontId: 'E1',
      prune: false,
      sourcePath: './.output/public',
      syncFlags: ['--delete', '--cache-control', 'max-age=900'],
    })
  })
})
