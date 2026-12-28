import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert02Icon,
  ArrowReloadHorizontalIcon,
  Calendar03Icon,
  Clock01Icon,
  Copy01Icon,
  RefreshIcon,
  Shield01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import {
  COCKPIT_PLATFORMS,
  type CockpitAccountCard,
  type CockpitAccountsAnalytics,
  type CockpitAccountsSnapshot,
  type CockpitPlatform,
  type CockpitQuotaWindowCost,
} from '@shared/cockpit-accounts'
import { randomId } from '@shared/random-id'
import type { AgentId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import { LimitViewSwitch } from '@renderer/components/plan-limit-view'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { RadioGroup, RadioGroupTile } from '@renderer/components/ui/radio-group'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { useCornered } from '@renderer/features/shell/corner'
import { CornerControlsSpace } from '@renderer/features/shell/top-bar'
import { AwayContent, WindowHostAway } from '@renderer/features/shell/window-host-away'
import { useLimitView } from '@renderer/hooks/use-limit-view'
import { tokens as formatTokens } from '@renderer/lib/format'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import type { LimitView } from '@renderer/lib/plan-limit'
import { useNow } from '@renderer/lib/use-now'
import { HostScopeContext, useHostScope } from '@renderer/stores/host-scope'
import { useWindowHostAway, useWindowScope } from '@renderer/stores/window-host'
import './accounts.css'

const PLATFORM_STORAGE_KEY = 'kettu.cockpitAccounts.platform'
const VIEW_STORAGE_KEY = 'kettu.cockpitAccounts.view'
const AUTO_POLL_MS = 60_000
const URGENT_RESET_MS = 12 * 60 * 60 * 1000
const DAY_MS = 86_400_000

type Tone = 'ok' | 'warn' | 'bad'
type AccountsView = 'accounts' | 'analytics'
type AnalyticsDays = 7 | 30 | 60
type AnalyticsPlatform = CockpitPlatform | 'all'

function readSavedView(): AccountsView {
  try {
    return localStorage.getItem(VIEW_STORAGE_KEY) === 'analytics' ? 'analytics' : 'accounts'
  } catch {
    return 'accounts'
  }
}

function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  if (value >= 100) return `$${value.toFixed(1)}`
  if (value >= 0.01 || value === 0) return `$${value.toFixed(2)}`
  return '<$0.01'
}

function windowCostLabel(cost: CockpitQuotaWindowCost, isZh: boolean): {
  actual: string
  estimate: string | null
  muted?: boolean
} {
  const actual = isZh ? `已用 ${formatUsd(cost.actualUsd)}` : `Spent ${formatUsd(cost.actualUsd)}`
  if (cost.estimatedCapUsd !== null && Number.isFinite(cost.estimatedCapUsd)) {
    return {
      actual,
      estimate: isZh
        ? `预估满额 ~${formatUsd(cost.estimatedCapUsd)}`
        : `Est. cap ~${formatUsd(cost.estimatedCapUsd)}`,
    }
  }
  if (cost.estimateNote === 'low_usage') {
    return {
      actual,
      estimate: isZh ? '满额待累积 (<5%)' : 'Est. pending (<5%)',
      muted: true,
    }
  }
  if (cost.estimateNote === 'external_usage') {
    return {
      actual,
      estimate: isZh ? '含其他设备用量' : 'External usage',
      muted: true,
    }
  }
  return { actual, estimate: null }
}

const PLATFORM_LABEL: Record<CockpitPlatform, string> = {
  codex: 'Codex',
  antigravity: 'Agy',
  claude: 'Claude',
  grok: 'Grok',
}

const PLATFORM_AGENT: Record<CockpitPlatform, AgentId> = {
  codex: 'codex',
  antigravity: 'antigravity',
  claude: 'claude-code',
  grok: 'grok',
}

function readSavedPlatform(): CockpitPlatform {
  try {
    const saved = localStorage.getItem(PLATFORM_STORAGE_KEY)
    if (saved && (COCKPIT_PLATFORMS as readonly string[]).includes(saved)) {
      return saved as CockpitPlatform
    }
  } catch {
    // ignore
  }
  return 'codex'
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatMonthDayTime(ms: number): string {
  const d = new Date(ms)
  return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function formatFullDateTime(ms: number, slash = false): string {
  const d = new Date(ms)
  const sep = slash ? '/' : '-'
  return `${d.getFullYear()}${sep}${pad2(d.getMonth() + 1)}${sep}${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function formatCountdown(targetMs: number, nowMs: number): string | null {
  const diffSec = Math.floor((targetMs - nowMs) / 1000)
  if (diffSec <= 0) return null
  const days = Math.floor(diffSec / 86_400)
  const hours = Math.floor((diffSec % 86_400) / 3600)
  const mins = Math.floor((diffSec % 3600) / 60)
  if (days > 0) return `${days}d ${hours}h ${mins}m`
  if (hours > 0) return `${hours}h ${mins}m`
  return `${Math.max(1, mins)}m`
}

function toneForRemaining(percent: number): Tone {
  if (percent <= 15) return 'bad'
  if (percent <= 35) return 'warn'
  return 'ok'
}

function normalizedQuota(remainingPercent: number): { used: number; remaining: number } | null {
  if (!Number.isFinite(remainingPercent)) return null
  const used = Math.max(0, Math.min(100, Math.round(100 - remainingPercent)))
  return { used, remaining: 100 - used }
}

function speedLabel(speed: string | null | undefined, isZh: boolean): string | null {
  if (!speed) return null
  const lower = speed.toLowerCase()
  if (lower === 'standard' || lower === 'default') return isZh ? '标准' : 'Standard'
  if (lower === 'fast') return isZh ? '快速' : 'Fast'
  if (lower === 'ultrafast' || lower === 'priority') return isZh ? '极速' : 'Priority'
  return speed
}

function authDisplay(authLabel: string | null | undefined, isZh: boolean): string | null {
  if (!authLabel) return null
  const normalized = authLabel.trim()
  if (!normalized) return null
  const lower = normalized.toLowerCase()
  const provider =
    lower === 'google'
      ? 'Google'
      : lower === 'apple'
        ? 'Apple'
        : lower === 'microsoft'
          ? 'Microsoft'
          : lower === 'github'
            ? 'GitHub'
            : lower === 'oauth'
              ? 'OAuth'
              : normalized
  return isZh ? `使用 ${provider} 登录` : `Signed in with ${provider}`
}

export default function CockpitAccountsPage() {
  const scope = useWindowScope()
  return (
    <HostScopeContext.Provider value={scope}>
      <AgentMarkHost.Provider value={scope.hostId}>
        <AccountsContent key={scope.hostId} />
      </AgentMarkHost.Provider>
    </HostScopeContext.Provider>
  )
}

function AccountsContent() {
  const isZh = currentLocale() === 'zh-CN'
  const { hostId } = useHostScope()
  const away = useWindowHostAway() !== null
  const cornered = useCornered()
  const now = useNow()
  const limitView = useLimitView()

  const [view, setView] = useState<AccountsView>(readSavedView)
  const [platform, setPlatform] = useState<CockpitPlatform>(readSavedPlatform)
  const [analyticsDays, setAnalyticsDays] = useState<AnalyticsDays>(30)
  const [analyticsPlatform, setAnalyticsPlatform] = useState<AnalyticsPlatform>('all')
  const analyticsKey = `${analyticsPlatform}:${analyticsDays}`
  const [analyticsEntry, setAnalyticsEntry] = useState<{
    key: string
    data: CockpitAccountsAnalytics
  } | null>(null)
  const analytics = analyticsEntry?.key === analyticsKey ? analyticsEntry.data : null
  const [analyticsLoading, setAnalyticsLoading] = useState(false)
  const [analyticsErrorEntry, setAnalyticsErrorEntry] = useState<{
    key: string
    message: string
  } | null>(null)
  const analyticsError =
    analyticsErrorEntry?.key === analyticsKey ? analyticsErrorEntry.message : null
  const analyticsPending =
    analyticsLoading || (view === 'analytics' && !away && analytics === null && analyticsError === null)
  const analyticsSeq = useRef(0)
  const [snapshot, setSnapshot] = useState<CockpitAccountsSnapshot | null>(null)
  const [snapshotTick, setSnapshotTick] = useState(0)
  const [loading, setLoading] = useState(true)
  const [refreshingPlatform, setRefreshingPlatform] = useState(false)
  const [refreshingIds, setRefreshingIds] = useState<Record<string, boolean>>({})
  const [switchingKey, setSwitchingKey] = useState<string | null>(null)
  const [inspectCreditsAccountId, setInspectCreditsAccountId] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(true)
  const snapshotSeq = useRef(0)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const switchView = (next: AccountsView) => {
    setView(next)
    try {
      localStorage.setItem(VIEW_STORAGE_KEY, next)
    } catch {
      // ignore
    }
  }

  const loadAnalytics = useCallback(
    async (opts?: { days?: AnalyticsDays; targetPlatform?: AnalyticsPlatform }) => {
      if (away) return
      const days = opts?.days ?? analyticsDays
      const targetPlatform = opts?.targetPlatform ?? analyticsPlatform
      const reqKey = `${targetPlatform}:${days}`
      const seq = ++analyticsSeq.current
      setAnalyticsLoading(true)
      setAnalyticsErrorEntry(null)
      try {
        const res = await hostAt(hostId, 'cockpit.accounts.analytics', {
          days,
          platform: targetPlatform,
        })
        if (!mounted.current || seq !== analyticsSeq.current) return
        setAnalyticsEntry({ key: reqKey, data: res })
        setAnalyticsErrorEntry(null)
      } catch (err) {
        if (!mounted.current || seq !== analyticsSeq.current) return
        setAnalyticsErrorEntry({ key: reqKey, message: errorMessage(err) })
      } finally {
        if (mounted.current && seq === analyticsSeq.current) setAnalyticsLoading(false)
      }
    },
    [analyticsDays, analyticsPlatform, away, hostId],
  )

  useEffect(() => {
    if (view !== 'analytics' || away || snapshotTick === 0) return
    let cancelled = false
    const reqKey = `${analyticsPlatform}:${analyticsDays}`
    const seq = ++analyticsSeq.current
    void hostAt(hostId, 'cockpit.accounts.analytics', {
      days: analyticsDays,
      platform: analyticsPlatform,
    })
      .then((res) => {
        if (cancelled || !mounted.current || seq !== analyticsSeq.current) return
        setAnalyticsEntry({ key: reqKey, data: res })
        setAnalyticsErrorEntry(null)
      })
      .catch((err) => {
        if (cancelled || !mounted.current || seq !== analyticsSeq.current) return
        setAnalyticsErrorEntry({ key: reqKey, message: errorMessage(err) })
      })
    return () => {
      cancelled = true
    }
  }, [analyticsDays, analyticsPlatform, away, hostId, snapshotTick, view])

  const selectPlatform = (next: CockpitPlatform) => {
    setPlatform(next)
    try {
      localStorage.setItem(PLATFORM_STORAGE_KEY, next)
    } catch {
      // ignore
    }
  }

  const loadAll = useCallback(
    async (opts?: { refresh?: boolean; targetPlatform?: CockpitPlatform; accountId?: string }) => {
      if (away) return
      const refresh = opts?.refresh === true
      const targetPlatform = opts?.targetPlatform
      const accountId = opts?.accountId
      const seq = ++snapshotSeq.current
      if (refresh && accountId) {
        setRefreshingIds((prev) => ({ ...prev, [accountId]: true }))
      } else if (refresh) {
        setRefreshingPlatform(true)
      }
      try {
        const result = await hostAt(hostId, 'cockpit.accounts.read', {
          ...(refresh && targetPlatform ? { platform: targetPlatform } : {}),
          ...(refresh && accountId ? { accountId } : {}),
          ...(refresh ? { refresh: true } : {}),
        })
        if (!mounted.current || seq !== snapshotSeq.current) return
        setSnapshot((prev) => {
          if (!refresh || !targetPlatform || !prev) return result
          const others = prev.accounts.filter((item) => item.platform !== targetPlatform)
          return {
            ...result,
            platforms: prev.platforms.length ? prev.platforms : result.platforms,
            accounts: [...others, ...result.accounts],
          }
        })
        setSnapshotTick((n) => n + 1)
        setError(null)
        if (refresh) {
          if (result.warnings.length > 0) {
            toast(result.warnings[0]!)
          } else {
            toast(isZh ? '账号配额已刷新' : 'Account quotas refreshed')
          }
        }
      } catch (err) {
        if (!mounted.current) return
        const msg = errorMessage(err)
        setError(msg)
        if (refresh) toast(msg)
      } finally {
        if (mounted.current) {
          setLoading(false)
          if (refresh && accountId) {
            setRefreshingIds((prev) => {
              const next = { ...prev }
              delete next[accountId]
              return next
            })
          } else if (refresh) {
            setRefreshingPlatform(false)
          }
        }
      }
    },
    [away, hostId, isZh],
  )

  useEffect(() => {
    if (away) return
    let cancelled = false
    const seq = ++snapshotSeq.current
    void hostAt(hostId, 'cockpit.accounts.read', {})
      .then((result) => {
        if (cancelled || seq !== snapshotSeq.current) return
        setSnapshot(result)
        setSnapshotTick((n) => n + 1)
        setError(null)
      })
      .catch((err) => {
        if (cancelled || seq !== snapshotSeq.current) return
        setError(errorMessage(err))
        setSnapshotTick((n) => n + 1)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [away, hostId])

  useEffect(() => {
    if (away) return
    const timer = window.setInterval(() => {
      if (switchingKey !== null) return
      void loadAll()
    }, AUTO_POLL_MS)
    return () => window.clearInterval(timer)
  }, [away, loadAll, switchingKey])

  const handleSwitch = useCallback(
    async (card: CockpitAccountCard) => {
      const key = `${card.platform}:${card.id}`
      const seq = ++snapshotSeq.current
      setSwitchingKey(key)
      try {
        const result = await hostAt(hostId, 'cockpit.accounts.switch', {
          platform: card.platform,
          accountId: card.id,
        })
        if (!mounted.current || seq !== snapshotSeq.current) return
        setSnapshot(result.snapshot)
        if (result.ok) {
          toast(
            isZh
              ? `已切换 ${PLATFORM_LABEL[card.platform]} 账号：${card.email || card.id}`
              : `Switched ${PLATFORM_LABEL[card.platform]} account: ${card.email || card.id}`,
          )
        } else {
          toast(result.warnings[0] ?? (isZh ? '切换账号失败' : 'Failed to switch account'))
        }
      } catch (err) {
        if (mounted.current) toast(errorMessage(err))
      } finally {
        if (mounted.current) setSwitchingKey(null)
      }
    },
    [hostId, isZh],
  )

  const handleCopyEmail = useCallback(
    (card: CockpitAccountCard) => {
      if (!card.email) return
      void navigator.clipboard?.writeText(card.email)
      setCopiedId(card.id)
      toast(isZh ? '已复制账号邮箱' : 'Copied account email')
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === card.id ? null : cur))
      }, 1600)
    },
    [isZh],
  )

  const counts = useMemo(() => {
    const map: Record<CockpitPlatform, number> = {
      codex: 0,
      antigravity: 0,
      claude: 0,
      grok: 0,
    }
    for (const acc of snapshot?.accounts ?? []) {
      map[acc.platform] += 1
    }
    return map
  }, [snapshot])

  const visibleAccounts = useMemo(
    () => (snapshot?.accounts ?? []).filter((acc) => acc.platform === platform),
    [snapshot, platform],
  )

  const title = isZh ? '账号' : 'Accounts'

  return (
    <div className="k-acc">
      <header className="k-acc__head app-region-drag" data-cornered={cornered || undefined}>
        <span className="k-acc__lead">
          {cornered && <CornerControlsSpace />}
          <h1 className="k-acc__title">{title}</h1>
          <span className="app-region-no-drag">
            <SegmentedControl<AccountsView>
              aria-label={title}
              variant="tray"
              size="sm"
              value={view}
              onChange={switchView}
              options={[
                { value: 'accounts', label: isZh ? '账号' : 'Accounts' },
                { value: 'analytics', label: isZh ? '额度统计' : 'Analytics' },
              ]}
            />
          </span>
        </span>
        <span className="k-acc__actions">
          {view === 'accounts' && snapshot && (
            <span className="k-acc__status">
              <span className="k-acc__dot" data-off={!snapshot.automationConnected || undefined} />
              <span>
                {snapshot.automationConnected
                  ? isZh
                    ? 'Cockpit 在线'
                    : 'Cockpit connected'
                  : isZh
                    ? 'Cockpit 未连接'
                    : 'Cockpit offline'}
              </span>
            </span>
          )}
          {view === 'accounts' && <LimitViewSwitch />}
          <button
            type="button"
            className={`k-acc__btn ${(view === 'accounts' ? refreshingPlatform : analyticsLoading) ? 'k-acc__spin' : ''}`}
            disabled={
              away ||
              (view === 'accounts' ? refreshingPlatform || !snapshot?.available : analyticsLoading)
            }
            onClick={() =>
              view === 'accounts'
                ? void loadAll({ refresh: true, targetPlatform: platform })
                : void loadAnalytics()
            }
          >
            <Icon icon={RefreshIcon} size={14} />
            <span>
              {(view === 'accounts' ? refreshingPlatform : analyticsLoading)
                ? isZh
                  ? '刷新中…'
                  : 'Refreshing…'
                : isZh
                  ? '刷新'
                  : 'Refresh'}
            </span>
          </button>
        </span>
      </header>

      <div className="k-acc__content">
        {away && <WindowHostAway read />}
        <AwayContent away={away}>
          {view === 'analytics' ? (
            <AccountsAnalyticsView
              analytics={analytics}
              loading={analyticsPending}
              error={analyticsError}
              days={analyticsDays}
              platform={analyticsPlatform}
              isZh={isZh}
              onChangeDays={setAnalyticsDays}
              onChangePlatform={setAnalyticsPlatform}
            />
          ) : (
            <>
              <div className="k-acc__tabs" role="tablist" aria-label={title}>
            {COCKPIT_PLATFORMS.map((item) => (
              <button
                key={item}
                type="button"
                role="tab"
                aria-selected={platform === item}
                className="k-acc__tab"
                data-active={platform === item || undefined}
                onClick={() => selectPlatform(item)}
              >
                <AgentMark agent={PLATFORM_AGENT[item]} size={15} />
                <span>{PLATFORM_LABEL[item]}</span>
                <span className="k-acc__tab-count">{counts[item]}</span>
              </button>
            ))}
          </div>

          {error && (
            <div className="k-acc__notice">
              <Icon icon={Alert02Icon} size={15} />
              <span>{error}</span>
            </div>
          )}

          {!error && snapshot && snapshot.warnings.length > 0 && (
            <div className="k-acc__notice">
              <Icon icon={Alert02Icon} size={15} />
              <span>{snapshot.warnings[0]}</span>
            </div>
          )}

          {loading && !snapshot ? (
            <div className="k-acc__grid">
              <Skeleton className="k-acc__skeleton-card" />
              <Skeleton className="k-acc__skeleton-card" />
              <Skeleton className="k-acc__skeleton-card" />
            </div>
          ) : !snapshot?.available ? (
            <div className="k-acc__empty">
              <div className="k-acc__empty-title">
                {isZh ? '未检测到 Cockpit Tools 账号目录' : 'Cockpit Tools data not found'}
              </div>
              <div className="k-acc__empty-desc">
                {isZh
                  ? '请确认本机已安装并运行 Cockpit Tools（会在 ~/.antigravity_cockpit/ 存储账号信息）。'
                  : 'Make sure Cockpit Tools is installed and running on this host (~/.antigravity_cockpit/).'}
              </div>
            </div>
          ) : visibleAccounts.length === 0 ? (
            <div className="k-acc__empty">
              <div className="k-acc__empty-title">
                {isZh
                  ? `暂无 ${PLATFORM_LABEL[platform]} 账号`
                  : `No ${PLATFORM_LABEL[platform]} accounts`}
              </div>
              <div className="k-acc__empty-desc">
                {isZh
                  ? '在 Cockpit Tools 中添加并登录后，这里会自动同步展示额度、有效期并支持一键切号。'
                  : 'Add and sign in to accounts in Cockpit Tools to view quotas and switch accounts here.'}
              </div>
            </div>
          ) : (
            <div className="k-acc__grid">
              {visibleAccounts.map((card) => (
                <AccountCardView
                  key={`${card.platform}:${card.id}`}
                  card={card}
                  now={now}
                  isZh={isZh}
                  away={away}
                  limitView={limitView}
                  copied={copiedId === card.id}
                  refreshing={!!refreshingIds[card.id]}
                  switching={switchingKey === `${card.platform}:${card.id}`}
                  anySwitching={switchingKey !== null}
                  onCopy={() => handleCopyEmail(card)}
                  onRefresh={() =>
                    void loadAll({
                      refresh: true,
                      targetPlatform: card.platform,
                      accountId: card.id,
                    })
                  }
                  onOpenResetCredits={
                    card.platform === 'codex' && (card.resetCredits?.availableCount ?? 0) > 0
                      ? () => {
                          setInspectCreditsAccountId(card.id)
                          if (
                            !card.resetCredits?.items?.length &&
                            card.resetCredits?.detailsState !== 'read'
                          ) {
                            void loadAll({
                              refresh: true,
                              targetPlatform: 'codex',
                              accountId: card.id,
                            })
                          }
                        }
                      : undefined
                  }
                  onSwitch={() => void handleSwitch(card)}
                />
              ))}
            </div>
          )}
            </>
          )}
        </AwayContent>
      </div>
      {(() => {
        const inspectCard = inspectCreditsAccountId
          ? ((snapshot?.accounts ?? []).find(
              (acc) => acc.platform === 'codex' && acc.id === inspectCreditsAccountId,
            ) ?? null)
          : null
        if (!inspectCard) return null
        return (
          <CodexResetCreditsDialog
            key={inspectCard.id}
            card={inspectCard}
            hostId={hostId}
            now={now}
            isZh={isZh}
            away={away}
            refreshing={!!refreshingIds[inspectCard.id]}
            onRefresh={() =>
              void loadAll({
                refresh: true,
                targetPlatform: 'codex',
                accountId: inspectCard.id,
              })
            }
            onSnapshotUpdated={(nextSnapshot) => {
              snapshotSeq.current += 1
              setSnapshot((prev) => {
                const onlyCodex =
                  nextSnapshot.accounts.length > 0 &&
                  nextSnapshot.accounts.every((acc) => acc.platform === 'codex')
                if (prev && onlyCodex && prev.accounts.some((acc) => acc.platform !== 'codex')) {
                  return {
                    ...nextSnapshot,
                    platforms: prev.platforms.length ? prev.platforms : nextSnapshot.platforms,
                    accounts: [
                      ...prev.accounts.filter((acc) => acc.platform !== 'codex'),
                      ...nextSnapshot.accounts,
                    ],
                  }
                }
                return nextSnapshot
              })
            }}
            onClose={() => setInspectCreditsAccountId(null)}
          />
        )
      })()}
    </div>
  )
}

function AccountCardView({
  card,
  now,
  isZh,
  away,
  limitView,
  copied,
  refreshing,
  switching,
  anySwitching,
  onCopy,
  onRefresh,
  onOpenResetCredits,
  onSwitch,
}: {
  card: CockpitAccountCard
  now: number
  isZh: boolean
  away: boolean
  limitView: LimitView
  copied: boolean
  refreshing: boolean
  switching: boolean
  anySwitching: boolean
  onCopy: () => void
  onRefresh: () => void
  onOpenResetCredits?: () => void
  onSwitch: () => void
}) {
  const subMs = card.subscriptionActiveUntil ? Date.parse(card.subscriptionActiveUntil) : NaN
  const hasSub = Number.isFinite(subMs)
  const subDays = hasSub ? Math.ceil((subMs - now) / DAY_MS) : null
  const subTone: Tone =
    subDays === null ? 'ok' : subDays <= 0 ? 'bad' : subDays <= 3 ? 'warn' : 'ok'

  const resetCredits = card.resetCredits
  const showResetExpiry = !!resetCredits && resetCredits.availableCount > 0
  const creditExpMs = resetCredits?.nextExpiresAt ?? null
  const creditCountdown = creditExpMs ? formatCountdown(creditExpMs, now) : null
  const creditExpired = creditExpMs !== null && creditExpMs <= now
  const creditUrgent =
    creditExpMs !== null && (creditExpired || creditExpMs - now < URGENT_RESET_MS)

  const authLine = authDisplay(card.authLabel, isZh)
  const speed = speedLabel(card.speedMode, isZh)

  return (
    <article className="k-acc__card" data-current={card.isCurrent || undefined}>
      {/* Top: email + current badge + plan badge */}
      <div className="k-acc__card-top">
        <button
          type="button"
          className="k-acc__email-btn"
          title={card.email || card.id}
          onClick={onCopy}
        >
          <span className="k-acc__email">{card.email || card.name || card.id}</span>
          <span className="k-acc__copy-icon">
            <Icon icon={copied ? Tick02Icon : Copy01Icon} size={13} />
          </span>
        </button>
        <div className="k-acc__badges">
          {card.isCurrent && (
            <span className="k-acc__pill k-acc__pill--current">{isZh ? '当前' : 'Current'}</span>
          )}
          {card.plan && <span className="k-acc__pill k-acc__pill--plan">{card.plan}</span>}
        </div>
      </div>

      {/* Meta row: Team Name + reset credit count + source + proxy + tags */}
      {(card.name ||
        (resetCredits && resetCredits.availableCount > 0) ||
        card.source === 'quosparr' ||
        card.proxyEnabled ||
        card.tags.length > 0) && (
        <div className="k-acc__meta-row">
          {card.name && (
            <span className="k-acc__team" title={card.name}>
              {card.platform === 'codex' ? `Team: ${card.name}` : card.name}
            </span>
          )}
          {resetCredits && resetCredits.availableCount > 0 &&
            (onOpenResetCredits ? (
              <button
                type="button"
                className="k-acc__pill k-acc__pill--reset k-acc__pill--interactive"
                onClick={onOpenResetCredits}
              >
                <Icon icon={RefreshIcon} size={11} />
                <span>
                  {isZh
                    ? `重置 ${resetCredits.availableCount} · 详情`
                    : `Reset ${resetCredits.availableCount} · Details`}
                </span>
              </button>
            ) : (
              <span className="k-acc__pill k-acc__pill--reset">
                <Icon icon={RefreshIcon} size={11} />
                <span>
                  {isZh
                    ? `重置 ${resetCredits.availableCount}`
                    : `Reset ${resetCredits.availableCount}`}
                </span>
              </span>
            ))}
          {card.source === 'quosparr' && <span className="k-acc__pill">Quosparr</span>}
          {card.proxyEnabled && (
            <span className="k-acc__pill">
              <Icon icon={Shield01Icon} size={11} />
              <span>{isZh ? '代理' : 'Proxy'}</span>
            </span>
          )}
          {card.tags.map((tag) => (
            <span key={tag} className="k-acc__pill">
              {tag}
            </span>
          ))}
        </div>
      )}

      {/* Next reset-credit expiry line (Codex voucher / recharge reset expiry) */}
      {showResetExpiry && (
        <div className="k-acc__credit-row">
          <div className="k-acc__credit-expiry" data-urgent={creditUrgent || undefined}>
            {creditExpMs === null
              ? isZh
                ? '最近重置到期 时间未知'
                : 'Next reset expiry: unknown'
              : creditExpired
                ? isZh
                  ? `最近重置到期 已过期 (${formatMonthDayTime(creditExpMs)})`
                  : `Next reset expired (${formatMonthDayTime(creditExpMs)})`
                : isZh
                  ? `最近重置到期 ${creditCountdown} (${formatMonthDayTime(creditExpMs)})`
                  : `Next reset expires in ${creditCountdown} (${formatMonthDayTime(creditExpMs)})`}
          </div>
          {onOpenResetCredits && (
            <button type="button" className="k-acc__credit-link" onClick={onOpenResetCredits}>
              {isZh ? '查看/使用' : 'Manage'}
            </button>
          )}
        </div>
      )}

      {/* Auth & user id line */}
      {(authLine || card.userId) && (
        <div
          className="k-acc__auth"
          title={[authLine, card.userId ? `${isZh ? '用户 ID' : 'User ID'}: ${card.userId}` : null]
            .filter(Boolean)
            .join(' | ')}
        >
          {[authLine, card.userId ? `${isZh ? '用户 ID' : 'User ID'}: ${card.userId}` : null]
            .filter(Boolean)
            .join(' | ')}
        </div>
      )}

      {card.extraNote && <div className="k-acc__note">{card.extraNote}</div>}

      {/* Quota windows */}
      <div className="k-acc__windows">
        {card.windows.length === 0 ? (
          <div className="k-acc__no-quota">{isZh ? '暂无配额数据' : 'No quota data'}</div>
        ) : (
          card.windows.map((win) => {
            const norm = normalizedQuota(win.remainingPercent)
            const shown = norm ? (limitView === 'used' ? norm.used : norm.remaining) : null
            const tone = norm ? toneForRemaining(norm.remaining) : 'ok'
            const resetMs = win.resetsAt ?? null
            const cd = resetMs ? formatCountdown(resetMs, now) : null
            return (
              <div key={win.id} className="k-acc__win">
                <div className="k-acc__win-head">
                  <span className="k-acc__win-label">{win.label}</span>
                  <span className="k-acc__win-pct" data-tone={tone}>
                    {shown !== null ? `${shown}%` : '—'}
                  </span>
                </div>
                {shown !== null && (
                  <div className="k-acc__bar">
                    <div
                      className="k-acc__bar-fill"
                      data-tone={tone}
                      style={{ width: `${shown}%` }}
                    />
                  </div>
                )}
                {resetMs !== null && (
                  <div className="k-acc__win-reset">
                    {cd
                      ? `${cd} (${formatMonthDayTime(resetMs)})`
                      : `${isZh ? '已重置' : 'Reset'} (${formatMonthDayTime(resetMs)})`}
                  </div>
                )}
                {win.cost && (() => {
                  const info = windowCostLabel(win.cost, isZh)
                  return (
                    <div className="k-acc__win-cost">
                      <span className="k-acc__win-cost-actual">{info.actual}</span>
                      {info.estimate && (
                        <span
                          className="k-acc__win-cost-est"
                          data-muted={info.muted || undefined}
                        >
                          · {info.estimate}
                        </span>
                      )}
                    </div>
                  )
                })()}
              </div>
            )
          })
        )}
      </div>

      {/* Subscription expiry box + per-card refresh */}
      {hasSub && subDays !== null && (
        <div className="k-acc__sub">
          <span className="k-acc__sub-left" data-tone={subTone}>
            <Icon icon={Calendar03Icon} size={14} />
            <span>
              {subDays <= 0
                ? isZh
                  ? '订阅已过期'
                  : 'Subscription expired'
                : isZh
                  ? `订阅有效期 ${subDays}天`
                  : `Subscription ${subDays}d`}
            </span>
          </span>
          <span className="k-acc__sub-right">
            <span className="k-acc__sub-date">{formatFullDateTime(subMs, false)}</span>
            <button
              type="button"
              className={`k-acc__btn k-acc__btn--ghost ${refreshing ? 'k-acc__spin' : ''}`}
              disabled={away || refreshing}
              onClick={onRefresh}
            >
              {refreshing ? (isZh ? '刷新中' : '…') : isZh ? '刷新' : 'Refresh'}
            </button>
          </span>
        </div>
      )}

      {/* Footer: last switched time + speed + switch button */}
      <div className="k-acc__foot">
        <span className="k-acc__switched">
          <Icon icon={Clock01Icon} size={13} />
          <span>
            {card.lastSwitchedAt
              ? `${isZh ? '切换时间' : 'Switched'}: ${formatFullDateTime(card.lastSwitchedAt, true)}`
              : card.quotaUpdatedAt
                ? `${isZh ? '更新于' : 'Updated'}: ${formatFullDateTime(card.quotaUpdatedAt, true)}`
                : isZh
                  ? '暂无切换记录'
                  : 'Not switched yet'}
          </span>
        </span>
        <div className="k-acc__foot-actions">
          {!hasSub && (
            <button
              type="button"
              className={`k-acc__btn k-acc__btn--ghost ${refreshing ? 'k-acc__spin' : ''}`}
              disabled={away || refreshing}
              onClick={onRefresh}
              title={isZh ? '刷新配额' : 'Refresh quota'}
            >
              <Icon icon={RefreshIcon} size={13} />
            </button>
          )}
          {speed && <span className="k-acc__pill">{speed}</span>}
          {card.isCurrent ? (
            <span className="k-acc__active-label">{isZh ? '当前使用' : 'Active'}</span>
          ) : card.switchable !== false ? (
            <button
              type="button"
              className="k-acc__btn k-acc__btn--switch"
              disabled={away || anySwitching}
              onClick={onSwitch}
            >
              <Icon icon={ArrowReloadHorizontalIcon} size={12} />
              <span>
                {switching
                  ? isZh
                    ? '切换中…'
                    : 'Switching…'
                  : isZh
                    ? '切号'
                    : 'Switch'}
              </span>
            </button>
          ) : null}
        </div>
      </div>
    </article>
  )
}

function AccountsAnalyticsView({
  analytics,
  loading,
  error,
  days,
  platform,
  isZh,
  onChangeDays,
  onChangePlatform,
}: {
  analytics: CockpitAccountsAnalytics | null
  loading: boolean
  error: string | null
  days: AnalyticsDays
  platform: AnalyticsPlatform
  isZh: boolean
  onChangeDays: (days: AnalyticsDays) => void
  onChangePlatform: (platform: AnalyticsPlatform) => void
}) {
  const [pickedDate, setPickedDate] = useState<string | null>(null)
  const daily = useMemo(() => analytics?.daily ?? [], [analytics])
  const maxDayUsd = useMemo(
    () => Math.max(0.01, ...daily.map((d) => d.actualUsd)),
    [daily],
  )
  const activeDay =
    (pickedDate !== null ? daily.find((d) => d.day === pickedDate) : undefined) ??
    daily.findLast((d) => d.actualUsd > 0) ??
    daily.at(-1) ??
    null

  return (
    <div className="k-acc__analytics">
      <div className="k-acc__analytics-bar">
        <div className="k-acc__tabs" role="tablist" aria-label={isZh ? '平台筛选' : 'Platform'}>
          <button
            type="button"
            role="tab"
            aria-selected={platform === 'all'}
            className="k-acc__tab"
            data-active={platform === 'all' || undefined}
            onClick={() => onChangePlatform('all')}
          >
            <span>{isZh ? '全部' : 'All'}</span>
          </button>
          {COCKPIT_PLATFORMS.map((item) => (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={platform === item}
              className="k-acc__tab"
              data-active={platform === item || undefined}
              onClick={() => onChangePlatform(item)}
            >
              <AgentMark agent={PLATFORM_AGENT[item]} size={15} />
              <span>{PLATFORM_LABEL[item]}</span>
            </button>
          ))}
        </div>
        <SegmentedControl<'7' | '30' | '60'>
          aria-label={isZh ? '统计周期' : 'Range'}
          variant="tray"
          size="sm"
          value={String(days) as '7' | '30' | '60'}
          onChange={(v) => onChangeDays(Number(v) as AnalyticsDays)}
          options={[
            { value: '7', label: '7D' },
            { value: '30', label: '30D' },
            { value: '60', label: '60D' },
          ]}
        />
      </div>

      {error && (
        <div className="k-acc__notice">
          <Icon icon={Alert02Icon} size={15} />
          <span>{error}</span>
        </div>
      )}

      {loading && !analytics ? (
        <div className="k-acc__kpi-grid">
          <Skeleton className="k-acc__skeleton-kpi" />
          <Skeleton className="k-acc__skeleton-kpi" />
          <Skeleton className="k-acc__skeleton-kpi" />
          <Skeleton className="k-acc__skeleton-kpi" />
        </div>
      ) : !analytics ? (
        <div className="k-acc__empty">
          <div className="k-acc__empty-title">
            {isZh ? '暂无账号额度统计数据' : 'No account quota analytics yet'}
          </div>
        </div>
      ) : (
        <>
          <div className="k-acc__kpi-grid">
            <div className="k-acc__kpi">
              <span className="k-acc__kpi-label">
                {isZh ? `近 ${analytics.days} 天累计金额` : `Last ${analytics.days}d spend`}
              </span>
              <span className="k-acc__kpi-value">{formatUsd(analytics.totalActualUsd)}</span>
              <span className="k-acc__kpi-sub">
                {formatTokens(analytics.totalTokens)} tokens
              </span>
            </div>
            <div className="k-acc__kpi">
              <span className="k-acc__kpi-label">
                {isZh ? '5h 窗口预估满额均值' : 'Avg 5h cap estimate'}
              </span>
              <span className="k-acc__kpi-value">
                {analytics.avgFiveHourCapUsd !== null
                  ? `~${formatUsd(analytics.avgFiveHourCapUsd)}`
                  : '—'}
              </span>
              <span className="k-acc__kpi-sub">
                {isZh ? '仅统计使用率 ≥ 5% 的有效周期' : 'Windows with ≥ 5% used'}
              </span>
            </div>
            <div className="k-acc__kpi">
              <span className="k-acc__kpi-label">
                {isZh ? '周限窗口预估满额均值' : 'Avg weekly cap estimate'}
              </span>
              <span className="k-acc__kpi-value">
                {analytics.avgWeeklyCapUsd !== null
                  ? `~${formatUsd(analytics.avgWeeklyCapUsd)}`
                  : '—'}
              </span>
              <span className="k-acc__kpi-sub">
                {isZh ? '按公开模型 API 价格折算' : 'At public API list prices'}
              </span>
            </div>
            <div className="k-acc__kpi">
              <span className="k-acc__kpi-label">
                {isZh ? '已归因账号' : 'Attributed accounts'}
              </span>
              <span className="k-acc__kpi-value">{analytics.accounts.length}</span>
              <span className="k-acc__kpi-sub">
                {isZh
                  ? `自动保留最近 ${analytics.retentionDays} 天`
                  : `Retained for ${analytics.retentionDays} days`}
              </span>
            </div>
          </div>

          {/* Daily trend chart */}
          <section className="k-acc__panel">
            <div className="k-acc__panel-head">
              <span className="k-acc__panel-title">
                {isZh ? '每日折算金额趋势（UTC）' : 'Daily estimated spend (UTC)'}
              </span>
              {activeDay && (
                <span className="k-acc__panel-meta">
                  {activeDay.day} · {formatUsd(activeDay.actualUsd)} ·{' '}
                  {formatTokens(activeDay.tokens)} tokens
                </span>
              )}
            </div>
            {daily.every((d) => d.actualUsd === 0) ? (
              <div className="k-acc__panel-empty">
                {isZh
                  ? '暂无该周期内的归因消耗记录。从启用追踪后的新对话和切号周期会自动累计在此。'
                  : 'No attributed spend recorded in this range yet. New sessions and switches accumulate automatically.'}
              </div>
            ) : (
              <>
                <div className="k-acc__chart" role="list">
                  {daily.map((day) => {
                    const heightPct =
                      day.actualUsd > 0
                        ? Math.max(6, Math.round((day.actualUsd / maxDayUsd) * 100))
                        : 2
                    return (
                      <button
                        key={day.day}
                        type="button"
                        className="k-acc__chart-bar"
                        data-zero={day.actualUsd === 0 || undefined}
                        data-picked={pickedDate === day.day || undefined}
                        style={{ height: `${heightPct}%` }}
                        title={`${day.day}: ${formatUsd(day.actualUsd)} (${formatTokens(day.tokens)} tokens)`}
                        onMouseEnter={() => setPickedDate(day.day)}
                        onClick={() => setPickedDate(day.day)}
                      />
                    )
                  })}
                </div>
                <div className="k-acc__chart-axis">
                  <span>{daily[0]?.day ?? ''}</span>
                  <span>{daily[Math.floor(daily.length / 2)]?.day ?? ''}</span>
                  <span>{daily.at(-1)?.day ?? ''}</span>
                </div>
              </>
            )}
          </section>

          {/* Per-account summary */}
          <section className="k-acc__panel">
            <div className="k-acc__panel-head">
              <span className="k-acc__panel-title">
                {isZh ? '各账号 5h / 周限满额与累计统计' : 'Per-account spend & window caps'}
              </span>
              <span className="k-acc__panel-meta">
                {isZh ? `${analytics.accounts.length} 个账号` : `${analytics.accounts.length} accounts`}
              </span>
            </div>
            {analytics.accounts.length === 0 ? (
              <div className="k-acc__panel-empty">
                {isZh ? '暂无按账号归因记录' : 'No per-account records yet'}
              </div>
            ) : (
              <div className="k-acc__table-wrap">
                <table className="k-acc__table">
                  <thead>
                    <tr>
                      <th>{isZh ? '账号' : 'Account'}</th>
                      <th>{isZh ? '累计金额' : 'Total USD'}</th>
                      <th>{isZh ? 'Token' : 'Tokens'}</th>
                      <th>{isZh ? '5h 预估均额' : 'Avg 5h cap'}</th>
                      <th>{isZh ? '周限预估均额' : 'Avg weekly cap'}</th>
                      <th>{isZh ? '最近 5h / 周限实耗' : 'Latest 5h / 7d'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {analytics.accounts.map((acc) => (
                      <tr key={`${acc.platform}:${acc.accountId}`}>
                        <td>
                          <div className="k-acc__table-acc">
                            <AgentMark agent={PLATFORM_AGENT[acc.platform]} size={15} />
                            <span className="k-acc__table-email" title={acc.email}>
                              {acc.email || acc.accountId}
                            </span>
                            {acc.plan && <span className="k-acc__pill">{acc.plan}</span>}
                          </div>
                        </td>
                        <td className="k-acc__num">{formatUsd(acc.actualUsd)}</td>
                        <td className="k-acc__num">{formatTokens(acc.tokens)}</td>
                        <td className="k-acc__num">
                          {acc.avgFiveHourCapUsd !== null
                            ? `~${formatUsd(acc.avgFiveHourCapUsd)} (${acc.fiveHourSamples})`
                            : '—'}
                        </td>
                        <td className="k-acc__num">
                          {acc.avgWeeklyCapUsd !== null
                            ? `~${formatUsd(acc.avgWeeklyCapUsd)} (${acc.weeklySamples})`
                            : '—'}
                        </td>
                        <td className="k-acc__num">
                          {formatUsd(acc.latestFiveHourUsd)} / {formatUsd(acc.latestWeeklyUsd)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Recent window history */}
          <section className="k-acc__panel">
            <div className="k-acc__panel-head">
              <span className="k-acc__panel-title">
                {isZh ? '历史配额窗口记录' : 'Recent quota windows'}
              </span>
              <span className="k-acc__panel-meta">
                {isZh
                  ? `最近 ${analytics.recentWindows.length} 条`
                  : `Latest ${analytics.recentWindows.length}`}
              </span>
            </div>
            {analytics.recentWindows.length === 0 ? (
              <div className="k-acc__panel-empty">
                {isZh ? '暂无历史窗口记录' : 'No recorded quota windows yet'}
              </div>
            ) : (
              <div className="k-acc__win-hist">
                {analytics.recentWindows.slice(0, 30).map((w) => (
                  <div
                    key={`${w.platform}:${w.accountId}:${w.windowId}:${w.resetsAt}`}
                    className="k-acc__win-hist-row"
                  >
                    <div className="k-acc__win-hist-left">
                      <AgentMark agent={PLATFORM_AGENT[w.platform]} size={14} />
                      <span className="k-acc__pill">
                        {w.windowKind === '5h'
                          ? '5h'
                          : w.windowKind === 'weekly'
                            ? isZh
                              ? '周限'
                              : '7d'
                            : w.windowId}
                      </span>
                      <span className="k-acc__table-email" title={w.email}>
                        {w.email || w.accountId}
                      </span>
                      <span className="k-acc__panel-meta">
                        {formatMonthDayTime(w.windowStart)} → {formatMonthDayTime(w.resetsAt)}
                      </span>
                    </div>
                    <div className="k-acc__win-hist-right">
                      <span className="k-acc__num">{Math.round(w.maxUsedPercent)}%</span>
                      <span className="k-acc__num">{formatUsd(w.actualUsd)}</span>
                      <span className="k-acc__panel-meta k-acc__num">
                        {w.estimatedCapUsd !== null
                          ? isZh
                            ? `满额 ~${formatUsd(w.estimatedCapUsd)}`
                            : `Cap ~${formatUsd(w.estimatedCapUsd)}`
                          : '—'}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  )
}

function CodexResetCreditsDialog({
  card,
  hostId,
  now,
  isZh,
  away,
  refreshing,
  onRefresh,
  onSnapshotUpdated,
  onClose,
}: {
  card: CockpitAccountCard
  hostId: string | null
  now: number
  isZh: boolean
  away: boolean
  refreshing: boolean
  onRefresh: () => void
  onSnapshotUpdated: (snapshot: CockpitAccountsSnapshot) => void
  onClose: () => void
}) {
  const items = card.resetCredits?.items ?? []
  const count = card.resetCredits?.availableCount ?? items.length
  const [pickedOverride, setPickedOverride] = useState<string | null>(null)
  const picked =
    pickedOverride !== null
      ? items.some((item) => item.id === pickedOverride)
        ? pickedOverride
        : null
      : (items[0]?.id ?? null)
  const requestIdsRef = useRef<Map<string, string>>(new Map())
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)

  const redeem = async () => {
    if (!picked) return
    setPickedOverride(picked)
    let requestId = requestIdsRef.current.get(picked)
    if (!requestId) {
      requestId = randomId()
      requestIdsRef.current.set(picked, requestId)
    }
    setBusy(true)
    setFeedback(null)
    try {
      const res = await hostAt(hostId, 'cockpit.accounts.redeemResetCredit', {
        platform: 'codex',
        accountId: card.id,
        creditId: picked,
        requestId,
      })
      onSnapshotUpdated(res.snapshot)
      if (res.code === 'reset') {
        requestIdsRef.current.delete(picked)
        toast(isZh ? '已使用 1 张重置卡，配额已重置' : 'Used 1 reset card; quota reset')
        onClose()
        return
      }
      if (res.code === 'already_redeemed') {
        requestIdsRef.current.delete(picked)
        toast(isZh ? '该重置卡已被使用' : 'This reset card was already used')
        onClose()
        return
      }
      if (res.code === 'nothing_to_reset') {
        setFeedback(
          isZh
            ? '当前限额窗口无需重置。'
            : 'No active rate limit window needs resetting right now.',
        )
      } else if (res.code === 'no_credit') {
        setFeedback(
          isZh ? '该重置卡已不可用。' : 'This reset card is no longer available.',
        )
      } else {
        setFeedback(
          res.warnings[0] ??
            (isZh ? '使用重置卡失败，请稍后重试。' : 'Failed to redeem reset card.'),
        )
      }
    } catch (err) {
      setFeedback(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AlertDialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <AlertDialogContent className="gap-3.5 px-5.5 data-[size=default]:sm:max-w-110">
        <AlertDialogHeader>
          <div className="k-acc__dialog-head">
            <AlertDialogTitle>{isZh ? '重置卡详情' : 'Reset credits'}</AlertDialogTitle>
            <button
              type="button"
              className={`k-acc__btn k-acc__btn--ghost ${refreshing ? 'k-acc__spin' : ''}`}
              disabled={away || refreshing || busy}
              onClick={onRefresh}
            >
              <Icon icon={RefreshIcon} size={13} />
              <span>{refreshing ? (isZh ? '刷新中…' : 'Refreshing…') : isZh ? '刷新' : 'Refresh'}</span>
            </button>
          </div>
        </AlertDialogHeader>
        <AlertDialogDescription className="text-small text-tertiary">
          {card.email || card.id} ·{' '}
          {isZh
            ? `共 ${count} 张可用。使用 1 张将立即重置当前速率限额窗口，不可撤销。`
            : `${count} available. Using 1 immediately resets the active rate limit window and cannot be undone.`}
        </AlertDialogDescription>

        {refreshing && items.length === 0 ? (
          <div className="k-acc__dialog-empty">
            <Spinner />
            <span>{isZh ? '正在拉取重置卡明细…' : 'Loading reset credit details…'}</span>
          </div>
        ) : items.length === 0 ? (
          <div className="k-acc__dialog-empty">
            {card.proxyEnabled
              ? isZh
                ? '该账号配置了独立出口代理，为避免直连泄露已跳过直连拉取明细；请在 Cockpit Tools 中查看或使用。'
                : 'This account uses an isolated proxy; view or redeem credits inside Cockpit Tools.'
              : isZh
                ? '暂未拉取到重置卡明细，可点击右上角刷新重试。'
                : 'No reset credit details loaded yet. Click Refresh to try again.'}
          </div>
        ) : (
          <RadioGroup
            aria-label={isZh ? '选择要使用的重置卡' : 'Select reset credit'}
            value={picked ?? ''}
            onValueChange={(id) => {
              setPickedOverride(id as string)
              setFeedback(null)
            }}
            disabled={busy}
          >
            {items.map((credit, index) => {
              const expMs = credit.expiresAt
              const cd = expMs !== null ? formatCountdown(expMs, now) : null
              const expired = expMs !== null && expMs <= now
              const urgent = expMs !== null && (expired || expMs - now < URGENT_RESET_MS)
              return (
                <RadioGroupTile key={credit.id} value={credit.id}>
                  <span className="k-acc__credit-tile">
                    <span className="k-acc__credit-tile-title">
                      {isZh ? `重置卡 #${index + 1}` : `Card #${index + 1}`}
                      {index === 0 && expMs !== null && (
                        <span className="text-tertiary"> · {isZh ? '最早到期' : 'Soonest'}</span>
                      )}
                    </span>
                    <span
                      className="k-acc__credit-tile-sub"
                      data-urgent={urgent || undefined}
                    >
                      {expMs === null
                        ? isZh
                          ? '永不过期'
                          : 'No expiration'
                        : expired
                          ? isZh
                            ? `已过期 (${formatFullDateTime(expMs, false)})`
                            : `Expired (${formatFullDateTime(expMs, false)})`
                          : isZh
                            ? `剩余 ${cd} (${formatFullDateTime(expMs, false)})`
                            : `Expires in ${cd} (${formatFullDateTime(expMs, false)})`}
                    </span>
                  </span>
                </RadioGroupTile>
              )
            })}
          </RadioGroup>
        )}

        {feedback && <div className="k-acc__dialog-feedback">{feedback}</div>}

        <AlertDialogFooter className="pt-1">
          <AlertDialogCancel disabled={busy}>{isZh ? '关闭' : 'Close'}</AlertDialogCancel>
          <AlertDialogAction
            disabled={away || busy || refreshing || !picked}
            onClick={() => void redeem()}
          >
            {busy && <Spinner data-icon="inline-start" />}
            {isZh ? '使用重置卡' : 'Use 1 card'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
