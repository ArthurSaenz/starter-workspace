# @wl/observability

## 1. What it is

- Four signals — logs, metrics, traces, user interactions — from backend Lambdas and the web/mobile UI into
  one S3 lake per project and env (`obs-lake-<project>-{env}`), queried with Athena.
- Layers are attached per stage
  (`custom.obs` in `packages/serverless-config/serverless.common.yml`). Gate: `enable_observability` per
  workspace in `devops/terraform/infrastructure/config.tf`. Off = nothing is created, SDK calls are inert.
- Three entry points: `@wl/observability/node` (Lambda), `@wl/observability/web` (browser) and
  `@wl/observability/collector` (the server that receives the browser's beacons, §5).

## 2. Data path

```
Lambda handler ──▶ Observability facade (BufferedLogger / Metrics / OTel spans via the layer)
               ──▶ localhost ──▶ Go extension (packages/observability-extension, packs + PutRecordBatch)
               ──▶ Firehose (RecordDeAggregation → partition-key query → JSON→Parquet → S3)
               ──▶ s3://obs-lake-<project>-{env}/signal=/dt=yyyy-MM-dd-HH/

Browser ──▶ initObservability() ──▶ sendBeacon ──▶ CloudFront ──▶ collector (src/collector/) ──▶ Firehose (same stream)
```

- `toAtRestRecord` (`src/node/at-rest.ts`, applied in `handOverRecords`) flattens records to the at-rest
  shape before they leave the process; Firehose derives the partition keys from `signal` and `ingestTs`
  and runs no transform Lambda.
- Spans come from the OTel layer (`/opt/otel-handler` + `src/node/otel-setup.ts`, shipped in the zip via `node_modules/@wl/observability`); do not hand-write spans.

## 3. Backend usage

```ts
import { Observability, withObservability, createLogger } from '@wl/observability/node'

const obs = new Observability<AcmeSeverity>({ serviceName: filename, namespace: 'acme' })
const logger = createLogger({ serviceName: filename, observability: obs })

export const awsLambdaHandler = withObservability(obs)(async (event, context) => {
  obs.logger.info('hello', { data: { orderId } })
  obs.metrics.addMetric('orders', METRIC_UNIT.Count, METRIC_KIND.Counter, 1, { dimensions: { dealType } })
  ...
})
```

### Arguments

The package has no project defaults: every project-specific value is a required argument, so a missing one
is a type error, not a silent default.

- `TSeverity` (default `number`) — the project's alert-routing type, the type of `severity` on every log
  call. It threads through `Observability<T>`, `createLogger<T>`, `createHandlerKit<TErrorResult, T>`,
  `HandlerKit<TErrorResult, T>`, `ObservabilityLoggerContract<T>` and `BufferedLogger<T>`.
- `new Observability<T>({ serviceName, namespace })`:
  - `serviceName` — the record `service` column; handler-kit passes the controller file's basename.
  - `namespace` — `MetricRecord.namespace` on every metric.
- `createHandlerKit<TErrorResult, T>({ namespace, mapError, errorResponse })` — `namespace` as above,
  forwarded to the `Observability` that `kit.context()` builds:
  - `mapError(error) => { status, body, type?, message? }` — the app's error mapper; `type` and `message`
    land on the `Lambda error` line as `errorType` / `errorMessage`. `body` is never logged.
  - `errorResponse(status, body)` — the response `kit.api` returns after a throw.
  - The kit returns `{ context, api, task, raw, logLambdaError }`. `kit.logLambdaError(ctx, error)` writes
    the `Lambda error` line `api`/`task` write and returns the mapped error; a `raw` handler calls it in
    its own catch.
- Log calls take a closed argument (`LogExtra<T>`, `LogExtraWithError<T>`):
  - `debug`/`info`: `{ data?, severity?, payload? }`; `warn`/`error`/`fatal` add `error?`.
  - Caller keys go under `data`; any other top-level key is a type error.
  - `payload` (named `PayloadEntry`s) is typed now; both sinks drop it until the producer release.
  - `appendKeys` takes only `SdkPersistentKey`s: `awsRequestId, functionName, traceId, requestId, method`.
    Any other key is dropped at runtime too, before Powertools stamps it on later lines.
- `SDK_CONTEXT_KEYS` (exported from `./node`) — the top-level lake `context` keys besides `data`: what the
  SDK's own lines write, plus `severity` and the `functionName` persistent key.
- `new BufferedLogger(options, buffer?)` directly: `redactionDenyList` defaults to
  `DEFAULT_CONTEXT_DENY_LIST`. Prefer the facade.
- `ObservabilityLoggerContract<T>` (type, `./node`) — the logger shape `createLogger` returns. The package
  imports no project code, so a consumer proves its own domain logger type matches with a two-way
  assignability check in its tests.

### Behaviour

- `withObservability` hands records over in ≤ 4 MiB bodies in `finally`, before the handler returns. The
  extension never needs a signal from the SDK: it subscribes to the Lambda Telemetry API and flushes when
  `platform.runtimeDone` arrives for the invocation, so the records are already buffered. An unwrapped
  handler therefore costs no extra billed time, but hands over nothing — its logs, metrics and spans are
  lost, so every handler in a layer-attached service must still be wrapped. If the subscription fails the
  extension reports itself degraded and flushes on the next invoke or shutdown instead (the last
  invocation's records can wait for a thaw that never comes).
- Failure isolation: the extension retries a failed chunk and carries its records to the next flush; the
  SDK skips handovers for 60 s after 2 loopback timeouts. A timeout after the whole body reached the
  socket is `observability.handover.unacked` (not loss); only an unsent body counts as `handover.timeout`. Free text is capped at 32 KB before redaction.
- `createLogger` returns `obs.logger` when given `observability`; without it, it falls back to a plain
  Powertools logger and the service writes zero lake records.
- `obs.flush(options)` hands everything buffered (logs, metrics, spans) to the extension; `withObservability`
  calls it. Call it yourself only from a handler that is not wrapped.
- `obs.logger` writes every record to CloudWatch exactly as Powertools `Logger` did, on every stage,
  layer attached or not, plus a redacted copy to the lake. The lake is additive, never a replacement.
- Lake `context` = SDK keys + `data` + `severity`. For a caller typed `any`, a top-level key the type does
  not name folds into `context.data.<key>`; a `data` that is not a plain object becomes `context.data.extra`.
  `data`'s own key wins a clash. Folding is lake-only: the CloudWatch line keeps the caller's shape.
- Every `Error` in a log argument becomes `{name, message, cause, stack, httpStatus, httpMethod, httpUrl}`.
  CloudWatch: up to 5 keys down (`data.a.b.c.err`) within 500 visited nodes; past either cap the line
  carries what Powertools serialises. Lake: at every depth (a branch past 16 levels is `[truncated]`).
  A non-Error `cause` is stringified without `config`, `request`, `response`, `headers`, `data`, `body`.
- Env (set from `packages/serverless-config/serverless.common.yml` per stage): `OBS_FIREHOSE_NAME`,
  `OBS_LOG_LEVEL`, `OBS_SAMPLE_RATE` (0..1, head sampling).
- Span budget env (same file, `custom.obs` keys `spanBudget`, `slowSpanMs`, `slowSpanCap`):
  - `OBS_SPAN_BUDGET`: max fast leaf (mongodb, aws-sdk) spans kept per invocation. `'0'` disables.
  - `OBS_SLOW_SPAN_MS`: a leaf span at or over this duration is slow and may exceed the budget. `'0'` or an invalid value means no slow class: every non-ERROR leaf span counts against the budget.
  - `OBS_SLOW_SPAN_CAP`: hard per-invocation cap on kept slow spans. `'0'` falls back to the budget, never unbounded.
  - Roll back by setting a value. Never delete a `custom.obs` key: Serverless has no third fallback.
- Internal metrics for dropped spans, with dimensions `reason` (`budget` | `slow_cap` | `error_cap`) and `span`:
  - `observability.otel.span_dropped`: counter, unit `1`.
  - `observability.otel.span_dropped_duration`: counter, unit `ms`, summed duration of dropped spans.
  - `observability.otel.span_dropped_max_duration`: gauge, unit `ms`, longest dropped span.
- The Lambda span takes its parent only from an inbound `traceparent`, never from `X-Amzn-Trace-Id`: an X-Ray
  parent is not in the lake, and the logs' trace id reads `traceparent` only.
- SQS: the sender writes `obs.tracer.getTraceparent()` to the `traceparent` message attribute. The consumer's
  handler then continues that trace for logs, metrics and spans.
  A batch is adopted only when all its messages have one trace id.
- `observability.inbound.trace_carrier`: counter, dimension `carrier` (`traceparent` | `xray` | `both`). It shows which header a caller sent.
- Attaching a service: inherit the stage-keyed `custom.obs` map (layers, exec wrapper, NODE_OPTIONS and
  the OTel env all live under one stage key), set `OBS_FIREHOSE_NAME`.
  See `devops/terraform/infrastructure/src/DEPLOY-observability-runbook.md`.

## 4. Web usage

- Pass the project's own switch as `initObservability({ enabled })`; `false` gives the inert SDK (no
  listeners, no requests). The switch is the project's, never a package default.

```ts
import { getActiveTraceparent, initObservability, withTraceparent } from '@wl/observability/web'

export const observability = initObservability({
  endpoint,
  service: 'client-ui',
  context: { release, commitHash },
  sampleRate,
  redactionAllowList: ['section'],
  enabled: telemetryEnabled,
})
const fetchWithTrace = withTraceparent(fetch, getActiveTraceparent)
```

- `initObservability` config: `endpoint` (the collector URL), `service`, `context` (`release`,
  `commitHash?`, `platform?`, `appVersion?`), `sampleRate?` (0..1), `redactionAllowList?` (context keys
  admitted on top of the SDK's own), `enabled?`.
- `platform` (`web` | `ios` | `android`) is detected from the Capacitor global (`window.Capacitor.getPlatform()`)
  when the config omits it; anything else is `web`. It is independent of `origin`, which probes `window.mobileApi`,
  so the two can disagree. `appVersion` is the native binary version, not the web `release`.
- `observability.setContext({ appVersion })` sets `appVersion` after init (the native `App.getInfo()` is async).
  It applies from the next flush, the value is cut to 32 characters, and the inert SDK ignores it.
- `observability.captureError(err, ctx)` / `.trackInteraction(type, name)` / `.metric(...)` / `.log(...)` /
  `.startView()`. SSR / failed init = inert SDK, never throws.
- Render errors: the app owns its `react-error-boundary`; its `onError` calls
  `observability.captureError(error, { componentStack: info.componentStack ?? '' })`. The SDK has no React
  dependency, so it can never put a second React copy into a bundle.
- One page-view = one `viewId` + one `traceId`, re-minted by `startView()`, which the app's router
  calls on navigation.
- `withTraceparent` adds the W3C `traceparent` header so backend spans join the browser trace;
  `getActiveTraceId()` for the current trace.

## 5. Collector

`@wl/observability/collector` — the public endpoint the web SDK beacons to, built for an AWS Lambda Web
Function (a long-running `node:http` server) behind the project's CloudFront. `createCollector` returns a
transport-neutral `collect(request) → response`; it validates and redacts the batch server-side
(`mapAndRedact`), delivers it to Firehose and only then answers: a Web Function runs no extension and its
SIGTERM grace is under 1 s, so nothing may stay buffered after the response.

```ts
import {
  createCollector,
  createCollectorListener,
  createCollectorServer,
  createFirehoseDelivery,
  createRequestLineWriter,
  createSsmSecretLoader,
} from '@wl/observability/collector'

const collect = createCollector({
  allowedServices: ['web-app'],
  allowedDimensionKeys: ['region'],
  ipHashSalt: createSsmSecretLoader({ parameterName: '/acme/observability/ip_hash_salt', region }),
  deliver: createFirehoseDelivery({ streamName, region }),
  maxEventsPerPayload: 500,
  maxDeliveredBytesPerRequest: 512 * 1024,
})

const listener = createCollectorListener({
  collect,
  path: '/api/v1/observability/collect',
  writeLine: createRequestLineWriter({ emfNamespace: 'Acme/Collector', stage }),
})

createCollectorServer({ listener }).listen(port, host)
```

- `createCollector` options (the package reads no env; only `maxEventsPerPayload` has a default, 5000):
  - `allowedServices` — frontend `service` names accepted; any other refuses the envelope (400).
  - `allowedDimensionKeys` — low-cardinality metric keys kept in the indexed `dimensions` map; the rest
    goes to `metadata`.
  - `ipHashSalt` — async salt of `ipHash` (salted SHA-256 of the viewer IP, 16 hex). `undefined` = no
    `ipHash`. `createSsmSecretLoader` reads a SecureString once per process, shares the in-flight read,
    retries after a failure and gives up after `timeoutMs` (3000).
  - `deliver` — `(records) → { delivered, failed }`, never throws.
  - `maxEventsPerPayload`, `maxDeliveredBytesPerRequest` — protect the shared stream: the envelope
    context is copied into every record, so the output is about 12× the input in the worst case. Records
    past the byte budget are not delivered and count as rejected (`BudgetCut`).
- Order of checks: `OPTIONS` (204) → not `POST` (405) → body over the cap (413) → `JSON.parse` (400) →
  refused envelope (400) → deliver → 202 `{ accepted, rejected }`. A failed delivery is still 202 (seen in
  `DeliveryFailed`). A throw is a fixed 500 body. Every response has `Access-Control-Allow-Origin: *` and
  no `Access-Control-Allow-Credentials`.
- `createFirehoseDelivery` — the extension's wire format and retry rules (`observability-extension`
  `sink.go`, `buffer.go`): one at-rest JSON object per line, packed ≤ 500 sub-records and ≤ 1000 KiB per
  Firehose record, `PutRecordBatch` ≤ 500 records and ≤ 3 MiB − 64 KiB, failed packs retried up to 4
  attempts, the same 12 non-retryable codes. A per-process circuit breaker skips the network for 60 s
  (doubling to 10 min) after 3 unhealthy deliveries, measured against `deadlineMs` (3000).
- `createCollectorListener` — half-duplex, as the Web Function path requires: the whole body is read
  before the response. Over `maxBodyBytes` (256 KB) the body is drained and answered 413; past
  `maxDiscardBytes` (1 MiB) the answer is 413 with `Connection: close` and the socket is destroyed.
  Any other path is 404.
- `createCollectorServer` — `requestTimeout` and `headersTimeout` 9000 ms (under a 10 s revision timeout),
  `connectionsCheckingInterval` 1000 ms (Node checks both timeouts only that often; its default is 30 s),
  `keepAliveTimeout` 72 000 ms.
- `createRequestLineWriter` — one JSON line per request on stdout with an EMF block: namespace
  `emfNamespace`, dimension `Stage`, metrics `Accepted`, `Rejected`, `BudgetCut`, `DeliveryFailed`,
  `PayloadTooLarge`, `BadRequest`. CloudWatch, not the lake: a failing stream cannot report itself. The
  line carries no IP, user agent or body. A caught error adds an `ERROR` line with the scrubbed error.
- `ipHash` comes from `CloudFront-Viewer-Address` only. `Sec-Fetch-Mode` and `Sec-Fetch-Site` are
  normalized to closed sets (`absent` when missing) and written as server keys into `logs.context`,
  `metrics.metadata` and `interactions.metadata` (`context['secfetchmode']` at rest).
- Envelope `platform` (only `web`, `ios`, `android`) and `appVersion` (only digits and dots, up to four parts,
  e.g. `7.0.4`) go to the same three maps (`context['platform']`, `context['appversion']` at rest). An invalid
  value drops the key, never the record.
- CloudFront requirements:
  - The Web Function endpoint as an origin with an Origin Access Control of type `lambda` and an
    `IamAuth` endpoint whose resource policy admits only the distribution. No origin secret.
  - An origin request policy that forwards `CloudFront-Viewer-Address` (the viewer IP), `User-Agent`
    (for `uaFamily`), `Origin`, `Content-Type`, `Sec-Fetch-Mode` and `Sec-Fetch-Site` — and never `Host`
    (the endpoint answers 404 to a foreign host). No Lambda@Edge on that behavior.
- CORS: the SDK sends `text/plain`, so `sendBeacon` goes out in `no-cors` mode and the fetch fallback is
  `credentials: 'omit'`; `*` is enough for both (`src/web/transport/beacon.ts`).

## 6. Record contract

- Schema: `src/shared/records.ts` (declared once; node and web tiers re-export it).
- Envelope on every record: `_v`, `signal`, `service`, `origin`, `eventId`, `ingestTs`, `traceId?`,
  `sampleRate?`. Dedup is on `eventId` (at-least-once delivery).
- At-rest layout (verbatim): `signal={logs|metrics|traces|interactions}/dt=yyyy-MM-dd-HH/` (UTC hour of `ingestTs`);
  `service` is a data column.

## 7. Querying

- DDL + rules: `devops/athena/observability/README.md` (run order 01 → 02 → 03).
- Read the `v_*_dedup` / read-contract views, never the raw tables.
- Bind `dt` (`dt BETWEEN '2026-10-12-08' AND '2026-10-12-14'`) — it is the only partition pruning; `service` is an optional filter.
- Parquet at rest; MAP keys are lowercase (`toAtRestRecord` lowercases them): `dimensions['traceid']`.

## 8. PII

- Every free-text field goes through `src/shared/redact.ts` (`scrubText`): emails, phones, cards,
  auth material, URL paths/queries. Shapes asserted in `src/shared/__tests__/redact-shapes.test.ts`.
- `context` objects go through `redactContext`: an allow-list (web `redactionAllowList`) keeps only
  listed top-level keys, a deny-list replaces matching keys at any depth, `scrubText` runs on the rest.
- Node (`src/node/logger.ts`): no allow-list. The closed shape bounds the top level (§3 Behaviour), and a
  deny-list runs at any depth of `context` and `payload` (one classifier, `hasDeniedKey` in `src/node/redact.ts`):
  - Both classes compare the key lower-cased with `_` and `-` removed: `card_number` matches `cardNumber`.
  - Credential class: denied if the key contains `secret`, `token`, `password`, `passwd`, `apikey`,
    `signature`, `credential`, `cvv`, `cvc`, `authorization`, `cookie`, `sessionid`, `privatekey`,
    `accesskey` or `bearer`, or is exactly `pin` or `otp`. Exceptions: `tokencount`, `pagetoken`,
    `nexttoken`, `tokentype`. No opt-out.
  - Person and payment class: exact name from `redactionDenyList` (default
    `DEFAULT_CONTEXT_DENY_LIST`: names, documents, birth dates, addresses, contacts, IPs, card fields and
    request carriers). `[]` turns this class off. A bare `name` key is not denied.
  - A denied value becomes `[denied]`. A `Map` is walked as an object of its entries, a `Set` as an array.
- `ipHash` needs the collector's `ipHashSalt` option (§5); absent = no `ipHash`.

## 9. Deploy

- Order and rollback: `devops/terraform/infrastructure/src/DEPLOY-observability-runbook.md`.
- Layer: published by every deploy workflow between terraform and the services (`_publish-observability-extension-jobs.yml` → `make publish`, a no-op for an unchanged binary) → SSM `layer_arn` → read by each serverless deploy.
- Makefile variables (`packages/observability-extension/Makefile`):
  - `PROJECT` — required by `publish` and `otel-publish`; names the SSM paths.
  - `EMF_NAMESPACE` — required by `build` and `publish`; linked into the binary (`-X main.emfNamespace`) as
    the CloudWatch EMF namespace of the extension's own metrics. `publish` checks the binary carries it
    before it publishes.
  - `SSM_PARAM` (default `/$(PROJECT)/lambda/observability_extension/layer_arn`) and `OTEL_SSM_PARAM`
    (default `/$(PROJECT)/lambda/opentelemetry_nodejs/layer_arn`) — where the published layer ARNs go.
- Project values (lake bucket, SSM paths, stage list, the web switch): the project's runbook,
  `devops/terraform/infrastructure/src/DEPLOY-observability-runbook.md`.

## 10. Checks

- `pnpm run aiops-checks` — 4 source-only gates (`scripts/aiops-checks/README.md`): error-field
  scrub, handler wrapping, createLogger facade, Terraform-table vs record-type schema drift. CI runs it on PRs.

## 11. Decisions

- `spec/tasks/aiops/ADR-000-flat-at-rest-schema.md` — flat at-rest schema, why not OTLP. The rest is git history.
- Field docs: `spec/tasks/aiops/02-schemas.md`, `05-frontend-sdk.md`, `08-security-privacy-rollout.md`.

## 12. Known gaps

- A stage can have the lake but no layers (`custom.obs` decides per stage).
- A new lake column is lost for up to an hour after its apply (Firehose's cached schema): ship it one release
  before a producer emits it; the Terraform job re-runs `apply-ddl.sh` for the views (`apply-views` job).
- The cost alarm reads `IncomingBytes`, which under-counts the 5 KB-rounded bill; the extension's post-response
  flush keeps each invocation billed ~20–50 ms longer (`08-security-privacy-rollout.md` §5).
- Extension alarms (runbook table): `obs-lake-extension-degraded-*` (one sandbox shipping nothing) and
  `obs-lake-extension-flush-p90-*` (billed post-invoke flush p90 > 500 ms).
- PII policy needs a privacy-owner sign-off before a prod enable.
