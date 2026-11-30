export type QuosparrProviderId = 'codex' | 'gemini' | 'grok' | 'claude' | (string & {})

export type QuosparrAvailability = 'available' | 'notLoggedIn' | 'cliUnavailable' | 'unavailable'

export interface QuosparrQuotaWindow {
  title: string
  windowMinutes?: number
  source: 'standard' | 'modelSpecific'
  usedPercent: number
  remainingPercent: number
  resetsAt?: string
  valueText?: string
}

export interface QuosparrDailyTokens {
  date: string
  tokens: number
}

export interface QuosparrResetCredits {
  availableCount: number
  expiringCount: number
}

export interface QuosparrProvider {
  provider: QuosparrProviderId
  availability: QuosparrAvailability
  plan?: string
  updatedAt?: string
  quota: QuosparrQuotaWindow[]
  balanceUSD?: number | string | null
  balanceText?: string | null
  apiEquivalentCostUSD?: number | string | null
  apiEquivalentCostPartial?: boolean
  tokenSource?: string
  dailyTokens: QuosparrDailyTokens[]
  resetCredits?: QuosparrResetCredits | null
}

export interface QuosparrResetToday {
  state: string
  fetchedAt?: string
  lastSuccessfulCheckAt?: string
  timeline?: { effectiveAt: string; state: string; reason: string }[]
}

export interface QuosparrSnapshot {
  generatedAt: string
  schemaVersion: number
  providers: QuosparrProvider[]
  resetToday?: QuosparrResetToday | null
}

export interface QuosparrCostTotals {
  totalTokens: number
  uncachedInputTokens: number
  cachedInputTokens: number
  outputTokens: number
  turns: number
  threads: number
}

export interface QuosparrCostRow {
  name?: string
  date?: string
  totals: QuosparrCostTotals
  estimatedUSD?: number | string | null
  unpricedTokens?: number
}

export interface QuosparrCostReport {
  source?: string
  confidence?: string
  window?: { start: string; duration: number }
  estimatedUSD?: number | string | null
  unpricedTokens?: number
  totals: QuosparrCostTotals
  dailyRows: QuosparrCostRow[]
  modelRows: QuosparrCostRow[]
  clientRows: QuosparrCostRow[]
  calculatedAt?: string
}

export interface QuosparrReadParams {
  refresh?: boolean
  provider?: 'codex' | 'gemini' | 'grok' | 'claude'
}

export interface QuosparrReadResult {
  snapshot: QuosparrSnapshot | null
  cost: QuosparrCostReport | null
  stale: boolean
  canRefreshApp: boolean
  refreshed: boolean
  readAt: number
}
