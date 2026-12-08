// `make otel-smoke` handler. ESM like every function in this repo, so the scoped import-in-the-middle hook
// (otel-layer/loader.mjs.patch) is what lets instrumentation-aws-lambda wrap it; without that, no
// invocation span is open here and the smoke fails.
import http from 'node:http'

// One loopback request, so instrumentation-http opens a client span: the patch claims http is instrumented
// through require-in-the-middle without the hook, and only a real request proves it.
const requestLoopback = async () => {
  const server = http.createServer((_req, res) => {
    res.end('ok')
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

  try {
    await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: server.address().port }, (res) => {
          res.resume()
          res.on('end', resolve)
        })
        .on('error', reject)
    })
  } finally {
    server.close()
  }
}

export const handler = async () => {
  await requestLoopback()

  return { spans: globalThis.__smokeSpans ?? [] }
}
