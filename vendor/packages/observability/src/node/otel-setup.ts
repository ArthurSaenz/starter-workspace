import process from 'node:process'

/**
 * `--import` entry for the opentelemetry-lambda layer (`custom.obs.*.nodeOptions` in serverless.common.yml).
 * The layer's own `otel-handler` APPENDS its `--import` after ours, so this must run first so
 * `configureTracer` is set when the layer reads it; reversed order fails silently (layer falls back to its
 * own unreachable OTLP exporter). stdout, not stderr, on purpose — a prod `?ERROR` filter pages Slack on this.
 */
try {
  // eslint-disable-next-line antfu/no-top-level-await -- a floating promise is not awaited by --import, so the hook would land after the layer reads it
  const { installOtelTracerHook } = await import('./otel-bootstrap.js')

  const isHookInstalled = installOtelTracerHook()

  // hookInstalled:false means no layer is attached here, so there was no hook to set
  const status = {
    hookInstalled: isHookInstalled,
    configureTracerSet: typeof (globalThis as { configureTracer?: unknown }).configureTracer === 'function',
  }

  process.stdout.write(`[otel-setup] ${JSON.stringify(status)}\n`)
} catch (error) {
  // the buffered logger isn't initialised this early — stderr is the only channel that exists
  console.error('[otel-setup] failed to install the OTel tracer hook; continuing without it', error)
}
