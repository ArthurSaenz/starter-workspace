// `make otel-smoke` pre-init hook, loaded via NODE_OPTIONS before the layer's own --import: records each
// span as it starts, so the handler can report the invocation span that is already open around it.
globalThis.__smokeSpans = []

globalThis.configureTracer = (config) => ({
  ...config,
  spanProcessors: [
    {
      onStart: (span) => {
        globalThis.__smokeSpans.push(span.instrumentationScope?.name ?? span.instrumentationLibrary?.name)
      },
      onEnd: () => {},
      forceFlush: async () => {},
      shutdown: async () => {},
    },
  ],
})
