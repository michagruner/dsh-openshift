import type { CommandLocale, ResolvedConfig, TransportId, UsageDisplay } from './config.ts'

export interface PublicConfig {
  apiKeyEnv: string
  apiBase: string
  goApiBase: string
  goZenBase: string
  usageUrl: string
  allowCustomEndpoints: boolean
  openCodeAuthEntry: string
  requestTimeoutMs: number
  streamIdleTimeoutMs: number
  requestPreparationTimeoutMs: number
  maxImages: number
  maxTools: number
  maxRequestImageBytes: number
  requestImagePixelBudget: number
  requestImageMaxBytes: number
  proxyUrl: string
  proxyUsername: string
  proxyPasswordRef: string
  goEnabled: boolean
  consoleEnabled: boolean
  catalogRefreshMinutes: number
  commandLocale: CommandLocale
  visibleModels: readonly string[]
  modelVisibility: Readonly<Record<string, boolean>>
  filterModelsByPlan: boolean
  modelTransports: Readonly<Record<string, TransportId>>
  contextWindow: number | null
  contextWindowOverrides: Readonly<Record<string, number>>
  maxOutputTokens: number | null
  maxOutputTokensOverrides: Readonly<Record<string, number>>
  accounts: ReadonlyArray<{ label: string; apiKeyEnv: string }>
  modelAccountRules: ReadonlyArray<{ pattern: string; account: string }>
  quotaFallbackModel: string
  autoSwitch: boolean
  stickySession: boolean
  activeAccount: string
  usageRefreshMs: number
  usageDisplay: UsageDisplay
  showSidebarQuota: boolean
  showSwitchNotice: boolean
  userAgent: string
}

export function publicConfig(config: ResolvedConfig): PublicConfig {
  return {
    apiKeyEnv: config.apiKeyEnv,
    apiBase: config.apiBase,
    goApiBase: config.goApiBase,
    goZenBase: config.goZenBase,
    usageUrl: config.usageUrl,
    allowCustomEndpoints: config.allowCustomEndpoints,
    openCodeAuthEntry: config.openCodeAuthEntry,
    requestTimeoutMs: config.requestTimeoutMs,
    streamIdleTimeoutMs: config.streamIdleTimeoutMs,
    requestPreparationTimeoutMs: config.requestPreparationTimeoutMs,
    maxImages: config.maxImages,
    maxTools: config.maxTools,
    maxRequestImageBytes: config.maxRequestImageBytes,
    requestImagePixelBudget: config.requestImagePixelBudget,
    requestImageMaxBytes: config.requestImageMaxBytes,
    proxyUrl: config.proxyUrl,
    proxyUsername: config.proxyUsername,
    proxyPasswordRef: config.proxyPasswordRef,
    goEnabled: config.goEnabled,
    consoleEnabled: config.consoleEnabled,
    catalogRefreshMinutes: config.catalogRefreshMinutes,
    commandLocale: config.commandLocale,
    visibleModels: config.visibleModels,
    modelVisibility: config.modelVisibility,
    filterModelsByPlan: config.filterModelsByPlan,
    modelTransports: config.modelTransports,
    contextWindow: config.contextWindow ?? null,
    contextWindowOverrides: config.contextWindowOverrides,
    maxOutputTokens: config.maxOutputTokens ?? null,
    maxOutputTokensOverrides: config.maxOutputTokensOverrides,
    accounts: config.accounts.map((account) => ({
      label: typeof account.label === 'string' ? account.label : '',
      apiKeyEnv: typeof account.apiKeyEnv === 'string' ? account.apiKeyEnv : '',
    })),
    modelAccountRules: config.modelAccountRules.map((rule) => ({
      pattern: rule.pattern,
      account: rule.account,
    })),
    quotaFallbackModel: config.quotaFallbackModel,
    autoSwitch: config.autoSwitch,
    stickySession: config.stickySession,
    activeAccount: config.activeAccount,
    usageRefreshMs: config.usageRefreshMs,
    usageDisplay: config.usageDisplay,
    showSidebarQuota: config.showSidebarQuota,
    showSwitchNotice: config.showSwitchNotice,
    userAgent: config.userAgent,
  }
}
