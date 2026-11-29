import type { Context } from '@deepseek-ai/cordis'
// Type-only: pulls the `ctx.attachments` and `ctx.settings` service merges into this program.
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-settings'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'

import { OpenCodeAdapter } from './adapter.ts'
import { applyCommands } from './commands.ts'
import { Config, NS, resolveConfig, unwrapVolatileConfig } from './config.ts'
import { createKeyPool, openCodeAuthPath } from './credentials.ts'
import { registerPluginUpdater } from './plugin-updater.ts'
import { CONSOLE_PROVIDER, GO_PROVIDER } from './provider-ids.ts'
import { applyRoutes } from './routes.ts'
import { createProxyFetch } from './proxy.ts'
import { readRequestHeatmap } from './request-log.ts'
import { applyOpenCodeTuiSettings } from './tui-settings.ts'
import { createUsageReader } from './usage.ts'

export const name = '@local/dsh-opencode-vllm'
export const inject = ['llm']

export { Config }
export { OpenCodeAdapter }
export type { OpenCodeAdapterDeps } from './adapter.ts'
export type { Config as OpenCodeConfig, ResolvedConfig, TransportId } from './config.ts'
export type { ResolvedKey } from './credentials.ts'
export { createKeyPool } from './credentials.ts'
export { applyCommands } from './commands.ts'
export type { CommandDeps } from './commands.ts'
export { applyRoutes } from './routes.ts'
export type { RouteDeps } from './routes.ts'
export type { UsageReport, UsageResult, UsageWindow } from './usage.ts'
export { openCodeAuthPath }
export { normalizeUsage, createUsageReader } from './usage.ts'
export { openCodeSessionId } from './session-id.ts'
export { classifyResponseError } from './errors.ts'
export { clearCatalogCache, describeModel, effectiveModel } from './catalog.ts'

/**
 * Register both provider routes against the dsh `llm` service:
 *
 * - `opencode`    — Console / Zen pay-as-you-go.
 * - `opencode-go` — Go / Go Plus subscription (same API, Go base path, quotas).
 *
 * Requests resolve their key per call, so a changed credential reaches the
 * next request without a restart.
 */
export function apply(ctx: Context, config: Config): void {
  const current = () => resolveConfig(unwrapVolatileConfig(config))
  const adminToken = () => current().adminToken
    || launchEnvironmentOf(ctx).get('OPENCODE_ADMIN_TOKEN')?.value
    || ''
  const keys = createKeyPool(ctx, current)
  const proxy = createProxyFetch(
    () => current().proxyUrl,
    async () => {
      const config = current()
      let password = ''
      if (config.proxyUsername !== '') {
        const credentials = ctx.get('credentials') as {
          resolve?: (ref: ReturnType<typeof credentialRef>) => Promise<{ value: string } | undefined>
        } | undefined
        if (credentials?.resolve !== undefined) {
          try {
            password = (await credentials.resolve(credentialRef(config.proxyPasswordRef)))?.value ?? ''
          } catch {
            password = ''
          }
        }
      }
      return { username: config.proxyUsername, password }
    },
  )
  const usage = createUsageReader(current, (provider) => keys.resolve(provider), proxy.fetch)
  const adapter = new OpenCodeAdapter({
    config: current,
    resolveKey: (provider) => keys.resolve(provider),
    resolveKeys: (provider) => keys.resolveAll(provider),
    resolveAttachments: () => ctx.get('attachments'),
    fetchImpl: proxy.fetch,
    warn: (message) => ctx.logger('llm-opencode').warn(message),
  })
  ctx.effect(() => () => { void proxy.dispose() })

  const providersFor = (): string[] => {
    const config = current()
    return [
      ...(config.consoleEnabled ? [CONSOLE_PROVIDER] : []),
      ...(config.goEnabled ? [GO_PROVIDER] : []),
    ]
  }
  const entriesFor = (providers: readonly string[]) => [
    ...(providers.includes(CONSOLE_PROVIDER)
      ? [{ provider: CONSOLE_PROVIDER, displayName: 'OpenCode (plugin)', settingsNs: NS, settingsPath: [] }]
      : []),
    ...(providers.includes(GO_PROVIDER)
      ? [{ provider: GO_PROVIDER, displayName: 'vLLM (plugin)', settingsNs: NS, settingsPath: [] }]
      : []),
  ]
  const directory = ctx.llm.registerConfigurableProviders(entriesFor(providersFor()))
  const registration = ctx.llm.registerAdapter(providersFor(), adapter)
  const syncRoutes = (): void => {
    const providers = providersFor()
    registration.replace(providers)
    directory.replace(entriesFor(providers))
    ctx.logger('llm-opencode').info(`enabled providers: ${providers.join(', ')}`)
  }
  ctx.logger('llm-opencode').info(`registered providers: ${providersFor().join(', ')}`)

  // The plugin ships no custom UI yet; declaring that keeps SettingsForms from
  // publishing an auto-generated page for this entry. A profile without the
  // settings service keeps using the composition config `apply()` received.
  ctx.inject(['settings'], (settingsCtx) => {
    settingsCtx.settings.configure({ auto: false }, ctx.fiber)
  })

  ctx.inject(['commands'], (commandCtx) => {
    applyCommands(commandCtx, {
      config: current,
      pool: keys,
      usage,
      adapter,
      locale: () => current().commandLocale,
    })
  })

  let refreshTuiSettings: (() => void) | undefined
  ctx.inject(['tuiSettingsSections'], (tuiCtx) => {
    refreshTuiSettings = applyOpenCodeTuiSettings(tuiCtx, {
      ns: NS,
      title: 'vLLM',
      apiKeyRef: () => current().apiKeyEnv,
      accountSlots: () => [
        { id: 'default', label: 'default' },
        ...current().accounts.map((account, index) => ({
          id: typeof account.label === 'string' && account.label.trim() !== ''
            ? account.label.trim()
            : `account-${index + 2}`,
          label: typeof account.label === 'string' && account.label.trim() !== ''
            ? account.label.trim()
            : `account-${index + 2}`,
        })),
      ],
      visibleModels: () => current().visibleModels,
      proxyUrl: () => current().proxyUrl,
      activeAccount: () => current().activeAccount,
      filterModelsByPlan: () => current().filterModelsByPlan,
      quotaFallbackModel: () => current().quotaFallbackModel,
      autoSwitch: () => current().autoSwitch,
      stickySession: () => current().stickySession,
      usageDisplay: () => current().usageDisplay,
      showSidebarQuota: () => current().showSidebarQuota,
      showSwitchNotice: () => current().showSwitchNotice,
    })
  })

  ctx.inject(['webServer'], (webCtx) => {
    const connection = (webCtx as unknown as { get(name: string): unknown }).get('connection') as {
      admit?: (request: import('node:http').IncomingMessage) => import('./routes.ts').ConnectionAdmission
    } | undefined
    applyRoutes(webCtx, webCtx.webServer, {
      config: current,
      adapter,
      pool: keys,
      usage,
      heatmap: readRequestHeatmap,
      refreshTui: () => refreshTuiSettings?.(),
      syncRoutes,
      adminToken,
      ...(connection?.admit === undefined ? {} : { admit: (request: import('node:http').IncomingMessage) => connection.admit!(request) }),
    })
    webCtx.effect(() => registerPluginUpdater(webCtx, {
      endpoint: '/dsh-opencode/update',
      packageName: '@local/dsh-opencode-vllm',
      manifestUrl: new URL('../package.json', import.meta.url),
      adminToken,
    }), 'dsh-opencode-provider: plugin updater')
  })
}
