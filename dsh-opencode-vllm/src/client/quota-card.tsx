import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

import { fetchAnalytics, fetchState, refreshState, type AccountRow, type AnalyticsReport, type HostState, type UsageWindow } from './api.ts'
import { CONFIG_CHANGED_EVENT } from './events.ts'
import { RequestHeatmapView } from './heatmap.tsx'
import { UsageAnalyticsView } from './usage-analytics.tsx'
import { UsageBars } from './usage-bars.tsx'
import { accountRunway, type RunwaySummary } from '../quota-runway.ts'
import { quotaSeverity } from './quota-severity.ts'

const PANEL_EVENT = 'dsh-opencode-panel-state'

function broadcastPanel(open: boolean): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<boolean>(PANEL_EVENT, { detail: open }))
}

function usePanelOpen(): boolean {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const onChange = (event: Event): void => {
      if (event instanceof CustomEvent) setOpen(event.detail === true)
    }
    window.addEventListener(PANEL_EVENT, onChange)
    return () => window.removeEventListener(PANEL_EVENT, onChange)
  }, [])
  return open
}

function useHostState(intervalMs: number, active = true): { state: HostState | null; error: string | null } {
  const [state, setState] = useState<HostState | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    let inFlight = false
    let sequence = 0
    const load = (): void => {
      if (inFlight) return
      inFlight = true
      const current = ++sequence
      void fetchState()
        .then((next) => {
          if (!cancelled && current === sequence) { setState(next); setError(null) }
        })
        .catch(() => { if (!cancelled && current === sequence) setError('state failed') })
        .finally(() => { if (current === sequence) inFlight = false })
    }
    load()
    const timer = active ? setInterval(load, intervalMs) : undefined
    const onConfigChanged = (): void => { load() }
    window.addEventListener(CONFIG_CHANGED_EVENT, onConfigChanged)
    return () => {
      cancelled = true
      sequence += 1
      if (timer !== undefined) clearInterval(timer)
      window.removeEventListener(CONFIG_CHANGED_EVENT, onConfigChanged)
    }
  }, [intervalMs, active])
  return { state, error }
}

function percent(window: UsageWindow | undefined): number {
  return window === undefined ? 0 : Math.max(0, Math.min(100, window.percentUsed))
}

function remaining(window: UsageWindow | undefined): number {
  return Math.max(0, 100 - Math.round(percent(window)))
}

function resetIn(iso: string | undefined): string {
  if (iso === undefined) return ''
  const at = new Date(iso).getTime()
  if (!Number.isFinite(at)) return ''
  const delta = at - Date.now()
  if (delta <= 0) return 'now'
  if (delta >= 86_400_000) return `${Math.round(delta / 86_400_000)}d`
  if (delta >= 3_600_000) return `${Math.round(delta / 3_600_000)}h`
  return `${Math.max(1, Math.round(delta / 60_000))}m`
}

function usagePercent(window: UsageWindow | undefined): string {
  return window === undefined ? '—' : `${Math.round(window.percentUsed)}%`
}

function metricSummary(window: UsageWindow, t: (key: string) => string, compact = false): string {
  const parts: string[] = []
  if (window.requests !== undefined) {
    const value = window.requests.limit === 0 ? '∞' : `${Math.max(0, 100 - Math.round(window.requests.percent))}%`
    parts.push(`${compact ? t('requestsShort') : t('requests')} ${value}`)
  }
  if (window.tokens !== undefined) {
    const value = window.tokens.limit === 0 ? '∞' : `${Math.max(0, 100 - Math.round(window.tokens.percent))}%`
    parts.push(`${compact ? t('tokensShort') : t('tokens')} ${value}`)
  }
  return parts.join(' · ')
}

function windowStatus(window: UsageWindow | undefined, t: (key: string) => string): string {
  if (window?.status === 'exhausted') return t('quotaExhaustedShort')
  if (window?.status === undefined || window.status === 'ok' || window.status === 'active') return ''
  return window.status
}

function runwayText(summary: RunwaySummary): string {
  if (summary.kind === 'safe') return 'safe'
  if (summary.kind === 'unknown') return '—'
  if (summary.etaMs <= 0) return 'now'
  const hours = summary.etaMs / 3_600_000
  if (hours >= 24) return `~${Math.round(hours / 24)}d`
  if (hours >= 1) return `~${Math.round(hours)}h`
  return `~${Math.max(1, Math.round(hours * 60))}m`
}

function runwayTitle(summary: RunwaySummary, t: (key: string) => string): string {
  return summary.kind === 'eta' ? `${t('runway')}: ${summary.window}` : ''
}

function accountStatus(account: AccountRow, t: (key: string) => string): string | undefined {
  if (account.mark !== '') {
    const label = account.mark === 'invalid-credential'
      ? t('markInvalid')
      : account.mark === 'quota'
        ? t('markQuota')
        : account.mark === 'rate-limit'
          ? t('markRateLimit')
          : t('markTransport')
    return account.coolingUntil > 0
      ? `${label} · ${resetIn(new Date(account.coolingUntil).toISOString())}`
      : label
  }
  const windows = account.usage?.report?.windows
  return [windows?.fiveHour, windows?.weekly, windows?.monthly]
    .map((window) => windowStatus(window, t))
    .find((value) => value !== '')
}

function routingLabel(reason: string, t: (key: string) => string): string {
  if (reason === 'rule') return t('routingRule')
  if (reason === 'sticky') return t('routingSticky')
  if (reason === 'pinned') return t('routingPinned')
  if (reason === 'promoted') return t('routingPromoted')
  if (reason === 'rotation') return t('routingRotation')
  if (reason === 'quota-fallback') return t('routingFallback')
  return t('routingDefault')
}

function fillClass(value: number): string {
  if (value >= 90) return 'oc-footFill oc-footFillBad'
  if (value >= 75) return 'oc-footFill oc-footFillWarn'
  return 'oc-footFill'
}

function MiniRing(props: { percent: number; warn: boolean; size?: number }): ReactNode {
  const radius = 7
  const circumference = 2 * Math.PI * radius
  const value = Math.max(0, Math.min(100, props.percent))
  const offset = circumference - (value / 100) * circumference
  const size = props.size ?? 16

  return (
    <svg className="oc-ring" width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <circle
        cx="10"
        cy="10"
        r={radius}
        stroke="var(--dsw-alias-bg-layer-2, var(--oc-border))"
        strokeWidth="2.5"
      />
      <circle
        cx="10"
        cy="10"
        r={radius}
        stroke={props.warn
          ? 'var(--dsw-alias-state-error-primary, var(--oc-danger))'
          : 'var(--dsw-alias-brand-primary, var(--oc-success))'}
        strokeWidth="2.5"
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        strokeLinecap="round"
        transform="rotate(-90 10 10)"
        style={{ transition: 'stroke-dashoffset 0.3s ease' }}
      />
    </svg>
  )
}

export function QuotaCard(props: {
  t: (key: string) => string
  open?: () => void
  wide?: boolean
}): ReactNode {
  const { t } = props
  const [polling, setPolling] = useState(true)
  const [intervalMs, setIntervalMs] = useState(60_000)
  const { state, error: stateError } = useHostState(intervalMs, polling)
  const expanded = usePanelOpen()
  useEffect(() => {
    if (state?.config.usageDisplay === 'off') setPolling(false)
    else if (state !== null) setPolling(true)
    if (state !== null) {
      setIntervalMs(Math.max(1_000, Math.min(60_000, state.config.usageRefreshMs ?? 60_000)))
    }
  }, [state])
  if (state === null) return null
  const mode = state.config.usageDisplay
    ?? (state.config.showSidebarQuota === true ? 'always' : 'off')
  if (mode === 'off') return null
  if (mode === 'auto' && state.usage === null) return null

  const windows = state.usage?.report?.windows
  const active = state.accounts.find((account) => account.active)
  const accountLabel = active?.label
  const rows = [
    { key: 'fiveHour', label: t('fiveHourWindow'), window: windows?.fiveHour },
    { key: 'weekly', label: t('weeklyWindow'), window: windows?.weekly },
    { key: 'monthly', label: t('monthlyWindow'), window: windows?.monthly },
  ].filter((row): row is { key: string; label: string; window: UsageWindow } => row.window !== undefined)
  const worst = rows.reduce((value, row) => Math.max(value, percent(row.window)), 0)
  const severity = quotaSeverity(worst)
  const warn = severity === 'critical'
  const caution = severity === 'warn'
  const name = accountLabel === undefined || accountLabel === 'default'
    ? t('quotaCardName')
    : `${t('quotaCardName')} · ${accountLabel}`
  const detail = rows.map((row) => {
    const reset = resetIn(row.window.resetsAt)
    const status = windowStatus(row.window, t)
    const metrics = metricSummary(row.window, t)
    return `${row.label}: ${metrics === '' ? `${remaining(row.window)}% ${t('remaining')}` : `${metrics} ${t('remaining')}`}${reset === '' ? '' : ` · ${reset}`}${status === '' ? '' : ` · ${status}`}`
  }).join(' · ')
  const unavailable = stateError ?? state.usage?.error ?? t('noUsage')
  const title = `${name} — ${rows.length === 0 ? '' : `${Math.round(worst)}% ${t('used')} — `}${detail === '' ? unavailable : detail}${stateError === null ? '' : ` · ${t('failed')}: ${stateError}`}`
  const open = (): void => {
    broadcastPanel(true)
    props.open?.()
  }

  if (props.wide === false) {
    return (
      <button
        type="button"
        className="oc-railButton"
        title={title}
        aria-label={title}
        aria-haspopup="dialog"
        aria-expanded={expanded}
        onClick={open}
      >
        <MiniRing percent={worst} warn={warn} size={20} />
      </button>
    )
  }

  return (
    <button
      type="button"
      className="oc-foot"
      title={title}
      aria-label={title}
      aria-haspopup="dialog"
      aria-expanded={expanded}
      onClick={open}
    >
      <span className="oc-footTop">
        <MiniRing percent={worst} warn={warn} size={16} />
        <span className="oc-footName">{name}</span>
        <span className={`oc-footPct${warn ? ' oc-footPctBad' : caution ? ' oc-footPctWarn' : ''}`}>
          {rows.length === 0 ? '—' : `${Math.round(worst)}%`}
        </span>
      </span>
      {stateError === null ? null : <span className="oc-footMessage">{t('failed')}: {stateError}</span>}
      {rows.length === 0
        ? <span className="oc-footMessage">{unavailable}</span>
        : rows.map((row) => {
          const used = percent(row.window)
          const reset = resetIn(row.window.resetsAt)
          const status = windowStatus(row.window, t)
          return (
            <span className="oc-footRow" key={row.key}>
              <span className="oc-footHead">
                <span className="oc-footLabel">{row.label}</span>
                <span className="oc-footAmount">
                  {metricSummary(row.window, t, true) === '' ? `${remaining(row.window)}%` : metricSummary(row.window, t, true)} {t('remaining')}
                  {reset === '' ? '' : ` · ${reset}`}
                  {status === '' ? '' : ` · ${status}`}
                </span>
              </span>
              <span className="oc-footBar">
                <span
                  className={fillClass(used)}
                  style={{ width: `${used === 0 ? 0 : Math.max(2, used)}%` }}
                />
              </span>
            </span>
          )
        })}
    </button>
  )
}

export function QuotaPanel(props: { t: (key: string) => string; close?: () => void }): ReactNode {
  const { t } = props
  const [state, setState] = useState<HostState | null>(null)
  const [stateError, setStateError] = useState<string | null>(null)
  const [analytics, setAnalytics] = useState<AnalyticsReport | null>(null)
  const [analyticsError, setAnalyticsError] = useState<string | null>(null)
  const [analyticsStale, setAnalyticsStale] = useState(false)
  const [days, setDays] = useState(7)
  const [busy, setBusy] = useState(false)
  const [intervalMs, setIntervalMs] = useState(60_000)
  const analyticsSeq = useRef(0)
  const stateSeq = useRef(0)
  const stateInFlight = useRef(false)

  const load = (): void => {
    if (stateInFlight.current) return
    stateInFlight.current = true
    const seq = ++stateSeq.current
    void fetchState()
      .then((next) => { if (seq === stateSeq.current) { setState(next); setStateError(null) } })
      .catch((caught: unknown) => {
        if (seq === stateSeq.current) setStateError(caught instanceof Error ? caught.message : 'state failed')
      })
      .finally(() => { if (seq === stateSeq.current) stateInFlight.current = false })
  }

  const loadAnalytics = (windowDays: number): void => {
    const seq = analyticsSeq.current + 1
    analyticsSeq.current = seq
    setAnalyticsError(null)
    setAnalyticsStale(analytics !== null)
    void fetchAnalytics(windowDays)
      .then((next) => {
        if (seq !== analyticsSeq.current) return
        setAnalytics(next)
        setAnalyticsError(null)
        setAnalyticsStale(false)
      })
      .catch((caught: unknown) => {
        if (seq !== analyticsSeq.current) return
        setAnalyticsError(caught instanceof Error ? caught.message : 'analytics failed')
        setAnalyticsStale(analytics !== null)
      })
  }

  useEffect(() => {
    load()
    loadAnalytics(days)
    const timer = setInterval(load, intervalMs)
    const onConfigChanged = (): void => { load() }
    window.addEventListener(CONFIG_CHANGED_EVENT, onConfigChanged)
    return () => {
      clearInterval(timer)
      window.removeEventListener(CONFIG_CHANGED_EVENT, onConfigChanged)
      analyticsSeq.current += 1
      stateSeq.current += 1
      stateInFlight.current = false
      setBusy(false)
    }
  }, [days, intervalMs])

  useEffect(() => {
    if (state !== null) setIntervalMs(Math.max(1_000, Math.min(60_000, state.config.usageRefreshMs ?? 60_000)))
  }, [state])

  useEffect(() => () => broadcastPanel(false), [])

  const activeAccount = state?.accounts.find((account) => account.active)

  const refresh = (): void => {
    setBusy(true)
    stateInFlight.current = true
    const seq = ++stateSeq.current
    void refreshState()
      .then((next) => { if (seq === stateSeq.current) { setState(next); setStateError(null) } })
      .catch((caught: unknown) => {
        if (seq === stateSeq.current) setStateError(caught instanceof Error ? caught.message : 'state failed')
      })
      .finally(() => {
        if (seq === stateSeq.current) { setBusy(false); stateInFlight.current = false }
      })
    loadAnalytics(days)
  }

  return (
    <div className="oc-panel" role="dialog" aria-label={t('quotaTitle')}>
      <div className="oc-panel-head">
        <h2 className="oc-title">{t('quotaTitle')}</h2>
        <div className="oc-row">
          <select
            className="oc-select"
            aria-label={t('days')}
            value={String(days)}
            onChange={(event) => setDays(Number(event.target.value))}
          >
            <option value="7">{t('days7')}</option>
            <option value="30">{t('days30')}</option>
            <option value="90">{t('days90')}</option>
          </select>
          <button type="button" className="oc-button" disabled={busy} onClick={refresh}>
            {busy ? t('loading') : t('refresh')}
          </button>
          <button type="button" className="oc-button" onClick={() => { broadcastPanel(false); props.close?.() }}>
            {t('close')}
          </button>
        </div>
      </div>

      {stateError === null ? null : (
        <p className="oc-hint">{t('failed')}: {stateError}</p>
      )}

      <section className="oc-card">
        <div className="oc-row">
          <span className="oc-badge">{t('activeAccountNow')}: {activeAccount?.label ?? t('noActiveAccount')}</span>
        </div>
        <UsageBars usage={state?.usage ?? null} t={t} />
      </section>

      {state === null || state.accounts.length < 2 ? null : (
        <section className="oc-card">
          <h3 className="oc-card-title">{t('accounts')}</h3>
          <table className="oc-table">
            <thead>
              <tr>
                <th>{t('accountLabel')}</th>
                <th>{t('fiveHour')}</th>
                <th>{t('weekly')}</th>
                <th>{t('monthly')}</th>
                <th>{t('runway')}</th>
              </tr>
            </thead>
            <tbody>
              {state.accounts.map((account) => {
                const accountWindows = account.usage?.report?.windows
                const runway = accountRunway(accountWindows)
                const status = accountStatus(account, t)
                return (
                  <tr key={account.label}>
                    <td>
                      {account.label}{account.active ? ` · ${t('active')}` : ''}
                      {status === undefined
                        ? null
                        : (
                          <span
                            className="oc-badge oc-badge-bad"
                            style={{ marginLeft: 6 }}
                            title={account.coolingUntil > 0
                              ? new Date(account.coolingUntil).toLocaleString()
                              : undefined}
                          >
                            {status}
                          </span>
                        )}
                    </td>
                    <td>{usagePercent(accountWindows?.fiveHour)}</td>
                    <td>{usagePercent(accountWindows?.weekly)}</td>
                    <td>{usagePercent(accountWindows?.monthly)}</td>
                    <td title={runwayTitle(runway, t)}>
                      {runway.kind === 'safe' ? t('runwaySafe') : runwayText(runway)}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          <p className="oc-hint">{t('accountsHint')}</p>
        </section>
      )}

      <section className="oc-card">
        <h3 className="oc-card-title">{t('routing')}</h3>
        {(state?.routing ?? []).length === 0
          ? <p className="oc-hint">{t('routingEmpty')}</p>
          : (
            <div className="oc-table-scroll">
              <table className="oc-table">
                <thead>
                  <tr>
                    <th>{t('date')}</th>
                    <th>{t('accountLabel')}</th>
                    <th>{t('model')}</th>
                    <th>{t('routing')}</th>
                  </tr>
                </thead>
                <tbody>
                  {(state?.routing ?? []).slice(0, 8).map((row) => (
                    <tr key={`${row.at}-${row.account}-${row.model}-${row.reason}`}>
                      <td>{new Date(row.at).toLocaleTimeString()}</td>
                      <td>{row.account}</td>
                      <td>{row.model}</td>
                      <td>
                        {routingLabel(row.reason, t)}
                        {row.fallback ? ` · ${t('routingFallback')}` : ''}
                        {row.ok ? '' : ` · ${t('routingFailed')}${row.error === undefined ? '' : ` (${row.error})`}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        <p className="oc-hint">{t('routingHint')}</p>
      </section>

      <section className="oc-card">
        <div className="oc-row">
          <span className="oc-badge">{state?.accounts.length ?? 0} {t('accountCount')}</span>
          <span className="oc-badge">{state?.models.length ?? 0} {t('modelCount')}</span>
          <span className={`oc-badge ${state?.key.configured === true ? 'oc-badge-ok' : 'oc-badge-warn'}`}>
            {state?.key.configured === true ? t('configured') : t('notConfigured')}
          </span>
        </div>
        <p className="oc-hint">{t('intro')}</p>
      </section>

      <section className="oc-card">
        <h3 className="oc-card-title">{t('usageAnalytics')}</h3>
        {analyticsError !== null
          ? <p className="oc-hint">{t('failed')}: {analyticsError}</p>
          : null}
        {analyticsStale && analytics !== null
          ? <p className="oc-hint">{t('analyticsStale')}</p>
          : null}
        {analyticsError !== null
          ? <button type="button" className="oc-button" onClick={() => loadAnalytics(days)}>{t('refresh')}</button>
          : null}
        {analyticsError !== null
          ? null
          : analytics === null
            ? <p className="oc-hint">{t('loading')}</p>
            : <UsageAnalyticsView analytics={analytics} t={t} days={days} onDays={setDays} />}
      </section>

      <section className="oc-card">
        <h3 className="oc-card-title">{t('requestHeatmap')}</h3>
        {analyticsError !== null
          ? <p className="oc-hint">{t('failed')}: {analyticsError}</p>
          : null}
        {analyticsStale && analytics !== null
          ? <p className="oc-hint">{t('analyticsStale')}</p>
          : null}
        {analyticsError !== null
          ? null
          : analytics === null
            ? <p className="oc-hint">{t('loading')}</p>
            : <RequestHeatmapView heatmap={analytics.heatmap} t={t} />}
      </section>
    </div>
  )
}
