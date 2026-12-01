import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RefreshIcon } from '@hugeicons/core-free-icons'
import type {
  QuosparrCostReport,
  QuosparrCostRow,
  QuosparrProvider,
  QuosparrQuotaWindow,
  QuosparrReadResult,
} from '@shared/quosparr'
import type { AgentId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { LimitViewSwitch } from '@renderer/components/plan-limit-view'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { useLimitView } from '@renderer/hooks/use-limit-view'
import { tokens as formatTokens } from '@renderer/lib/format'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import type { LimitView } from '@renderer/lib/plan-limit'
import { useNow } from '@renderer/lib/use-now'
import { useHostScope } from '@renderer/stores/host-scope'
import './quosparr.css'

type ProviderFilter = 'all' | 'codex' | 'gemini' | 'grok' | 'claude'
type CostTab = 'models' | 'clients' | 'days'
type Tone = 'ok' | 'warn' | 'bad'

const AUTO_REFRESH_MS = 30_000
const PROVIDER_ORDER: readonly string[] = ['gemini', 'codex', 'grok', 'claude']

const AGENT_ID: Record<string, AgentId> = {
  codex: 'codex',
  gemini: 'antigravity',
  grok: 'grok',
  claude: 'claude-code',
}

const PROVIDER_NAMES: Record<string, string> = {
  codex: 'Codex',
  gemini: 'Antigravity',
  grok: 'Grok',
  claude: 'Claude',
}

interface Copy {
  all: string
  refresh: string
  refreshing: string
  refreshedToast: string
  unchangedToast: string
  stale: string
  updatedAgo: (text: string) => string
  kpiProviders: string
  kpiLowest: string
  kpiHighestUsed: string
  kpiCost: string
  kpiReset: string
  available: string
  notLoggedIn: string
  cliUnavailable: string
  unavailable: string
  noQuota: string
  standardWindows: string
  modelWindows: string
  resetsIn: (text: string) => string
  elapsed: string
  resetCredits: (avail: number, expiring: number) => string
  recentTokens: (days: number) => string
  costTitle: string
  models: string
  clients: string
  days: string
  turns: string
  threads: string
  unpriced: string
  resetTodayTitle: string
  resetStates: Record<string, string>
  emptyTitle: string
  emptyText: string
  retry: string
  apiCostLabel: string
  balanceLabel: string
  noResetEvents: string
}

const ZH: Copy = {
  all: '全部',
  refresh: '刷新',
  refreshing: '刷新中…',
  refreshedToast: 'Quosparr 配额已刷新',
  unchangedToast: '已读取最新本地快照',
  stale: '快照已过期（超过 1 小时）',
  updatedAgo: (text) => `更新于 ${text}`,
  kpiProviders: '可用服务商',
  kpiLowest: '最低剩余额度',
  kpiHighestUsed: '最高已用额度',
  kpiCost: 'API 等价成本',
  kpiReset: '重置点数 / 今日重置',
  available: '可用',
  notLoggedIn: '未登录',
  cliUnavailable: 'CLI 不可用',
  unavailable: '不可用',
  noQuota: '暂无配额窗口',
  standardWindows: '标准窗口',
  modelWindows: '分模型窗口',
  resetsIn: (text) => `${text}后重置`,
  elapsed: '已到重置时间',
  resetCredits: (avail, expiring) =>
    expiring > 0 ? `重置点 ${avail}（${expiring} 即将到期）` : `重置点 ${avail}`,
  recentTokens: (days) => `近 ${days} 天 Token`,
  costTitle: 'Codex API 等价成本拆解',
  models: '按模型',
  clients: '按客户端',
  days: '按日期',
  turns: '轮次',
  threads: '会话',
  unpriced: '未计价 Token',
  resetTodayTitle: 'Codex 今日重置动态',
  resetStates: { yes: '今日有重置', no: '今日无重置', unknown: '状态未知' },
  emptyTitle: '未读取到 Quosparr 数据',
  emptyText: '请确认主机已运行 Quosparr（会在 ~/.quosparr/ 写入实时配额快照）。',
  retry: '重试',
  apiCostLabel: 'API 等价成本',
  balanceLabel: '账户余额',
  noResetEvents: '暂无重置记录',
}

const EN: Copy = {
  all: 'All',
  refresh: 'Refresh',
  refreshing: 'Refreshing...',
  refreshedToast: 'Quosparr quota refreshed',
  unchangedToast: 'Loaded latest local snapshot',
  stale: 'Snapshot stale (>1h old)',
  updatedAgo: (text) => `Updated ${text}`,
  kpiProviders: 'Active providers',
  kpiLowest: 'Lowest remaining',
  kpiHighestUsed: 'Highest used',
  kpiCost: 'API-equivalent cost',
  kpiReset: 'Reset credits / Today',
  available: 'Available',
  notLoggedIn: 'Signed out',
  cliUnavailable: 'CLI unavailable',
  unavailable: 'Unavailable',
  noQuota: 'No quota windows',
  standardWindows: 'Standard windows',
  modelWindows: 'Model windows',
  resetsIn: (text) => `Resets in ${text}`,
  elapsed: 'Reset elapsed',
  resetCredits: (avail, expiring) =>
    expiring > 0 ? `${avail} reset credits (${expiring} expiring)` : `${avail} reset credits`,
  recentTokens: (days) => `Last ${days}d tokens`,
  costTitle: 'Codex API-Equivalent Cost Breakdown',
  models: 'Models',
  clients: 'Clients',
  days: 'Daily',
  turns: 'Turns',
  threads: 'Threads',
  unpriced: 'Unpriced tokens',
  resetTodayTitle: 'Codex Reset Today',
  resetStates: { yes: 'Reset today', no: 'No reset today', unknown: 'Unknown' },
  emptyTitle: 'No Quosparr data found',
  emptyText: 'Make sure Quosparr is running on the host to export ~/.quosparr/ snapshots.',
  retry: 'Retry',
  apiCostLabel: 'API-equiv. cost',
  balanceLabel: 'Balance',
  noResetEvents: 'No reset events',
}

function hasPrice(value: number | string | null | undefined): boolean {
  return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value))
}

function formatUsd(value: number | string | null | undefined, partial = false): string {
  if (!hasPrice(value)) return '—'
  return `${partial ? '~$' : '$'}${Number(value).toFixed(2)}`
}

function toneForRemaining(remainingPercent: number): Tone {
  if (remainingPercent <= 15) return 'bad'
  if (remainingPercent <= 35) return 'warn'
  return 'ok'
}

function normalizedQuota(
  window: Pick<QuosparrQuotaWindow, 'remainingPercent' | 'usedPercent'>,
): { used: number; remaining: number } | null {
  const rawUsed = Number.isFinite(window.remainingPercent)
    ? 100 - window.remainingPercent
    : Number.isFinite(window.usedPercent)
      ? window.usedPercent
      : null
  if (rawUsed === null) return null
  const used = Math.max(0, Math.min(100, Math.round(rawUsed)))
  return { used, remaining: 100 - used }
}

function lowestRemaining(provider: QuosparrProvider): { percent: number; title: string } | null {
  if (provider.availability !== 'available') return null
  let best: { percent: number; title: string } | null = null
  for (const item of provider.quota) {
    if (item.valueText) continue
    const norm = normalizedQuota(item)
    if (!norm) continue
    if (!best || norm.remaining < best.percent) best = { percent: norm.remaining, title: item.title }
  }
  return best
}

function formatDuration(ms: number, zh: boolean): string {
  const mins = Math.max(1, Math.ceil(ms / 60_000))
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  if (hours >= 24) {
    const days = Math.floor(hours / 24)
    const remHours = hours % 24
    return zh ? `${days}天${remHours ? ` ${remHours}小时` : ''}` : `${days}d ${remHours}h`
  }
  if (hours > 0) {
    return zh
      ? `${hours}小时${remMins ? ` ${remMins}分` : ''}`
      : `${hours}h${remMins ? ` ${remMins}m` : ''}`
  }
  return zh ? `${mins}分钟` : `${mins}m`
}

function formatRelative(iso: string | undefined, now: number, zh: boolean): string {
  const ts = Date.parse(iso ?? '')
  if (!Number.isFinite(ts)) return ''
  const diff = Math.max(0, now - ts)
  if (diff < 60_000) return zh ? '刚刚' : 'just now'
  if (diff < 3_600_000) {
    const m = Math.floor(diff / 60_000)
    return zh ? `${m} 分钟前` : `${m}m ago`
  }
  const h = Math.floor(diff / 3_600_000)
  return zh ? `${h} 小时前` : `${h}h ago`
}

function formatShortTime(iso: string | undefined): string {
  const ts = Date.parse(iso ?? '')
  if (!Number.isFinite(ts)) return '—'
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function balanceDisplay(provider: QuosparrProvider): string | null {
  if (provider.balanceText) return provider.balanceText
  if (hasPrice(provider.balanceUSD) && Number(provider.balanceUSD) > 0) {
    return formatUsd(provider.balanceUSD)
  }
  return null
}

function availabilityText(availability: QuosparrProvider['availability'], copy: Copy): string {
  switch (availability) {
    case 'available':
      return copy.available
    case 'notLoggedIn':
      return copy.notLoggedIn
    case 'cliUnavailable':
      return copy.cliUnavailable
    default:
      return copy.unavailable
  }
}

function displayedPercent(normalizedRemaining: number, view: LimitView): number {
  const remaining = Math.max(0, Math.min(100, normalizedRemaining))
  return view === 'used' ? 100 - remaining : remaining
}

function orderedProviders(providers: readonly QuosparrProvider[]): QuosparrProvider[] {
  return [...providers].sort((a, b) => {
    const aAvail = a.availability === 'available' ? 0 : 1
    const bAvail = b.availability === 'available' ? 0 : 1
    if (aAvail !== bAvail) return aAvail - bAvail
    const ai = PROVIDER_ORDER.indexOf(a.provider)
    const bi = PROVIDER_ORDER.indexOf(b.provider)
    return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi)
  })
}

export function QuosparrTab({ away = false }: { away?: boolean }) {
  const { hostId } = useHostScope()
  return <QuosparrView key={hostId ?? 'local'} hostId={hostId} away={away} />
}

function QuosparrView({ hostId, away }: { hostId: string | null; away: boolean }) {
  const zh = currentLocale() === 'zh-CN'
  const copy = zh ? ZH : EN
  const now = useNow()
  const limitView = useLimitView()

  const [data, setData] = useState<QuosparrReadResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState<ProviderFilter>('all')
  const [costTab, setCostTab] = useState<CostTab>('models')
  const reqSeq = useRef(0)
  const manualSeq = useRef(0)
  const manualInFlight = useRef(false)

  const fetchSnapshot = useCallback(
    async (options?: { refresh?: boolean; provider?: ProviderFilter }) => {
      const wantRefresh = options?.refresh === true
      if (!wantRefresh && manualInFlight.current) return
      const seq = ++reqSeq.current
      const mSeq = wantRefresh ? ++manualSeq.current : 0
      if (wantRefresh) manualInFlight.current = true
      try {
        const provider =
          options?.provider && options.provider !== 'all' ? options.provider : undefined
        const result = await hostAt(hostId, 'quosparr.read', {
          ...(wantRefresh ? { refresh: true } : {}),
          ...(provider ? { provider } : {}),
        })
        if (seq !== reqSeq.current) return
        setData(result)
        setError(null)
        if (wantRefresh) {
          toast(result.refreshed ? copy.refreshedToast : copy.unchangedToast)
        }
      } catch (err: unknown) {
        if (seq !== reqSeq.current) return
        const message = errorMessage(err)
        setError(message)
        if (wantRefresh) toast(message, undefined, { tone: 'warning' })
      } finally {
        if (seq === reqSeq.current) setLoading(false)
        if (wantRefresh && mSeq === manualSeq.current) {
          manualInFlight.current = false
          setRefreshing(false)
        }
      }
    },
    [hostId, copy.refreshedToast, copy.unchangedToast],
  )

  const load = useCallback(
    (options?: { refresh?: boolean; silent?: boolean; provider?: ProviderFilter }) => {
      if (options?.refresh) setRefreshing(true)
      else if (!options?.silent) setLoading(true)
      void fetchSnapshot(options)
    },
    [fetchSnapshot],
  )

  useEffect(() => {
    const seq = ++reqSeq.current
    hostAt(hostId, 'quosparr.read', {})
      .then((result) => {
        if (seq !== reqSeq.current) return
        setData(result)
        setError(null)
      })
      .catch((err: unknown) => {
        if (seq !== reqSeq.current) return
        setError(errorMessage(err))
      })
      .finally(() => {
        if (seq === reqSeq.current) setLoading(false)
      })
  }, [hostId])

  useEffect(() => {
    if (away) return
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void fetchSnapshot()
    }, AUTO_REFRESH_MS)
    const onFocus = () => void fetchSnapshot()
    window.addEventListener('focus', onFocus)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [away, fetchSnapshot])

  const providers = useMemo(
    () => orderedProviders(data?.snapshot?.providers ?? []),
    [data?.snapshot?.providers],
  )

  const shownProviders = useMemo(
    () => (filter === 'all' ? providers : providers.filter((p) => p.provider === filter)),
    [providers, filter],
  )

  const codexCost = data?.cost ?? null

  const summary = useMemo(() => {
    const active = providers.filter((p) => p.availability === 'available')
    let lowest: { percent: number; label: string } | null = null
    let totalCost = 0
    let hasCost = false
    let partialCost = false
    const costProviderNames: string[] = []
    let resetAvail = 0
    let resetExpiring = 0
    for (const p of providers) {
      const low = lowestRemaining(p)
      if (low && (!lowest || low.percent < lowest.percent)) {
        lowest = {
          percent: low.percent,
          label: `${PROVIDER_NAMES[p.provider] ?? p.provider} · ${low.title}`,
        }
      }
      if (p.resetCredits) {
        resetAvail += p.resetCredits.availableCount
        resetExpiring += p.resetCredits.expiringCount
      }
    }
    for (const p of shownProviders) {
      if (hasPrice(p.apiEquivalentCostUSD)) {
        totalCost += Number(p.apiEquivalentCostUSD)
        hasCost = true
        if (p.apiEquivalentCostPartial) partialCost = true
        costProviderNames.push(PROVIDER_NAMES[p.provider] ?? p.provider)
      } else if (p.provider === 'codex' && codexCost && hasPrice(codexCost.estimatedUSD)) {
        totalCost += Number(codexCost.estimatedUSD)
        hasCost = true
        if (codexCost.confidence === 'partiallyPriced' || Number(codexCost.unpricedTokens) > 0) {
          partialCost = true
        }
        costProviderNames.push(PROVIDER_NAMES[p.provider] ?? p.provider)
      }
    }
    return {
      activeCount: active.length,
      totalCount: providers.length,
      lowest,
      totalCost: hasCost ? totalCost : null,
      partialCost,
      costProviderNames,
      resetAvail,
      resetExpiring,
    }
  }, [providers, shownProviders, codexCost])

  if (loading && !data) {
    return (
      <div className="k-q">
        <div className="k-q__kpis">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-22 rounded-xl" />
          ))}
        </div>
        <div className="k-q__grid">
          <Skeleton className="h-56 rounded-2xl" />
          <Skeleton className="h-56 rounded-2xl" />
        </div>
      </div>
    )
  }

  const snapshot = data?.snapshot ?? null
  const cost = data?.cost ?? null
  const stale = data?.stale ?? false
  const relativeUpdated = formatRelative(snapshot?.generatedAt, now, zh)
  const resetToday = snapshot?.resetToday ?? null
  const showCostPanel = Boolean(cost) && (filter === 'all' || filter === 'codex')
  const showResetToday = Boolean(resetToday) && (filter === 'all' || filter === 'codex')

  return (
    <div className="k-q">
      <div className="k-q__bar">
        <div className="k-q__pills" role="tablist" aria-label="Quosparr providers">
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'all'}
            data-active={filter === 'all' || undefined}
            className="k-q__pill"
            onClick={() => setFilter('all')}
          >
            <span>{copy.all}</span>
          </button>
          {providers.map((p) => {
            const id = p.provider as ProviderFilter
            const low = lowestRemaining(p)
            const bal = balanceDisplay(p)
            const tone = low ? toneForRemaining(low.percent) : undefined
            return (
              <button
                key={p.provider}
                type="button"
                role="tab"
                aria-selected={filter === id}
                data-active={filter === id || undefined}
                className="k-q__pill"
                onClick={() => setFilter(id)}
              >
                {AGENT_ID[p.provider] && <AgentMark agent={AGENT_ID[p.provider]!} size={14} />}
                <span>{PROVIDER_NAMES[p.provider] ?? p.provider}</span>
                {bal ? (
                  <span className="k-q__pill-pct">{bal}</span>
                ) : low ? (
                  <span className="k-q__pill-pct" data-tone={tone}>
                    {displayedPercent(low.percent, limitView)}%
                  </span>
                ) : null}
              </button>
            )
          })}
        </div>

        <div className="k-q__meta">
          {snapshot && (
            <span className="k-q__stamp">
              <span className="k-q__dot" data-state={stale ? 'stale' : undefined} />
              <span>{stale ? copy.stale : copy.updatedAgo(relativeUpdated || '—')}</span>
            </span>
          )}
          <LimitViewSwitch />
          <button
            type="button"
            className="k-q__refresh"
            disabled={away || refreshing}
            data-spinning={refreshing || undefined}
            onClick={() => void load({ refresh: true, provider: filter })}
          >
            <Icon icon={RefreshIcon} size={14} />
            <span>{refreshing ? copy.refreshing : copy.refresh}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="k-q__banner">
          <span>{error}</span>
          <button type="button" className="k-q__refresh" onClick={() => void load()}>
            {copy.retry}
          </button>
        </div>
      )}

      {!snapshot && !cost ? (
        <div className="k-q__empty">
          <div className="k-q__empty-title">{copy.emptyTitle}</div>
          <div>{copy.emptyText}</div>
          <button
            type="button"
            className="k-q__refresh"
            onClick={() => void load({ refresh: true })}
          >
            <Icon icon={RefreshIcon} size={14} />
            <span>{copy.retry}</span>
          </button>
        </div>
      ) : (
        <>
          {snapshot && (
            <div className="k-q__kpis">
              <div className="k-q__kpi">
                <span className="k-q__kpi-label">{copy.kpiProviders}</span>
                <span className="k-q__kpi-value">
                  {summary.activeCount} / {summary.totalCount}
                </span>
                <span className="k-q__kpi-sub">
                  {providers
                    .filter((p) => p.availability === 'available')
                    .map((p) => PROVIDER_NAMES[p.provider] ?? p.provider)
                    .join(' · ') || '—'}
                </span>
              </div>

              <div className="k-q__kpi">
                <span className="k-q__kpi-label">
                  {limitView === 'used' ? copy.kpiHighestUsed : copy.kpiLowest}
                </span>
                <span
                  className="k-q__kpi-value"
                  data-tone={summary.lowest ? toneForRemaining(summary.lowest.percent) : undefined}
                >
                  {summary.lowest ? `${displayedPercent(summary.lowest.percent, limitView)}%` : '—'}
                </span>
                <span className="k-q__kpi-sub">{summary.lowest?.label ?? copy.noQuota}</span>
              </div>

              <div className="k-q__kpi">
                <span className="k-q__kpi-label">{copy.kpiCost}</span>
                <span className="k-q__kpi-value">
                  {summary.totalCost !== null
                    ? formatUsd(summary.totalCost, summary.partialCost)
                    : filter === 'codex' && cost
                      ? formatUsd(
                          cost.estimatedUSD,
                          cost.confidence === 'partiallyPriced' || Number(cost.unpricedTokens) > 0,
                        )
                      : '—'}
                </span>
                <span className="k-q__kpi-sub">
                  {filter === 'codex' && cost
                    ? `${formatTokens(cost.totals.totalTokens)} tokens · ${cost.totals.turns} ${copy.turns}`
                    : summary.costProviderNames.length > 0
                      ? summary.costProviderNames.join(' + ')
                      : copy.apiCostLabel}
                </span>
              </div>

              <div className="k-q__kpi">
                <span className="k-q__kpi-label">{copy.kpiReset}</span>
                <span className="k-q__kpi-value">{summary.resetAvail}</span>
                <span className="k-q__kpi-sub">
                  {resetToday
                    ? (copy.resetStates[resetToday.state] ?? resetToday.state)
                    : summary.resetExpiring > 0
                      ? copy.resetCredits(summary.resetAvail, summary.resetExpiring)
                      : '—'}
                </span>
              </div>
            </div>
          )}

          {shownProviders.length > 0 && (
            <div className="k-q__grid" data-single={shownProviders.length === 1 || undefined}>
              {shownProviders.map((provider) => (
                <ProviderCard
                  key={provider.provider}
                  provider={provider}
                  now={now}
                  zh={zh}
                  copy={copy}
                  limitView={limitView}
                />
              ))}
            </div>
          )}

          {(showCostPanel || showResetToday) && (
            <div className="k-q__lower" data-single={!(showCostPanel && showResetToday) || undefined}>
              {showCostPanel && cost && (
                <CostPanel cost={cost} tab={costTab} onTabChange={setCostTab} copy={copy} />
              )}
              {showResetToday && resetToday && (
                <div className="k-q__panel">
                  <div className="k-q__panel-head">
                    <span className="k-q__panel-title">{copy.resetTodayTitle}</span>
                    <span
                      className="k-q__badge"
                      data-tone={resetToday.state === 'yes' ? 'warn' : undefined}
                    >
                      {copy.resetStates[resetToday.state] ?? resetToday.state}
                    </span>
                  </div>
                  {resetToday.timeline && resetToday.timeline.length > 0 ? (
                    <div className="k-q__timeline">
                      {resetToday.timeline.map((item, idx) => (
                        <div key={`${item.effectiveAt}-${idx}`} className="k-q__tl-row">
                          <span className="k-q__tl-time">{formatShortTime(item.effectiveAt)}</span>
                          <span className="k-q__tl-meta">
                            {copy.resetStates[item.state] ?? item.state}
                            {item.reason && item.reason !== 'none' ? ` · ${item.reason}` : ''}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <span className="k-q__card-sub">{copy.noResetEvents}</span>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}

function ProviderCard({
  provider,
  now,
  zh,
  copy,
  limitView,
}: {
  provider: QuosparrProvider
  now: number
  zh: boolean
  copy: Copy
  limitView: LimitView
}) {
  const [pickedDay, setPickedDay] = useState<number | null>(null)
  const agent = AGENT_ID[provider.provider]
  const name = PROVIDER_NAMES[provider.provider] ?? provider.provider
  const bal = balanceDisplay(provider)
  const costText = hasPrice(provider.apiEquivalentCostUSD)
    ? formatUsd(provider.apiEquivalentCostUSD, provider.apiEquivalentCostPartial)
    : null
  const standard = provider.quota.filter((q) => q.source !== 'modelSpecific')
  const modelSpecific = provider.quota.filter((q) => q.source === 'modelSpecific')
  const recentDays = useMemo(
    () => [...provider.dailyTokens].sort((a, b) => a.date.localeCompare(b.date)).slice(-14),
    [provider.dailyTokens],
  )
  const maxDayTokens = useMemo(() => Math.max(1, ...recentDays.map((d) => d.tokens)), [recentDays])
  const activeDay = pickedDay !== null ? recentDays[pickedDay] : recentDays.at(-1)

  return (
    <section className="k-q__card">
      <div className="k-q__card-head">
        <div className="k-q__card-id">
          {agent && <AgentMark agent={agent} size={22} />}
          <div className="k-q__card-title-wrap">
            <div className="k-q__card-title-row">
              <span className="k-q__card-title">{name}</span>
              {provider.plan && <span className="k-q__badge">{provider.plan}</span>}
              {provider.availability !== 'available' && (
                <span className="k-q__badge">{availabilityText(provider.availability, copy)}</span>
              )}
            </div>
            {provider.updatedAt && (
              <span className="k-q__card-sub">
                {copy.updatedAgo(formatRelative(provider.updatedAt, now, zh))}
              </span>
            )}
          </div>
        </div>
        {(bal || costText) && (
          <div className="k-q__hero">
            <span className="k-q__hero-val">{bal ?? costText}</span>
            <span className="k-q__hero-sub">{bal ? copy.balanceLabel : copy.apiCostLabel}</span>
          </div>
        )}
      </div>

      {provider.quota.length > 0 ? (
        <div className="k-q__windows">
          {standard.map((q) => (
            <QuotaBar
              key={`${q.source}:${q.title}`}
              window={q}
              now={now}
              zh={zh}
              copy={copy}
              limitView={limitView}
            />
          ))}
          {standard.length > 0 && modelSpecific.length > 0 && <div className="k-q__divider" />}
          {modelSpecific.map((q) => (
            <QuotaBar
              key={`${q.source}:${q.title}`}
              window={q}
              now={now}
              zh={zh}
              copy={copy}
              limitView={limitView}
            />
          ))}
        </div>
      ) : (
        <span className="k-q__card-sub">
          {provider.availability === 'available'
            ? copy.noQuota
            : availabilityText(provider.availability, copy)}
        </span>
      )}

      {(provider.resetCredits && provider.resetCredits.availableCount > 0) ||
      recentDays.length > 0 ? (
        <div className="k-q__foot">
          {provider.resetCredits && provider.resetCredits.availableCount > 0 && (
            <span>
              {copy.resetCredits(
                provider.resetCredits.availableCount,
                provider.resetCredits.expiringCount,
              )}
            </span>
          )}
          {recentDays.length > 0 && (
            <>
              <div className="k-q__spark-head">
                <span>{copy.recentTokens(recentDays.length)}</span>
                {activeDay && (
                  <span>
                    {activeDay.date} · {formatTokens(activeDay.tokens)}
                  </span>
                )}
              </div>
              <div className="k-q__spark" role="list">
                {recentDays.map((day, idx) => {
                  const pct = Math.max(8, Math.round((day.tokens / maxDayTokens) * 100))
                  return (
                    <button
                      key={day.date}
                      type="button"
                      className="k-q__spark-bar"
                      style={{ height: `${pct}%` }}
                      data-picked={pickedDay === idx || undefined}
                      title={`${day.date}: ${formatTokens(day.tokens)}`}
                      onMouseEnter={() => setPickedDay(idx)}
                      onClick={() => setPickedDay(idx)}
                    />
                  )
                })}
              </div>
            </>
          )}
        </div>
      ) : null}
    </section>
  )
}

function QuotaBar({
  window: q,
  now,
  zh,
  copy,
  limitView,
}: {
  window: QuosparrQuotaWindow
  now: number
  zh: boolean
  copy: Copy
  limitView: LimitView
}) {
  const isRelay = Boolean(q.valueText)
  const norm = isRelay ? null : normalizedQuota(q)
  const shown = norm ? (limitView === 'used' ? norm.used : norm.remaining) : null
  const tone = isRelay || !norm ? 'ok' : toneForRemaining(norm.remaining)
  const resetMs = Date.parse(q.resetsAt ?? '')
  const resetText = Number.isFinite(resetMs)
    ? resetMs <= now
      ? copy.elapsed
      : copy.resetsIn(formatDuration(resetMs - now, zh))
    : ''

  return (
    <div className="k-q__win">
      <div className="k-q__win-top">
        <span className="k-q__win-name" title={q.title}>
          {q.title}
        </span>
        <span className="k-q__win-right">
          {resetText && <span className="k-q__win-reset">{resetText}</span>}
          <span className="k-q__win-pct" data-tone={tone}>
            {q.valueText ?? (shown !== null ? `${shown}%` : '—')}
          </span>
        </span>
      </div>
      {!isRelay && shown !== null && (
        <div
          className="k-q__track"
          role="progressbar"
          aria-valuenow={shown}
          aria-valuemax={100}
        >
          <div
            className="k-q__fill"
            data-tone={tone}
            style={{ transform: `scaleX(${shown / 100})` }}
          />
        </div>
      )}
    </div>
  )
}

function CostPanel({
  cost,
  tab,
  onTabChange,
  copy,
}: {
  cost: QuosparrCostReport
  tab: CostTab
  onTabChange: (next: CostTab) => void
  copy: Copy
}) {
  const rows: readonly QuosparrCostRow[] =
    tab === 'models'
      ? cost.modelRows.slice(0, 10)
      : tab === 'clients'
        ? cost.clientRows.slice(0, 10)
        : cost.dailyRows.slice(0, 10)
  const maxTokens = Math.max(1, ...rows.map((r) => r.totals.totalTokens))

  return (
    <div className="k-q__panel">
      <div className="k-q__panel-head">
        <span className="k-q__panel-title">{copy.costTitle}</span>
        <SegmentedControl<CostTab>
          aria-label={copy.costTitle}
          variant="tray"
          size="md"
          value={tab}
          onChange={onTabChange}
          options={[
            { value: 'models', label: copy.models },
            { value: 'clients', label: copy.clients },
            { value: 'days', label: copy.days },
          ]}
        />
      </div>
      <div className="k-q__cost-rows">
        {rows.map((row, idx) => {
          const label = (tab === 'days' ? row.date : row.name) ?? `#${idx + 1}`
          const share = Math.max(0.02, row.totals.totalTokens / maxTokens)
          return (
            <div key={`${label}-${idx}`} className="k-q__cost-row">
              <div className="k-q__cost-line">
                <span className="k-q__cost-name" title={label}>
                  {label}
                </span>
                <span className="k-q__cost-nums">
                  <span className="k-q__cost-tok">{formatTokens(row.totals.totalTokens)}</span>
                  <span className="k-q__cost-usd">
                    {formatUsd(row.estimatedUSD, Number(row.unpricedTokens) > 0)}
                  </span>
                </span>
              </div>
              <div className="k-q__cost-bar">
                <div className="k-q__cost-fill" style={{ transform: `scaleX(${share})` }} />
              </div>
            </div>
          )
        })}
      </div>
      {Number(cost.unpricedTokens) > 0 && (
        <span className="k-q__card-sub">
          {copy.unpriced}: {formatTokens(Number(cost.unpricedTokens))}
        </span>
      )}
    </div>
  )
}
