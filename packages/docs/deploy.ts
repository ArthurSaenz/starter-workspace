import type { DeployScript } from '@slip-stream-kit/config'

// docs-fe: run by `infra-kit deploy-run docs-fe`, so it reads its SSM parameters under the
// manifest's `project` instead of naming the repo. The manifest gates the environments.
export default (async ({ project, ssm, deployFrontendUi }) => {
  if (project === undefined) throw new Error('set `project` in infra-kit.deploy.ts: docs-fe reads /<project>/… SSM')

  const stageParameter = `/${project}/environment`
  const bucketParameter = `/${project}/s3/docs/bucket_name`
  const distributionParameter = `/${project}/cloudfront/docs/id`
  const parameters = await ssm([stageParameter, bucketParameter, distributionParameter])
  const stage = parameters[stageParameter]
  const bucket = parameters[bucketParameter]
  const cloudfrontId = parameters[distributionParameter]

  // Checked before the build: `s3 sync --delete` must never run against the literal bucket `undefined`.
  if (!stage) throw new Error(`SSM parameter ${stageParameter} has no value`)
  if (!bucket) throw new Error(`SSM parameter ${bucketParameter} has no value`)
  if (!cloudfrontId) throw new Error(`SSM parameter ${distributionParameter} has no value`)

  await deployFrontendUi({
    stage,
    bucket,
    cloudfrontId,
    // The pages live all over the monorepo; `turbo prune` would drop them. The engine build also
    // writes index.html from the SPA shell, and fails without it.
    prune: false,
    sourcePath: './.output/public',
    syncFlags: ['--delete', '--cache-control', 'max-age=900'],
  })
}) satisfies DeployScript
