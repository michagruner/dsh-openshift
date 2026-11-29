import type { ReactNode } from 'react'

import type { UsageMetric, UsageState, UsageWindow } from './api.ts'
import { quotaSeverity } from './quota-severity.ts'

function percentClass(percent: number): string {
  const severity = quotaSeverity(percent)
  if (severity === 'critical') return 'oc-bar-fill oc-bar-fill-bad'
  if (severity === 'warn') return 'oc-bar-fill oc-bar-fill-warn'
  return 'oc-bar-fill'
}

function reset(iso: string | undefined): string {
  if (iso === undefined) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const delta = date.getTime() - Date.now()
  const relative = delta <= 0
    ? 'now'
    : delta >= 86_400_000
      ? `${Math.round(delta / 86_400_000)}d`
      : delta >= 3_600_000
        ? `${Math.round(delta / 3_600_000)}h`
        : `${Math.max(1, Math.round(delta / 60_000))}m`
  return `${date.toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })} (${relative})`
}

function amount(value: number): string {
  return new Intl.NumberFormat(undefined, { notation: value >= 100_000 ? 'compact' : 'standard', maximumFractionDigits: 1 }).format(value)
}

function MetricRow(props: { label: string; metric: UsageMetric; window: UsageWindow; t: (key: string) => string }): ReactNode {
  const { label, metric, window, t } = props
  const reserved = metric.reserved === undefined ? '' : ` · ${amount(metric.reserved)} ${t('reserved')}`
  const limit = metric.limit === 0 ? '∞' : amount(metric.limit)
  return (
    <div className="oc-bar-row" title={`${label}: ${amount(metric.used)} / ${limit}${reserved}`}>
      <span>{label}</span>
      <div className="oc-bar">
        <div className={percentClass(metric.percent)} style={{ width: `${Math.max(0, Math.min(100, metric.percent))}%` }} />
      </div>
      <span title={window.resetsAt === undefined ? undefined : new Date(window.resetsAt).toLocaleString()}>
        {amount(metric.used)} / {limit} ({metric.percent.toFixed(0)}%){reserved}
        {window.resetsAt === undefined ? '' : ` · ${reset(window.resetsAt)}`}
      </span>
    </div>
  )
}

function LegacyRow(props: { label: string; window: UsageWindow }): ReactNode {
  const { label, window } = props
  return (
    <div className="oc-bar-row">
      <span>{label}</span>
      <div className="oc-bar">
        <div className={percentClass(window.percentUsed)} style={{ width: `${Math.max(0, Math.min(100, window.percentUsed))}%` }} />
      </div>
      <span title={window.resetsAt === undefined ? undefined : new Date(window.resetsAt).toLocaleString()}>
        {window.percentUsed.toFixed(0)}%
        {window.resetsAt === undefined ? '' : ` · ${reset(window.resetsAt)}`}
      </span>
    </div>
  )
}

function WindowRows(props: { label: string; window: UsageWindow | undefined; t: (key: string) => string }): ReactNode {
  const { label, window, t } = props
  if (window === undefined) return null
  if (window.requests === undefined && window.tokens === undefined) {
    return (
      <>
        <LegacyRow label={label} window={window} />
        {(window.status === 'exhausted' || window.percentUsed >= 100) ? <p className="oc-hint">{t('quotaExhaustedShort')}</p> : null}
      </>
    )
  }
  return (
    <>
      {window.requests === undefined ? null : (
        <MetricRow label={`${label} · ${t('requests')}`} metric={window.requests} window={window} t={t} />
      )}
      {window.tokens === undefined ? null : (
        <MetricRow label={`${label} · ${t('tokens')}`} metric={window.tokens} window={window} t={t} />
      )}
      {(window.status === 'exhausted' || window.percentUsed >= 100) ? <p className="oc-hint">{t('quotaExhaustedShort')}</p> : null}
    </>
  )
}

export function UsageBars(props: { usage: UsageState | null; t: (key: string) => string }): ReactNode {
  const { usage, t } = props
  if (usage === null || usage.report === undefined) {
    return <p className="oc-hint">{usage?.error === undefined ? t('noUsage') : `${t('usageError')}: ${usage.error}`}</p>
  }
  const windows = usage.report.windows
  if (windows.fiveHour === undefined && windows.weekly === undefined && windows.monthly === undefined) {
    return <p className="oc-hint">{t('noUsage')}</p>
  }
  return (
    <div className="oc-bars">
      {usage.stale === true
        ? (
          <p className="oc-hint">
            {t('usageStale')}
            {usage.lastSuccessAt === undefined ? '' : ` (${new Date(usage.lastSuccessAt).toLocaleTimeString()})`}
          </p>
        )
        : null}
      <WindowRows label={t('fiveHour')} window={windows.fiveHour} t={t} />
      <WindowRows label={t('weekly')} window={windows.weekly} t={t} />
      <WindowRows label={t('monthly')} window={windows.monthly} t={t} />
    </div>
  )
}
