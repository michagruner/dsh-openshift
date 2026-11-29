import type { IncomingMessage, ServerResponse } from 'node:http'

import type { Context } from '@deepseek-ai/cordis'
import { credentialRef, type CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-settings'

import type { OpenCodeAdapter } from './adapter.ts'
import { adminAllowed } from './admin-auth.ts'
import { effectiveModel, modelVisible, clearCatalogCache, catalogStatus, catalogReleaseDate, isNewRelease, livePricingFor } from './catalog.ts'
import { readModelAnalytics, type AnalyticsReport } from './analytics.ts'
import { authorityHostname, isLocalHostname, sameOrigin } from './local-host.ts'
import { NS, type Config, type ResolvedConfig } from './config.ts'
import { addManagedCredentialRef, readManagedCredentialRefs, removeManagedCredentialRef } from './managed-credentials.ts'
import { CONSOLE_PROVIDER, GO_PROVIDER } from './provider-ids.ts'
import { normalizeProxyUrl, normalizeProxyUsername } from './proxy.ts'
import { publicConfig } from './routes-public.ts'
import { cleanAccounts, cleanBooleanRecord, cleanModelAccountRules, cleanNonNegativeNumberRecord, cleanNumberRecord, cleanStringArray, cleanTransports } from './routes-values.ts'
import { readOpenCodeAuthKey, listOpenCodeAuthEntries, type KeyPool } from './credentials.ts'
import type { RequestHeatmap } from './request-log.ts'
import { limitsFor } from './subscription-limits.ts'
import type { UsageKeyStatus, UsageReader } from './usage.ts'

const MAX_BODY_BYTES = 256 * 1024
const CONNECTION_ADMITTED = Symbol('dsh-opencode-connection-admitted')

type AdmittedRequest = IncomingMessage & { [CONNECTION_ADMITTED]?: true }
export type ConnectionAdmission = { peer: unknown } | { rejection: 401 | 403 }

export interface RouteDeps {
  readonly config: () => ResolvedConfig
  readonly adapter: OpenCodeAdapter
  readonly pool: KeyPool
  readonly usage: UsageReader
  readonly analytics?: (days: number) => Promise<AnalyticsReport>
  readonly heatmap?: (days: number) => Promise<RequestHeatmap>
  readonly refreshTui?: () => void
  readonly syncRoutes?: () => void
  readonly adminToken?: () => string
  /** DSH signed-session admission; when present it replaces the legacy guard. */
  readonly admit?: (request: IncomingMessage) => ConnectionAdmission
  readonly warn?: (message: string) => void
  /** Test seam; defaults to the local managed-credentials registry. */
  readonly managedPath?: string
}

type UsageValue = Awaited<ReturnType<UsageReader>> | null

export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message)
  }
}

export function statusToCode(status: number): string {
  switch (status) {
    case 400: return 'BAD_REQUEST'
    case 401: return 'UNAUTHORIZED'
    case 403: return 'FORBIDDEN'
    case 404: return 'NOT_FOUND'
    case 405: return 'METHOD_NOT_ALLOWED'
    case 409: return 'CONFLICT'
    case 413: return 'PAYLOAD_TOO_LARGE'
    case 415: return 'UNSUPPORTED_MEDIA_TYPE'
    case 503: return 'SERVICE_UNAVAILABLE'
    default: return 'INTERNAL_ERROR'
  }
}

function errorJson(res: ServerResponse, status: number, error: string, code?: string, extra?: Record<string, unknown>): void {
  json(res, status, {
    error,
    code: code ?? statusToCode(status),
    ...extra,
  })
}

function fail(res: ServerResponse, error: unknown, fallback: string, fallbackCode?: string): void {
  const status = error instanceof HttpError ? error.status : 500
  const message = error instanceof HttpError ? error.message : fallback
  const code = error instanceof HttpError
    ? (error.code ?? statusToCode(status))
    : (fallbackCode ?? 'INTERNAL_ERROR')
  errorJson(res, status, message, code)
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(value))
}

function allowedOrigin(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site']
  if (site !== undefined && site !== 'same-origin' && site !== 'none') {
    return false
  }
  const host = req.headers.host
  if (host === undefined || host === '') return false
  const origin = req.headers.origin
  if (origin !== undefined && origin !== '' && !sameOrigin(host, origin)) {
    return false
  }
  const referer = req.headers.referer
  if (referer !== undefined && referer !== '' && !sameOrigin(host, referer)) {
    return false
  }
  return true
}

/**
 * DNS rebinding keeps the browser's `Host` pointing at the attacker's name
 * while the socket reaches loopback. A trusted Host must therefore be either
 * loopback or one of this machine's literal interface addresses; a hostname
 * cannot pass on same-origin checks alone.
 */
function trustedHost(req: IncomingMessage): boolean {
  if ((req as AdmittedRequest)[CONNECTION_ADMITTED] === true) return true
  const hostname = authorityHostname(req.headers.host)
  return hostname !== undefined && isLocalHostname(hostname)
}

function writeOrigin(req: IncomingMessage): boolean {
  const host = req.headers.host
  const source = req.headers.origin ?? req.headers.referer
  if (host === undefined || source === undefined || source === '') return false
  return sameOrigin(host, source)
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'payload too large', 'PAYLOAD_TOO_LARGE')
    chunks.push(buffer)
  }
  if (size === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new HttpError(400, 'invalid JSON body', 'BAD_REQUEST')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'body must be a JSON object', 'BAD_REQUEST')
  }
  return parsed as Record<string, unknown>
}

function requirePost(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method !== 'POST') {
    errorJson(res, 405, 'POST required', 'METHOD_NOT_ALLOWED')
    return false
  }
  if (!trustedHost(req)) {
    errorJson(res, 403, 'non-local Host refused', 'FORBIDDEN')
    return false
  }
  if (!writeOrigin(req)) {
    errorJson(res, 403, 'same-origin Origin or Referer required', 'FORBIDDEN')
    return false
  }
  const site = req.headers['sec-fetch-site']
  if (site !== undefined && site !== 'same-origin' && site !== 'none') {
    errorJson(res, 403, 'cross-site request refused', 'FORBIDDEN')
    return false
  }
  const type = req.headers['content-type'] ?? ''
  if (!type.includes('application/json')) {
    errorJson(res, 415, 'application/json required', 'UNSUPPORTED_MEDIA_TYPE')
    return false
  }
  return true
}

function getSettings(ctx: Context): { describe?: (options?: { redactSecrets?: boolean }) => Array<{ ns: string; revision?: number }>; mutate?: (ns: string, ops: Array<{ op: 'set' | 'unset'; path: string[]; value?: unknown }>, revision?: number) => Promise<void>; writable?: boolean } | undefined {
  return ctx.get('settings') as never
}

function getCredentials(ctx: Context): CredentialProvider | undefined {
  return ctx.get('credentials') as CredentialProvider | undefined
}

function ownedCredentialRefs(config: ResolvedConfig): Set<string> {
  return new Set([
    config.apiKeyEnv,
    config.proxyPasswordRef,
    ...config.accounts
      .map((account) => typeof account.apiKeyEnv === 'string' ? account.apiKeyEnv.trim() : '')
      .filter((ref) => ref !== ''),
  ])
}

function settingsRevision(ctx: Context): number | undefined {
  const settings = getSettings(ctx)
  try {
    return settings?.describe?.({ redactSecrets: true }).find((row) => row.ns === NS)?.revision
  } catch {
    return undefined
  }
}

function validateEndpoint(value: unknown, allowCustom: boolean): string {
  if (typeof value !== 'string' || value.trim() === '') return ''
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    throw new HttpError(400, 'endpoint must be a valid URL')
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1'
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new HttpError(400, 'endpoint must use https://')
  }
  const opencode = url.hostname === 'opencode.ai' || url.hostname.endsWith('.opencode.ai')
  if (!allowCustom && !opencode) {
    throw new HttpError(400, 'custom endpoints require allowCustomEndpoints')
  }
  return url.href
}

/** Credential refs this plugin may write to or resolve from request input. */
const PLUGIN_REF_PATTERN = /^OPENCODE_[A-Z0-9_]*$/

function refAllowed(value: unknown, allowed: ReadonlySet<string>): value is string {
  if (typeof value !== 'string') return false
  const ref = value.trim()
  if (ref === '') return false
  return allowed.has(ref) || PLUGIN_REF_PATTERN.test(ref)
}

function configOps(
  patch: Record<string, unknown>,
  allowCustomEndpoints: boolean,
  allowedRefs: ReadonlySet<string>,
): Array<{ op: 'set' | 'unset'; path: string[]; value?: unknown }> {
  const ops: Array<{ op: 'set' | 'unset'; path: string[]; value?: unknown }> = []
  const set = (field: keyof Config, value: unknown): void => {
    if (value === null || value === undefined) ops.push({ op: 'unset', path: [field] })
    else ops.push({ op: 'set', path: [field], value })
  }
  if ('apiKeyEnv' in patch) {
    const value = patch.apiKeyEnv
    if (value !== null && value !== undefined && !refAllowed(value, allowedRefs)) {
      throw new HttpError(400, 'credential ref is not owned by this plugin', 'BAD_REQUEST')
    }
    set('apiKeyEnv', typeof value === 'string' ? value.trim() : value)
  }
  if ('apiBase' in patch) set('apiBase', validateEndpoint(patch.apiBase, allowCustomEndpoints))
  if ('goApiBase' in patch) set('goApiBase', validateEndpoint(patch.goApiBase, allowCustomEndpoints))
  if ('goZenBase' in patch) set('goZenBase', validateEndpoint(patch.goZenBase, allowCustomEndpoints))
  if ('usageUrl' in patch) set('usageUrl', validateEndpoint(patch.usageUrl, allowCustomEndpoints))
  if ('allowCustomEndpoints' in patch) set('allowCustomEndpoints', patch.allowCustomEndpoints === true)
  if ('openCodeAuthEntry' in patch) set('openCodeAuthEntry', patch.openCodeAuthEntry)
  if ('requestTimeoutMs' in patch) set('requestTimeoutMs', patch.requestTimeoutMs)
  if ('streamIdleTimeoutMs' in patch) set('streamIdleTimeoutMs', patch.streamIdleTimeoutMs)
  if ('requestPreparationTimeoutMs' in patch) set('requestPreparationTimeoutMs', patch.requestPreparationTimeoutMs)
  if ('maxImages' in patch) set('maxImages', patch.maxImages)
  if ('maxTools' in patch) set('maxTools', patch.maxTools)
  if ('maxRequestImageBytes' in patch) set('maxRequestImageBytes', patch.maxRequestImageBytes)
  if ('requestImagePixelBudget' in patch) set('requestImagePixelBudget', patch.requestImagePixelBudget)
  if ('requestImageMaxBytes' in patch) set('requestImageMaxBytes', patch.requestImageMaxBytes)
  if ('proxyUrl' in patch) set('proxyUrl', normalizeProxyUrl(typeof patch.proxyUrl === 'string' ? patch.proxyUrl : ''))
  if ('proxyUsername' in patch) set('proxyUsername', normalizeProxyUsername(typeof patch.proxyUsername === 'string' ? patch.proxyUsername : ''))
  if ('proxyPasswordRef' in patch) {
    const value = patch.proxyPasswordRef
    if (value !== null && value !== undefined && !refAllowed(value, allowedRefs)) {
      throw new HttpError(400, 'credential ref is not owned by this plugin', 'BAD_REQUEST')
    }
    set('proxyPasswordRef', typeof value === 'string' ? value.trim() : value)
  }
  if ('goEnabled' in patch) set('goEnabled', patch.goEnabled === true)
  if ('consoleEnabled' in patch) set('consoleEnabled', patch.consoleEnabled === true)
  if ('catalogRefreshMinutes' in patch) set('catalogRefreshMinutes', patch.catalogRefreshMinutes)
  if ('commandLocale' in patch) set('commandLocale', patch.commandLocale === 'zh' ? 'zh' : 'en')
  if ('visibleModels' in patch) set('visibleModels', cleanStringArray(patch.visibleModels))
  if ('modelVisibility' in patch) set('modelVisibility', cleanBooleanRecord(patch.modelVisibility))
  if ('filterModelsByPlan' in patch) set('filterModelsByPlan', patch.filterModelsByPlan === true)
  if ('modelTransports' in patch) set('modelTransports', cleanTransports(patch.modelTransports))
  if ('contextWindow' in patch) set('contextWindow', patch.contextWindow)
  if ('contextWindowOverrides' in patch) set('contextWindowOverrides', cleanNumberRecord(patch.contextWindowOverrides))
  if ('maxOutputTokens' in patch) set('maxOutputTokens', patch.maxOutputTokens)
  if ('maxOutputTokensOverrides' in patch) set('maxOutputTokensOverrides', cleanNonNegativeNumberRecord(patch.maxOutputTokensOverrides))
  if ('accounts' in patch) {
    const accounts = cleanAccounts(patch.accounts).filter((account) =>
      account.apiKeyEnv === '' || refAllowed(account.apiKeyEnv, allowedRefs))
    set('accounts', accounts)
  }
  if ('modelAccountRules' in patch) set('modelAccountRules', cleanModelAccountRules(patch.modelAccountRules))
  if ('quotaFallbackModel' in patch) set('quotaFallbackModel', patch.quotaFallbackModel)
  if ('autoSwitch' in patch) set('autoSwitch', patch.autoSwitch === true)
  if ('stickySession' in patch) set('stickySession', patch.stickySession === true)
  if ('activeAccount' in patch) set('activeAccount', patch.activeAccount)
  if ('usageDisplay' in patch) {
    const value = patch.usageDisplay
    if (value === 'auto' || value === 'always' || value === 'off') set('usageDisplay', value)
  }
  if ('showSidebarQuota' in patch) set('showSidebarQuota', patch.showSidebarQuota === true)
  if ('showSwitchNotice' in patch) set('showSwitchNotice', patch.showSwitchNotice === true)
  if ('userAgent' in patch) set('userAgent', patch.userAgent)
  return ops
}

async function buildState(ctx: Context, deps: RouteDeps): Promise<Record<string, unknown>> {
  const config = deps.config()
  const credentials = getCredentials(ctx)
  let keyInfo: { configured: boolean; writable: boolean; source?: string } = {
    configured: false,
    writable: false,
  }
  if (credentials !== undefined) {
    try {
      const info = await credentials.describe(credentialRef(config.apiKeyEnv))
      keyInfo = {
        configured: info.configured,
        writable: info.writable,
        ...(info.source === undefined ? {} : { source: info.source }),
      }
    } catch (error) {
      void error
      // An invalid reference is reported as unconfigured.
    }
  }

  let proxyConfigured = false
  if (config.proxyUsername !== '' && credentials !== undefined) {
    try {
      proxyConfigured = (await credentials.describe(credentialRef(config.proxyPasswordRef))).configured
    } catch {
      proxyConfigured = false
    }
  }

  const resolved = await deps.pool.resolveAll(GO_PROVIDER).catch((error) => {
    deps.warn?.(`failed to resolve accounts in /state: ${(error as Error)?.message ?? error}`)
    return []
  })
  if (!keyInfo.configured) {
    keyInfo = { ...keyInfo, configured: resolved.length > 0 }
  }

  // One usage read per distinct key: labels may share a credential.
  const usageByKey = new Map<string, UsageValue>()
  await Promise.all([...new Set(resolved.map((entry) => entry.key))].map(async (key) => {
    const result = await deps.usage(GO_PROVIDER, key)
    usageByKey.set(key, result ?? null)
  }))
  const usageByLabel = new Map<string, UsageValue>()
  for (const entry of resolved) {
    usageByLabel.set(entry.label ?? 'default', usageByKey.get(entry.key) ?? null)
  }

  const managedRefs = await readManagedCredentialRefs(deps.managedPath)
  const slots = [
    { label: 'default', ref: config.apiKeyEnv, default: true },
    ...config.accounts.map((account, index) => ({
      label: typeof account.label === 'string' && account.label.trim() !== ''
        ? account.label.trim()
        : `account-${index + 2}`,
      ref: typeof account.apiKeyEnv === 'string' ? account.apiKeyEnv.trim() : '',
      default: false,
    })),
  ]
  let activeLabel = ''
  for (const entry of resolved) {
    if (deps.adapter.accountHealth(entry.key) === undefined) {
      activeLabel = entry.label ?? 'default'
      break
    }
  }
  const keyByLabel = new Map(resolved.map((entry) => [entry.label ?? 'default', entry]))
  const accounts: Array<{
    label: string
    ref: string
    default: boolean
    configured: boolean
    source: string
    active: boolean
    coolingUntil: number
    mark: string
    keyStatus: UsageKeyStatus | 'unchecked'
    usage: UsageValue
    managed: boolean
  }> = []
  for (const slot of slots) {
    let configured = false
    let source = ''
    if (slot.ref !== '' && credentials !== undefined) {
      try {
        const info = await credentials.describe(credentialRef(slot.ref))
        configured = info.configured
        source = info.source ?? ''
      } catch (error) {
        void error
        // An invalid reference is reported as unconfigured.
      }
    }
    const hit = keyByLabel.get(slot.label)
    if (!configured && hit !== undefined) {
      configured = true
      source = hit.source
    }
    const health = hit === undefined ? undefined : deps.adapter.accountHealth(hit.key)
    const usage = hit === undefined ? null : usageByLabel.get(slot.label) ?? null
    const keyStatus: UsageKeyStatus | 'unchecked' = !configured
      ? 'missing'
      : health?.reason === 'invalid-credential'
        ? 'invalid'
        : usage?.keyStatus ?? 'unchecked'
    accounts.push({
      ...slot,
      configured,
      source,
      active: activeLabel === slot.label,
      coolingUntil: health?.coolingUntil ?? 0,
      mark: health?.reason ?? '',
      keyStatus,
      usage,
      managed: slot.ref !== '' && managedRefs.has(slot.ref),
    })
  }

  const listingProvider = config.goEnabled ? GO_PROVIDER : CONSOLE_PROVIDER
  let models: Array<Record<string, unknown>> = []
  try {
    const listed = await deps.adapter.listModels(listingProvider, { unfiltered: true })
    models = listed.map((model) => {
      const meta = effectiveModel(model.id, config)
      return {
        id: model.id,
        name: model.name,
        description: model.description ?? '',
        transport: meta.transport,
        contextWindow: meta.contextWindow,
        maxTokens: meta.maxTokens,
        free: meta.free,
        cost: meta.cost,
        limits: limitsFor(model.id) ?? null,
        input: meta.input,
        reasoning: meta.reasoning,
        visible: modelVisible(model.id, config),
        ...(catalogReleaseDate(listingProvider, model.id, config) === undefined
          ? {}
          : { releaseDate: catalogReleaseDate(listingProvider, model.id, config) }),
        isNew: isNewRelease(catalogReleaseDate(listingProvider, model.id, config)),
      }
    })
  } catch {
    models = []
  }

  const displayEntry = resolved.find((entry) => (entry.label ?? 'default') === activeLabel) ?? resolved[0]
  const usage = displayEntry === undefined
    ? null
    : usageByLabel.get(displayEntry.label ?? 'default') ?? null
  return {
    config: publicConfig(config),
    key: keyInfo,
    proxy: {
      configured: proxyConfigured,
      username: config.proxyUsername,
      passwordRef: config.proxyPasswordRef,
    },
    accounts,
    models,
    catalog: catalogStatus(listingProvider, config, models.length),
    usage: usage ?? null,
    service: {
      ...(usage?.checkedAt === undefined ? {} : { usageCheckedAt: usage.checkedAt }),
      ...(usage?.latencyMs === undefined ? {} : { usageLatencyMs: usage.latencyMs }),
      ...(usage?.error === undefined ? {} : { usageError: 'usage unavailable' }),
      ...(usage?.stale === true ? { usageStale: true } : {}),
    },
    routing: deps.adapter.routingTrace(),
    auth: {
      entry: config.openCodeAuthEntry,
      hasStoredKey: (await readOpenCodeAuthKey(config.openCodeAuthEntry)) !== undefined,
      entries: await listOpenCodeAuthEntries(),
    },
    revision: settingsRevision(ctx),
  }
}

/** Register the Host HTTP surface consumed by the browser settings page. */
export function applyRoutes(ctx: Context, web: WebServer, deps: RouteDeps): void {
  const disposers: Array<() => void> = []

  const route = (path: string, handler: WebRoute['handler']): void => {
    disposers.push(web.register({
      kind: 'exact',
      path,
      handler: async (req, res) => {
        if (deps.admit !== undefined) {
          const admitted = deps.admit(req)
          if ('rejection' in admitted) {
            errorJson(res, admitted.rejection, 'DSH session admission rejected', 'FORBIDDEN')
            return
          }
          ;(req as AdmittedRequest)[CONNECTION_ADMITTED] = true
        } else if (!adminAllowed(req, deps.adminToken?.() ?? '')) {
          errorJson(res, 401, 'admin token required', 'ADMIN_TOKEN_REQUIRED', { authRequired: true })
          return
        }
        await handler(req, res)
      },
    }))
  }

  route('/dsh-opencode/state', async (req, res) => {
    if (req.method !== 'GET') {
      errorJson(res, 405, 'GET required', 'METHOD_NOT_ALLOWED')
      return
    }
    if (!trustedHost(req)) {
      errorJson(res, 403, 'non-local Host refused', 'FORBIDDEN')
      return
    }
    if (!allowedOrigin(req)) {
      errorJson(res, 403, 'cross-origin request refused', 'FORBIDDEN')
      return
    }
    try {
      json(res, 200, await buildState(ctx, deps))
    } catch (error) {
      fail(res, error, 'state failed')
    }
  })

  route('/dsh-opencode/notices', async (req, res) => {
    if (req.method !== 'GET') {
      errorJson(res, 405, 'GET required', 'METHOD_NOT_ALLOWED')
      return
    }
    if (!trustedHost(req)) {
      errorJson(res, 403, 'non-local Host refused', 'FORBIDDEN')
      return
    }
    if (!allowedOrigin(req)) {
      errorJson(res, 403, 'cross-origin request refused', 'FORBIDDEN')
      return
    }
    const enabled = deps.config().showSwitchNotice === true
    json(res, 200, {
      enabled,
      events: enabled ? deps.adapter.routingTrace() : [],
    })
  })

  route('/dsh-opencode/health', async (req, res) => {
    if (req.method !== 'GET') {
      errorJson(res, 405, 'GET required', 'METHOD_NOT_ALLOWED')
      return
    }
    if (!trustedHost(req)) {
      errorJson(res, 403, 'non-local Host refused', 'FORBIDDEN')
      return
    }
    if (!allowedOrigin(req)) {
      errorJson(res, 403, 'cross-origin request refused', 'FORBIDDEN')
      return
    }
    try {
      const config = deps.config()
      const models = await deps.adapter.listModels(GO_PROVIDER, { unfiltered: true }).catch((error) => {
        deps.warn?.(`failed to list models in /health: ${(error as Error)?.message ?? error}`)
        return []
      })
      json(res, 200, {
        ok: true,
        providers: [CONSOLE_PROVIDER, GO_PROVIDER],
        accounts: config.accounts.length + 1,
        models: models.length,
      })
    } catch (error) {
      fail(res, error, 'health failed')
    }
  })

  route('/dsh-opencode/analytics', async (req, res) => {
    if (req.method !== 'GET') {
      errorJson(res, 405, 'GET required', 'METHOD_NOT_ALLOWED')
      return
    }
    if (!trustedHost(req)) {
      errorJson(res, 403, 'non-local Host refused', 'FORBIDDEN')
      return
    }
    if (!allowedOrigin(req)) {
      errorJson(res, 403, 'cross-origin request refused', 'FORBIDDEN')
      return
    }
    const rawUrl = req.url ?? '/'
    const safePath = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`
    const url = new URL(safePath, 'http://127.0.0.1')
    const requested = Number(url.searchParams.get('days') ?? '30')
    const days = Number.isFinite(requested) ? Math.max(1, Math.min(365, Math.trunc(requested))) : 30
    try {
      const report = deps.analytics === undefined
        ? await readModelAnalytics(days, (provider, model) => livePricingFor(provider, model, deps.config()))
        : await deps.analytics(days)
      const heatmap = deps.heatmap === undefined ? undefined : await deps.heatmap(days)
      json(res, 200, heatmap === undefined ? report : { ...report, heatmap })
    } catch (error) {
      fail(res, error, 'analytics failed')
    }
  })

  route('/dsh-opencode/config', async (req, res) => {
    if (!requirePost(req, res)) return
    const settings = getSettings(ctx)
    if (settings?.mutate === undefined) {
      errorJson(res, 503, 'settings service unavailable', 'SERVICE_UNAVAILABLE')
      return
    }
    if (settings.writable === false) {
      errorJson(res, 403, 'settings are read-only', 'FORBIDDEN')
      return
    }
    try {
      const body = await readJson(req)
      const patch = typeof body.patch === 'object' && body.patch !== null && !Array.isArray(body.patch)
        ? body.patch as Record<string, unknown>
        : body
      const allowedRefs = new Set([
        ...ownedCredentialRefs(deps.config()),
        ...await readManagedCredentialRefs(deps.managedPath),
      ])
      // Enabling custom endpoints is a separate write: a patch cannot both
      // repoint an endpoint and opt out of the opencode.ai restriction.
      const ops = configOps(patch, deps.config().allowCustomEndpoints, allowedRefs)
      if (ops.length === 0) {
        errorJson(res, 400, 'no known fields in patch', 'BAD_REQUEST')
        return
      }
      const revision = typeof body.revision === 'number' && Number.isInteger(body.revision)
        ? body.revision
        : settingsRevision(ctx)
      await settings.mutate(NS, ops, revision)
      deps.usage.clear()
      deps.refreshTui?.()
      deps.syncRoutes?.()
      json(res, 200, { ok: true })
    } catch (error) {
      if (error instanceof HttpError) {
        fail(res, error, 'config write failed')
        return
      }
      const message = error instanceof Error ? error.message : 'config write failed'
      const conflict = /revision|conflict|stale/i.test(message)
      errorJson(res, conflict ? 409 : 500, conflict ? 'settings revision conflict' : 'config write failed', conflict ? 'SETTINGS_CONFLICT' : 'INTERNAL_ERROR')
    }
  })

  route('/dsh-opencode/key', async (req, res) => {
    if (!requirePost(req, res)) return
    const credentials = getCredentials(ctx)
    if (credentials === undefined) {
      errorJson(res, 503, 'credentials service unavailable', 'SERVICE_UNAVAILABLE')
      return
    }
    try {
      const body = await readJson(req)
      const refName = typeof body.ref === 'string' && body.ref.trim() !== ''
        ? body.ref.trim()
        : deps.config().apiKeyEnv
      if (!ownedCredentialRefs(deps.config()).has(refName)) {
        errorJson(res, 400, 'credential ref is not owned by this plugin', 'BAD_REQUEST')
        return
      }
      const key = typeof body.key === 'string' ? body.key.trim() : ''
      if (key === '') {
        errorJson(res, 400, 'key is required', 'BAD_REQUEST')
        return
      }
      await credentials.set(credentialRef(refName), key)
      await addManagedCredentialRef(refName, deps.managedPath)
      json(res, 200, { ok: true, ref: refName })
    } catch (error) {
      fail(res, error, 'key write failed')
    }
  })

  route('/dsh-opencode/key/clear', async (req, res) => {
    if (!requirePost(req, res)) return
    const credentials = getCredentials(ctx)
    if (credentials === undefined) {
      errorJson(res, 503, 'credentials service unavailable', 'SERVICE_UNAVAILABLE')
      return
    }
    try {
      const body = await readJson(req)
      const refName = typeof body.ref === 'string' && body.ref.trim() !== ''
        ? body.ref.trim()
        : deps.config().apiKeyEnv
      const managed = await readManagedCredentialRefs(deps.managedPath)
      const owned = ownedCredentialRefs(deps.config())
      if (!owned.has(refName) && !managed.has(refName)) {
        errorJson(res, 400, 'credential ref is not owned by this plugin', 'BAD_REQUEST')
        return
      }
      const currentConfig = deps.config()
      const stillUsed = new Set([
        currentConfig.apiKeyEnv,
        currentConfig.proxyPasswordRef,
        ...currentConfig.accounts
          .map((account) => typeof account.apiKeyEnv === 'string' ? account.apiKeyEnv.trim() : '')
          .filter((ref) => ref !== ''),
      ])
      const auxiliaryUsing = currentConfig.accounts
        .map((account) => typeof account.apiKeyEnv === 'string' ? account.apiKeyEnv.trim() : '')
        .filter((ref) => ref !== '')
      const isSharedWithAuxiliary = auxiliaryUsing.includes(refName) || currentConfig.proxyPasswordRef === refName
      if (body.ref !== undefined ? stillUsed.has(refName) : isSharedWithAuxiliary) {
        errorJson(res, 400, 'credential ref is still in use by another account', 'BAD_REQUEST')
        return
      }
      await credentials.unset(credentialRef(refName))
      await removeManagedCredentialRef(refName, deps.managedPath)
      json(res, 200, { ok: true, ref: refName })
    } catch (error) {
      fail(res, error, 'key clear failed')
    }
  })

  route('/dsh-opencode/proxy-password', async (req, res) => {
    if (!requirePost(req, res)) return
    const credentials = getCredentials(ctx)
    if (credentials === undefined) {
      errorJson(res, 503, 'credentials service unavailable', 'SERVICE_UNAVAILABLE')
      return
    }
    try {
      const body = await readJson(req)
      const password = typeof body.password === 'string' ? body.password : ''
      if (password === '') {
        errorJson(res, 400, 'proxy password is required', 'BAD_REQUEST')
        return
      }
      const refName = deps.config().proxyPasswordRef
      await credentials.set(credentialRef(refName), password)
      await addManagedCredentialRef(refName, deps.managedPath)
      json(res, 200, { ok: true, ref: refName })
    } catch (error) {
      fail(res, error, 'proxy password write failed')
    }
  })

  route('/dsh-opencode/proxy-password/clear', async (req, res) => {
    if (!requirePost(req, res)) return
    const credentials = getCredentials(ctx)
    if (credentials === undefined) {
      errorJson(res, 503, 'credentials service unavailable', 'SERVICE_UNAVAILABLE')
      return
    }
    try {
      const refName = deps.config().proxyPasswordRef
      await credentials.unset(credentialRef(refName))
      await removeManagedCredentialRef(refName, deps.managedPath)
      json(res, 200, { ok: true, ref: refName })
    } catch (error) {
      fail(res, error, 'proxy password clear failed')
    }
  })

  route('/dsh-opencode/auth-import', async (req, res) => {
    if (!requirePost(req, res)) return
    const credentials = getCredentials(ctx)
    if (credentials === undefined) {
      errorJson(res, 503, 'credentials service unavailable', 'SERVICE_UNAVAILABLE')
      return
    }
    try {
      const body = await readJson(req)
      const entry = typeof body.entry === 'string' && body.entry.trim() !== ''
        ? body.entry.trim()
        : deps.config().openCodeAuthEntry
      const ref = typeof body.ref === 'string' && body.ref.trim() !== ''
        ? body.ref.trim()
        : deps.config().apiKeyEnv
      if (!ownedCredentialRefs(deps.config()).has(ref)) {
        errorJson(res, 400, 'credential ref is not owned by this plugin', 'BAD_REQUEST')
        return
      }
      const key = await readOpenCodeAuthKey(entry)
      if (key === undefined) {
        json(res, 404, { error: `no key in auth.json entry "${entry}"` })
        return
      }
      await credentials.set(credentialRef(ref), key)
      await addManagedCredentialRef(ref, deps.managedPath)
      json(res, 200, { ok: true, entry, ref })
    } catch (error) {
      fail(res, error, 'import failed')
    }
  })

  route('/dsh-opencode/refresh', async (req, res) => {
    if (!requirePost(req, res)) return
    deps.usage.clear()
    try {
      json(res, 200, await buildState(ctx, deps))
    } catch (error) {
      fail(res, error, 'refresh failed')
    }
  })

  route('/dsh-opencode/accounts/check', async (req, res) => {
    if (!requirePost(req, res)) return
    try {
      const body = await readJson(req)
      const label = typeof body.label === 'string' && body.label.trim() !== ''
        ? body.label.trim()
        : 'default'
      const entries = await deps.pool.resolveAll(GO_PROVIDER).catch((error) => {
        deps.warn?.(`failed to resolve accounts in /test: ${(error as Error)?.message ?? error}`)
        return []
      })
      const hit = entries.find((entry) => (entry.label ?? 'default') === label)
      if (hit === undefined) {
        json(res, 404, { error: `account "${label}" is not configured` })
        return
      }
      deps.usage.clear()
      const result = await deps.usage(GO_PROVIDER, hit.key)
      const keyStatus = result?.keyStatus ?? 'unchecked'
      json(res, 200, {
        ok: keyStatus === 'ok',
        keyStatus,
        ...(result?.error === undefined ? {} : { error: result.error }),
      })
    } catch (error) {
      fail(res, error, 'account check failed')
    }
  })

  route('/dsh-opencode/models/refresh', async (req, res) => {
    if (!requirePost(req, res)) return
    clearCatalogCache()
    try {
      json(res, 200, await buildState(ctx, deps))
    } catch (error) {
      fail(res, error, 'catalog refresh failed')
    }
  })

  route('/dsh-opencode/test', async (req, res) => {
    if (!requirePost(req, res)) return
    let body: Record<string, unknown>
    try {
      body = await readJson(req)
    } catch (error) {
      errorJson(res, 400, error instanceof Error ? error.message : 'invalid body', 'BAD_REQUEST')
      return
    }
    const provider = body.provider === CONSOLE_PROVIDER ? CONSOLE_PROVIDER : GO_PROVIDER
    let model = typeof body.model === 'string' ? body.model.trim() : ''
    if (model === '') {
      const listed = await deps.adapter.listModels(provider, { unfiltered: true }).catch((error) => {
        deps.warn?.(`failed to list models in /test: ${(error as Error)?.message ?? error}`)
        return []
      })
      model = listed[0]?.id ?? ''
    }
    if (model === '') {
      errorJson(res, 503, 'no models available for a test request', 'SERVICE_UNAVAILABLE')
      return
    }
    const started = Date.now()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 60_000)
    let text = ''
    let finish: unknown
    try {
      const options: GenerateOptions = {
        provider,
        model,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly: OK' }] }],
        maxTokens: 16,
        signal: controller.signal,
      }
      for await (const chunk of deps.adapter.stream(options)) {
        if (chunk.type === 'text-delta') text += chunk.text
        else if (chunk.type === 'finish') finish = chunk.reason
      }
      json(res, 200, {
        ok: true,
        model,
        provider,
        latencyMs: Date.now() - started,
        text: text.slice(0, 200),
        finish,
      })
    } catch (error) {
      json(res, 200, {
        ok: false,
        model,
        provider,
        latencyMs: Date.now() - started,
        error: controller.signal.aborted ? 'timeout' : 'test failed',
      })
    } finally {
      clearTimeout(timer)
    }
  })

  ctx.effect(() => () => {
    for (const dispose of disposers.splice(0)) dispose()
  }, 'dsh-opencode-provider: HTTP routes')
}
