export const COCKPIT_PLATFORMS = ['codex', 'antigravity', 'claude', 'grok'] as const

export type CockpitPlatform = (typeof COCKPIT_PLATFORMS)[number]

export function isCockpitAccountId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value === value.trim() &&
    value !== '.' &&
    value !== '..' &&
    !/[/\\:\p{Cc}]/u.test(value)
  )
}

export interface CockpitQuotaWindow {
  id: string
  label: string
  remainingPercent: number
  resetsAt?: number | null
}

export interface CockpitResetCredits {
  availableCount: number
  nextExpiresAt?: number | null
  items?: CockpitResetCreditItem[]
  detailsState?: 'read' | 'unavailable'
}

export interface CockpitResetCreditItem {
  id: string
  expiresAt: number | null
}

export interface CockpitAccountCard {
  id: string
  platform: CockpitPlatform
  source?: 'cockpit' | 'quosparr'
  switchable?: boolean
  email: string
  name?: string | null
  userId?: string | null
  authLabel?: string | null
  plan?: string | null
  isCurrent: boolean
  tags: string[]
  speedMode?: string | null
  proxyEnabled?: boolean
  subscriptionActiveUntil?: string | null
  lastSwitchedAt?: number | null
  quotaUpdatedAt?: number | null
  windows: CockpitQuotaWindow[]
  resetCredits?: CockpitResetCredits | null
  extraNote?: string | null
}

export interface CockpitAccountsReadParams {
  platform?: CockpitPlatform
  refresh?: boolean
  accountId?: string
}

export interface CockpitAccountsSnapshot {
  available: boolean
  automationConnected: boolean
  platforms: CockpitPlatform[]
  accounts: CockpitAccountCard[]
  readAt: number
  refreshed: boolean
  warnings: string[]
}

export interface CockpitAccountSwitchParams {
  platform: CockpitPlatform
  accountId: string
}

export interface CockpitAccountSwitchResult {
  ok: boolean
  platform: CockpitPlatform
  accountId: string
  effect?: string
  warnings: string[]
  snapshot: CockpitAccountsSnapshot
}

export type CockpitResetSpendCode = 'reset' | 'nothing_to_reset' | 'no_credit' | 'already_redeemed'

export interface CockpitResetCreditRedeemParams {
  platform: 'codex'
  accountId: string
  creditId: string
  requestId: string
}

export interface CockpitResetCreditRedeemResult {
  ok: boolean
  code?: CockpitResetSpendCode
  platform: 'codex'
  accountId: string
  creditId: string
  warnings: string[]
  snapshot: CockpitAccountsSnapshot
}
