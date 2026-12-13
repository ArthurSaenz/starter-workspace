// mints/reuses the per-session id in `sessionStorage`, not `@wl/web-toolkit`'s `ls` — that's wiped by
// the error-boundary's `ls.clear()`, which would split one session's beacons in two mid-crash-recovery
import type { FrontendContext, ObservabilityWebConfig } from '../shared/records.js'
import { detectPlatform } from './platform.js'
import { stripUrlQuery } from './redact.js'
import { readSessionStorage, safeRandomId, writeSessionStorage } from './safe-globals.js'

const DEFAULT_BATCH_SIZE = 20
const DEFAULT_FLUSH_INTERVAL_MS = 10_000
const DEFAULT_BREADCRUMB_LIMIT = 20
const DEFAULT_ERROR_DEDUPE_WINDOW_MS = 10_000
const DEFAULT_ERROR_DEDUPE_MAX_FINGERPRINTS = 100
const SESSION_STORAGE_KEY = 'obs-sdk-session-id'

export const OBSERVABILITY_DEFAULTS = {
  batchSize: DEFAULT_BATCH_SIZE,
  flushIntervalMs: DEFAULT_FLUSH_INTERVAL_MS,
  breadcrumbLimit: DEFAULT_BREADCRUMB_LIMIT,
  errorDedupeWindowMs: DEFAULT_ERROR_DEDUPE_WINDOW_MS,
  errorDedupeMaxFingerprints: DEFAULT_ERROR_DEDUPE_MAX_FINGERPRINTS,
} as const

/** Per-session id, minted once and reused for the tab; routed through `safe-globals` so a storage failure falls back to an in-memory id instead of throwing. */
const getSessionId = (): string => {
  const existing = readSessionStorage(SESSION_STORAGE_KEY)

  if (existing) return existing
  const next = safeRandomId()

  writeSessionStorage(SESSION_STORAGE_KEY, next)

  return next
}

export const buildFrontendContext = (input: ObservabilityWebConfig['context']): FrontendContext => {
  const rawUrl = typeof window !== 'undefined' ? window.location.href : input.url

  return {
    release: input.release,
    ...(input.commitHash !== undefined ? { commitHash: input.commitHash } : {}),
    sessionId: getSessionId(),
    ...(rawUrl !== undefined ? { url: stripUrlQuery(rawUrl) } : {}),
    platform: input.platform ?? detectPlatform(),
    ...(input.appVersion !== undefined ? { appVersion: input.appVersion } : {}),
  }
}
