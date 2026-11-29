import { createHash } from 'node:crypto'

import type { ResolvedConfig } from './config.ts'
import type { KeyResolver } from './credentials.ts'
import { GO_PROVIDER, LEGACY_GO_PROVIDER } from './provider-ids.ts'

export interface UsageMetric {
  readonly percent: number
  readonly used: number
  readonly limit: number
  readonly remaining: number
  readonly reserved?: number
  readonly unlimited?: boolean
}

export interface UsageWindow {
  readonly percentUsed: number
  readonly resetsAt?: string
  readonly status?: string
  readonly requests?: UsageMetric
  readonly tokens?: UsageMetric
}

export interface UsageReport {
  readonly windows: {
    readonly fiveHour?: UsageWindow
    readonly weekly?: UsageWindow
    readonly monthly?: UsageWindow
  }
}

export type UsageKeyStatus = 'ok' | 'invalid' | 'expired' | 'missing' | 'unavailable'

export interface UsageResult {
  readonly report?: UsageReport
  readonly error?: string
  readonly keyStatus?: UsageKeyStatus
  readonly latencyMs?: number
  readonly checkedAt: number
  /** True when `report` is the last successful reading after a failed refresh. */
  readonly stale?: boolean
  readonly lastSuccessAt?: number
}

interface UsageMetricPayload {
  percent?: number
  used?: number
  reserved?: number
  limit?: number
  remaining?: number
}

interface UsageWindowPayload {
  status?: string
  percent?: number
  resetsAt?: string
  requests?: UsageMetricPayload
  tokens?: UsageMetricPayload
}

interface UsagePayload {
  usage?: {
    rolling?: UsageWindowPayload
    weekly?: UsageWindowPayload
    monthly?: UsageWindowPayload
  }
}

const FAILURE_TTL_MS = 45 * 1000
const USAGE_TIMEOUT_MS = 20_000
const RETRY_DELAY_MS = 250

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value))
}

function metricOf(raw: UsageMetricPayload | undefined): UsageMetric | undefined {
  if (raw === undefined) return undefined
  const used = count(raw.used)
  const reserved = count(raw.reserved)
  const limit = count(raw.limit)
  if (used === undefined || limit === undefined) return undefined
  if (limit === 0) {
    return { percent: 0, used, limit: 0, remaining: 0, unlimited: true,
      ...(reserved === undefined ? {} : { reserved }) }
  }
  const committed = used + (reserved ?? 0)
  const percent = typeof raw.percent === 'number' && Number.isFinite(raw.percent)
    ? clampPercent(raw.percent)
    : clampPercent((committed / limit) * 100)
  const remaining = count(raw.remaining) ?? Math.max(0, limit - committed)
  return {
    percent,
    used,
    limit,
    remaining,
    ...(reserved === undefined ? {} : { reserved }),
  }
}

function windowOf(raw: UsageWindowPayload | undefined): UsageWindow | undefined {
  if (raw === undefined) return undefined
  const requests = metricOf(raw.requests)
  const tokens = metricOf(raw.tokens)
  const supplied = typeof raw.percent === 'number' && Number.isFinite(raw.percent)
    ? raw.percent
    : Math.max(requests?.percent ?? 0, tokens?.percent ?? 0)
  if (typeof raw.percent !== 'number' && requests === undefined && tokens === undefined) return undefined
  return {
    percentUsed: clampPercent(supplied),
    ...(typeof raw.status === 'string' ? { status: raw.status } : {}),
    ...(typeof raw.resetsAt === 'string' ? { resetsAt: raw.resetsAt } : {}),
    ...(requests === undefined ? {} : { requests }),
    ...(tokens === undefined ? {} : { tokens }),
  }
}

export function normalizeUsage(payload: UsagePayload): UsageReport {
  const usage = payload.usage
  const fiveHour = windowOf(usage?.rolling)
  const weekly = windowOf(usage?.weekly)
  const monthly = windowOf(usage?.monthly)
  return {
    windows: {
      ...(fiveHour === undefined ? {} : { fiveHour }),
      ...(weekly === undefined ? {} : { weekly }),
      ...(monthly === undefined ? {} : { monthly }),
    },
  }
}

export interface UsageReader {
  (provider: string, key?: string): Promise<UsageResult | undefined>
  /** Drop the cache so the next read hits the endpoint. */
  clear(): void
}

function fingerprint(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

/** Cached reader for the quota endpoint. Display failures are fail-open. */
export function createUsageReader(
  config: () => ResolvedConfig,
  resolveKey: KeyResolver,
  fetchImpl?: typeof fetch,
): UsageReader {
  const resolvedFetch: typeof fetch = fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  const cache = new Map<string, UsageResult>()
  const inFlight = new Map<string, Promise<UsageResult>>()
  /** Last successful reading per key, kept across explicit cache clears. */
  const lastSuccess = new Map<string, UsageResult>()

  const read = async (provider: string, explicitKey?: string): Promise<UsageResult | undefined> => {
    if (provider !== GO_PROVIDER && provider !== LEGACY_GO_PROVIDER) return undefined
    const current = config()
    let key: string
    if (explicitKey !== undefined && explicitKey !== '') {
      key = explicitKey
    } else {
      try {
        key = (await resolveKey(provider)).key
      } catch {
        return { error: 'no credential', keyStatus: 'missing', checkedAt: Date.now() }
      }
    }
    const cacheKey = `${provider}:${fingerprint(key)}`
    const cached = cache.get(cacheKey)
    if (cached !== undefined) {
      const ttl = cached.report === undefined || cached.stale === true
        ? FAILURE_TTL_MS
        : current.usageRefreshMs
      if (Date.now() - cached.checkedAt < ttl) return cached
    }
    const pending = inFlight.get(cacheKey)
    if (pending !== undefined) return pending

    const request = (async (): Promise<UsageResult> => {
      const startedAt = Date.now()
      const signal = AbortSignal.timeout(USAGE_TIMEOUT_MS)
      const latency = (): number => Math.max(0, Date.now() - startedAt)
      let fresh: UsageResult
      try {
        let response: Response | undefined
        let lastNetworkError: unknown
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            response = await resolvedFetch(current.usageUrl, {
              headers: {
                authorization: `Bearer ${key}`,
                accept: 'application/json',
                'user-agent': current.userAgent,
                'x-opencode-session': 'dsh_usage',
              },
              signal,
            })
            break
          } catch (error) {
            lastNetworkError = error
            if (signal.aborted || attempt === 1) throw error
            await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
          }
        }
        if (response === undefined) throw lastNetworkError ?? new Error('usage request failed')
        if (response.status === 401 || response.status === 403) {
          const body = await response.text().catch(() => '')
          fresh = {
            error: 'usage endpoint rejected the key (inference may still work)',
            keyStatus: /expired/i.test(body) ? 'expired' : 'invalid',
            latencyMs: latency(),
            checkedAt: Date.now(),
          }
        } else if (!response.ok) {
          fresh = {
            error: `usage endpoint returned HTTP ${response.status}`,
            keyStatus: 'unavailable',
            latencyMs: latency(),
            checkedAt: Date.now(),
          }
        } else {
          const payload = await response.json() as UsagePayload
          fresh = {
            report: normalizeUsage(payload),
            keyStatus: 'ok',
            latencyMs: latency(),
            checkedAt: Date.now(),
          }
        }
      } catch (error) {
        fresh = {
          error: error instanceof Error ? error.message : 'usage request failed',
          keyStatus: 'unavailable',
          latencyMs: latency(),
          checkedAt: Date.now(),
        }
      }

      const previous = cached?.report !== undefined ? cached : lastSuccess.get(cacheKey)
      if (fresh.report === undefined && previous?.report !== undefined) {
        const stale: UsageResult = {
          ...fresh,
          report: previous.report,
          stale: true,
          lastSuccessAt: previous.lastSuccessAt ?? previous.checkedAt,
        }
        cache.set(cacheKey, stale)
        return stale
      }
      const next = fresh.report === undefined
        ? fresh
        : { ...fresh, stale: false, lastSuccessAt: fresh.checkedAt }
      if (next.report !== undefined) lastSuccess.set(cacheKey, next)
      cache.set(cacheKey, next)
      return next
    })()

    inFlight.set(cacheKey, request)
    try {
      return await request
    } finally {
      inFlight.delete(cacheKey)
    }
  }

  read.clear = (): void => { cache.clear() }
  return read
}
