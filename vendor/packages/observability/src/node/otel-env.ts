import process from 'node:process'

/** Set by the layer's own wrapper script; its presence is how we know the layer is attached. */
export const EXEC_WRAPPER_ENV = 'AWS_LAMBDA_EXEC_WRAPPER'

const OTEL_HANDLER_MARKER = 'otel-handler'

/**
 * Is the upstream OTel layer expected? Keyed on the exec wrapper, since that is what boots all three
 * pipelines. The exporter variables it needs (`OTEL_TRACES_EXPORTER` unset, metrics/logs `none`) are
 * pinned statically in serverless.common.yml (`obsOtelSignalExporter`) — there is no runtime re-check.
 */
export const isOtelLayerExpected = (env: NodeJS.ProcessEnv = process.env): boolean => {
  return (env[EXEC_WRAPPER_ENV] ?? '').includes(OTEL_HANDLER_MARKER)
}

/** OTel SDK env carrying the resource — comma-separated `key=value` pairs, values percent-encoded (spec: "Resource SDK / Specifying resource information via an environment variable"). */
export const OTEL_RESOURCE_ATTRIBUTES_ENV = 'OTEL_RESOURCE_ATTRIBUTES'

/** The deploy axis: stamped by `OTEL_RESOURCE_ATTRIBUTES=service.version=<commit>` in serverless.yml. */
export const SERVICE_VERSION_ATTRIBUTE = 'service.version'
/** The deployable a handler-level `service` belongs to: `OTEL_RESOURCE_ATTRIBUTES=service.namespace=<app>`. */
export const SERVICE_NAMESPACE_ATTRIBUTE = 'service.namespace'

/** A malformed escape (`%ZZ`) must not throw in a constructor that runs on every cold start — the raw value is worth more than no value. */
const decodeValue = (value: string): string => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Parses `OTEL_RESOURCE_ATTRIBUTES` into a flat map. Read from the SAME env the layer builds its
 * resource from, so a log's `serviceVersion` and its span's can never disagree. Empty keys, pairs
 * with no `=`, and empty values are dropped rather than surfacing as `''` at rest.
 */
export const parseResourceAttributes = (env: NodeJS.ProcessEnv = process.env): Record<string, string> => {
  const raw = env[OTEL_RESOURCE_ATTRIBUTES_ENV]
  const attributes: Record<string, string> = {}

  if (!raw) {
    return attributes
  }

  for (const pair of raw.split(',')) {
    const separator = pair.indexOf('=')

    if (separator <= 0) {
      continue
    }

    const key = pair.slice(0, separator).trim()
    const value = decodeValue(pair.slice(separator + 1).trim())

    if (key && value) {
      attributes[key] = value
    }
  }

  return attributes
}

/** The resource attributes stamped on every first-party record. A key absent from the env is OMITTED, never `''`. */
export const resolveRecordResource = (
  env: NodeJS.ProcessEnv = process.env,
): { serviceVersion?: string; serviceNamespace?: string } => {
  const attributes = parseResourceAttributes(env)
  const serviceVersion = attributes[SERVICE_VERSION_ATTRIBUTE]
  const serviceNamespace = attributes[SERVICE_NAMESPACE_ATTRIBUTE]

  return {
    ...(serviceVersion ? { serviceVersion } : {}),
    ...(serviceNamespace ? { serviceNamespace } : {}),
  }
}
