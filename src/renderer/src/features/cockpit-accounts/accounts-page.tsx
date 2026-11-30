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
  type CockpitAccountsSnapshot,
  type CockpitPlatform,
} from '@shared/cockpit-accounts'
import type { AgentId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { useCornered } from '@renderer/features/shell/corner'
import { CornerControlsSpace } from '@renderer/features/shell/top-bar'
import { AwayContent, WindowHostAway } from '@renderer/features/shell/window-host-away'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useNow } from '@renderer/lib/use-now'
import { HostScopeContext, useHostScope } from '@renderer/stores/host-scope'
import { useWindowHostAway, useWindowScope } from '@renderer/stores/window-host'
import './accounts.css'

const PLATFORM_STORAGE_KEY = 'kettu.cockpitAccounts.platform'
const AUTO_POLL_MS = 60_000
const URGENT_RESET_MS = 12 * 60 * 60 * 1000
const DAY_MS = 86_400_000

type Tone = 'ok' | 'warn' | 'bad'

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

  const [platform, setPlatform] = useState<CockpitPlatform>(readSavedPlatform)
  const [snapshot, setSnapshot] = useState<CockpitAccountsSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshingPlatform, setRefreshingPlatform] = useState(false)
  const [refreshingIds, setRefreshingIds] = useState<Record<string, boolean>>({})
  const [switchingKey, setSwitchingKey] = useState<string | null>(null)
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
        setError(null)
      })
      .catch((err) => {
        if (cancelled || seq !== snapshotSeq.current) return
        setError(errorMessage(err))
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
        </span>
        <span className="k-acc__actions">
          {snapshot && (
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
          <button
            type="button"
            className={`k-acc__btn ${refreshingPlatform ? 'k-acc__spin' : ''}`}
            disabled={away || refreshingPlatform || !snapshot?.available}
            onClick={() => void loadAll({ refresh: true, targetPlatform: platform })}
          >
            <Icon icon={RefreshIcon} size={14} />
            <span>
              {refreshingPlatform ? (isZh ? '刷新中…' : 'Refreshing…') : isZh ? '刷新' : 'Refresh'}
            </span>
          </button>
        </span>
      </header>

      <div className="k-acc__content">
        {away && <WindowHostAway read />}
        <AwayContent away={away}>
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
                  onSwitch={() => void handleSwitch(card)}
                />
              ))}
            </div>
          )}
        </AwayContent>
      </div>
    </div>
  )
}

function AccountCardView({
  card,
  now,
  isZh,
  away,
  copied,
  refreshing,
  switching,
  anySwitching,
  onCopy,
  onRefresh,
  onSwitch,
}: {
  card: CockpitAccountCard
  now: number
  isZh: boolean
  away: boolean
  copied: boolean
  refreshing: boolean
  switching: boolean
  anySwitching: boolean
  onCopy: () => void
  onRefresh: () => void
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

      {/* Meta row: Team Name + reset credit count + proxy + tags */}
      {(card.name ||
        (resetCredits && resetCredits.availableCount > 0) ||
        card.proxyEnabled ||
        card.tags.length > 0) && (
        <div className="k-acc__meta-row">
          {card.name && (
            <span className="k-acc__team" title={card.name}>
              {card.platform === 'codex' ? `Team: ${card.name}` : card.name}
            </span>
          )}
          {resetCredits && resetCredits.availableCount > 0 && (
            <span className="k-acc__pill k-acc__pill--reset">
              <Icon icon={RefreshIcon} size={11} />
              <span>
                {isZh
                  ? `重置 ${resetCredits.availableCount}`
                  : `Reset ${resetCredits.availableCount}`}
              </span>
            </span>
          )}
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
            const pct = Math.round(Math.max(0, Math.min(100, win.remainingPercent)))
            const tone = toneForRemaining(pct)
            const resetMs = win.resetsAt ?? null
            const cd = resetMs ? formatCountdown(resetMs, now) : null
            return (
              <div key={win.id} className="k-acc__win">
                <div className="k-acc__win-head">
                  <span className="k-acc__win-label">{win.label}</span>
                  <span className="k-acc__win-pct" data-tone={tone}>
                    {pct}%
                  </span>
                </div>
                <div className="k-acc__bar">
                  <div className="k-acc__bar-fill" data-tone={tone} style={{ width: `${pct}%` }} />
                </div>
                {resetMs !== null && (
                  <div className="k-acc__win-reset">
                    {cd
                      ? `${cd} (${formatMonthDayTime(resetMs)})`
                      : `${isZh ? '已重置' : 'Reset'} (${formatMonthDayTime(resetMs)})`}
                  </div>
                )}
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
          <button
            type="button"
            className={`k-acc__btn ${card.isCurrent ? '' : 'k-acc__btn--primary'}`}
            disabled={away || card.isCurrent || anySwitching}
            onClick={onSwitch}
          >
            {!card.isCurrent && <Icon icon={ArrowReloadHorizontalIcon} size={13} />}
            <span>
              {switching
                ? isZh
                  ? '切换中…'
                  : 'Switching…'
                : card.isCurrent
                  ? isZh
                    ? '当前账号'
                    : 'Active'
                  : isZh
                    ? '切号'
                    : 'Switch'}
            </span>
          </button>
        </div>
      </div>
    </article>
  )
}
