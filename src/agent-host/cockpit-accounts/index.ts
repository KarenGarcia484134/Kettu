import { createDecipheriv, randomUUID } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parse as parseToml } from '@decimalturn/toml-patch'
import {
  COCKPIT_PLATFORMS,
  isCockpitAccountId,
  type CockpitAccountCard,
  type CockpitAccountSwitchParams,
  type CockpitAccountSwitchResult,
  type CockpitAccountsAnalytics,
  type CockpitAccountsAnalyticsParams,
  type CockpitAccountsReadParams,
  type CockpitAccountsSnapshot,
  type CockpitPlatform,
  type CockpitQuotaWindow,
  type CockpitResetCreditItem,
  type CockpitResetCreditRedeemParams,
  type CockpitResetCreditRedeemResult,
  type CockpitResetSpendCode,
} from '@shared/cockpit-accounts'
import { createExec, type Exec } from '../git/exec'
import type { Fetch } from '../proxy-fetch'
import { emptyCockpitAnalytics, type AccountQuotaLedger } from './ledger'

const ACCOUNT_FOLDERS = {
  codex: 'codex_accounts',
  antigravity: 'accounts',
  claude: 'claude_accounts',
  grok: 'grok_accounts',
}
const AUTOMATION_PLATFORMS = {
  codex: 'codex',
  antigravity: 'antigravity',
  claude: 'claude_manager',
  grok: 'grok',
} as const
const AUTOMATION_MS = 20_000
const AUTOMATION_DISABLED =
  'Cockpit Tools WebSocket service is disabled (enable ws_enabled in Cockpit Tools settings)'
const REFRESH_MS = 45_000
const CURRENT_ACCOUNT_MS = 1_500
const CREDIT_CACHE_MS = 6 * 60 * 60_000
const CREDIT_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits'
const CODEX_KEYRING = Symbol('codex keyring')
const REDEEMED_STATUSES = new Set(['redeemed', 'used', 'consumed', 'expired'])
const SPEND_CODES: readonly CockpitResetSpendCode[] = [
  'reset',
  'nothing_to_reset',
  'no_credit',
  'already_redeemed',
]
const SWITCH_EFFECTS = new Set([
  'client_credentials_applied',
  'credentials_applied',
  'client_restarted',
  'account_profile_prepared',
])
const CODEX_AUTH_PROVIDERS = new Map([
  ['google', 'Google'],
  ['apple', 'Apple'],
  ['microsoft', 'Microsoft'],
  ['github', 'GitHub'],
  ['password', 'Password'],
])

type Fields = Record<string, unknown>
type AutomationPlatform = (typeof AUTOMATION_PLATFORMS)[CockpitPlatform]
type AutomationCommand =
  | { operation: 'platforms' }
  | { operation: 'quota'; platform: AutomationPlatform; accountId: string; refresh: true }
  | { operation: 'switch'; platform: AutomationPlatform; accountId: string }
type AutomationReply = { status: 'ok'; data?: unknown } | { status: 'error'; code?: string }
interface AutomationServer {
  port: number
  authToken: string
}

interface CockpitAccountsOptions {
  homeDir?: string
  fetchFn?: Fetch
  automationSender?: (
    server: AutomationServer,
    command: AutomationCommand,
    timeoutMs?: number,
  ) => Promise<AutomationReply>
  cliSwitchRunner?: Exec
  ledger?: AccountQuotaLedger
  log?: (level: 'warn', message: string) => void
}

interface LocalAccount {
  card: CockpitAccountCard
  creditAccessToken?: string
  chatgptAccountId?: string
  usesEgressProxy?: boolean
}

interface LocalSnapshot {
  available: boolean
  cockpitDir: string
  platforms: CockpitPlatform[]
  readPlatforms: CockpitPlatform[]
  accounts: LocalAccount[]
  observedAt: number
}

interface CreditDetails {
  nextExpiresAt?: number
  items?: CockpitResetCreditItem[]
  detailsState: 'read' | 'unavailable'
}

const record = (value: unknown): Fields | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Fields)
    : undefined
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const string = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined
const number = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

function jwtClaims(token: unknown): Fields | undefined {
  const payload = string(token)?.split('.')[1]
  if (!payload) return undefined
  try {
    return record(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')))
  } catch {
    return undefined
  }
}

export function toMs(value: unknown): number | undefined {
  if (typeof value === 'string') {
    if (!value.trim()) return undefined
    const numeric = Number(value)
    if (!Number.isFinite(numeric)) return number(Date.parse(value))
    value = numeric
  }
  const time = number(value)
  if (time === undefined) return undefined
  return number(new Date(Math.abs(time) < 100_000_000_000 ? time * 1000 : time).getTime())
}

function isoDate(value: unknown): string | undefined {
  const time = toMs(value)
  return time === undefined ? undefined : new Date(time).toISOString()
}

function creditDetails(rows: unknown[], now: number): CreditDetails {
  const items: CockpitResetCreditItem[] = []
  let nextExpiresAt: number | undefined
  for (const value of rows) {
    const credit = record(value)
    if (
      !credit ||
      [credit.status, credit.raw_status].some((status) =>
        REDEEMED_STATUSES.has(string(status)?.toLowerCase() ?? ''),
      )
    ) {
      continue
    }
    const expiry = toMs(credit.expires_at ?? credit.expiresAt)
    if (expiry !== undefined && expiry <= now) continue
    if (expiry !== undefined && (nextExpiresAt === undefined || expiry < nextExpiresAt)) {
      nextExpiresAt = expiry
    }
    const id = string(credit.credit_id ?? credit.id)
    if (id) items.push({ id, expiresAt: expiry ?? null })
  }
  items.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))
  return { nextExpiresAt, items, detailsState: 'read' }
}

function creditHeaders(accessToken: string, accountId?: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    originator: 'Codex Desktop',
    'User-Agent': 'Codex Desktop/1.0',
    ...(accountId ? { 'ChatGPT-Account-Id': accountId } : {}),
  }
}

function windowOf(
  id: string,
  label: string,
  percent: unknown,
  reset?: unknown,
): CockpitQuotaWindow[] {
  const remaining = number(percent)
  return remaining === undefined
    ? []
    : [
        {
          id,
          label,
          remainingPercent: Math.max(0, Math.min(100, remaining)),
          resetsAt: toMs(reset),
        },
      ]
}

function remaining(used: unknown): number | undefined {
  const percent = number(used)
  return percent === undefined ? undefined : 100 - percent
}

function percentUsed(used: unknown, limit: unknown): number | undefined {
  const count = number(used)
  const total = number(limit)
  return count === undefined || total === undefined || total <= 0
    ? undefined
    : (count / total) * 100
}

function antigravityWindows(quota: Fields): CockpitQuotaWindow[] {
  const groups = list(quota.quota_summary_groups)
  if (groups.length > 0) {
    return groups.flatMap((value) => {
      const group = record(value)
      const groupId = string(group?.id)
      if (!groupId) return []
      return list(group?.windows).flatMap((value) => {
        const win = record(value)
        const id = string(win?.id)
        if (!id) return []
        return windowOf(
          `${groupId}:${id}`,
          `${string(group?.name) || groupId} · ${string(win?.period) || id}`,
          win?.percentage,
          win?.reset_time,
        )
      })
    })
  }
  return list(quota.models).flatMap((value) => {
    const model = record(value)
    const id = string(model?.name)
    return id
      ? windowOf(id, string(model?.display_name) || id, model?.percentage, model?.reset_time)
      : []
  })
}

function claudeWindows(quota: Fields): CockpitQuotaWindow[] {
  const labels = {
    five_hour: '5h',
    seven_day: 'Weekly',
    seven_day_sonnet: 'Sonnet 7d',
    extra_usage: 'Extra',
  }
  return Object.entries(labels).flatMap(([id, label]) => {
    const win = record(quota[id])
    const used =
      quota[`${id}_percentage`] ?? win?.utilization ?? win?.used_percent ?? win?.percentage
    return windowOf(
      id,
      label,
      number(win?.remaining_percentage ?? win?.remaining_percent) ?? remaining(used),
      quota[`${id}_reset_time`] ?? win?.reset_time ?? win?.resets_at ?? win?.reset_at,
    )
  })
}

export function accountCard(
  platform: CockpitPlatform,
  id: string,
  account: Fields,
  isCurrent: boolean,
  now: number,
): CockpitAccountCard {
  const quota = record(account.quota) ?? {}
  const card: CockpitAccountCard = {
    id,
    platform,
    source: 'cockpit',
    switchable: true,
    email: string(account.email) ?? '',
    name: string(account.name),
    plan: string(account.plan_type),
    isCurrent,
    tags: list(account.tags).filter((tag): tag is string => typeof tag === 'string'),
    lastSwitchedAt: toMs(account.last_switched_at ?? account.last_used),
    quotaUpdatedAt: toMs(account.usage_updated_at),
    windows: [],
  }
  switch (platform) {
    case 'codex': {
      card.name = string(account.account_name)
      card.userId = string(account.user_id)
      const provider = string(jwtClaims(record(account.tokens)?.id_token)?.auth_provider)
      card.authLabel =
        provider && /^[a-z][a-z0-9_-]{0,31}$/i.test(provider)
          ? (CODEX_AUTH_PROVIDERS.get(provider.toLowerCase()) ?? provider)
          : string(account.auth_mode)
      card.speedMode = string(account.app_speed)
      card.proxyEnabled = account.egress_proxy_disabled === false
      card.subscriptionActiveUntil = string(account.subscription_active_until)
      if (quota.hourly_window_present !== false) {
        card.windows.push(...windowOf('5h', '5h', quota.hourly_percentage, quota.hourly_reset_time))
      }
      if (quota.weekly_window_present !== false) {
        card.windows.push(
          ...windowOf('weekly', 'Weekly', quota.weekly_percentage, quota.weekly_reset_time),
        )
      }
      const rawCredits = record(record(quota.raw_data)?.rate_limit_reset_credits)
      const details = Array.isArray(quota.reset_credits)
        ? creditDetails(quota.reset_credits, now)
        : undefined
      const availableCount =
        number(quota.reset_credits_available ?? rawCredits?.available_count) ??
        details?.items?.length
      if (availableCount !== undefined) {
        const localExpiry = toMs(quota.reset_credits_next_expires_at)
        card.resetCredits = {
          availableCount,
          nextExpiresAt:
            availableCount > 0
              ? (details?.nextExpiresAt ??
                (localExpiry !== undefined && localExpiry > now ? localExpiry : undefined))
              : undefined,
          ...(details?.items?.length || (details && availableCount === 0)
            ? { items: details.items, detailsState: details.detailsState }
            : {}),
        }
      }
      return card
    }
    case 'antigravity':
      card.plan = string(quota.subscription_tier)
      card.quotaUpdatedAt = toMs(account.usage_updated_at ?? quota.last_updated)
      card.windows = antigravityWindows(quota)
      if (account.disabled === true) card.extraNote = 'Account disabled'
      else if (quota.is_forbidden === true) card.extraNote = 'Quota access forbidden'
      return card
    case 'claude': {
      card.name = string(account.organization_name ?? account.name)
      card.quotaUpdatedAt = toMs(account.usage_updated_at ?? account.profile_updated_at)
      const until = account.subscription_active_until ?? account.expires_at
      card.subscriptionActiveUntil = string(until) ?? isoDate(until)
      card.windows = claudeWindows(quota)
      return card
    }
    case 'grok':
      card.name =
        [string(account.first_name), string(account.last_name)].filter(Boolean).join(' ') ||
        card.name
      card.plan = string(account.plan_type ?? quota.subscriptionTier)
      card.subscriptionActiveUntil =
        string(account.expires_at_raw) ?? isoDate(account.expires_at_raw ?? account.expires_at)
      card.windows = [
        ...windowOf(
          'weekly',
          'Weekly',
          remaining(quota.weeklyLimitPercent ?? percentUsed(quota.weeklyUsed, quota.weeklyTotal)),
          quota.periodEnd,
        ),
        ...windowOf(
          'frequent',
          'Frequent',
          remaining(percentUsed(quota.frequentUsage, quota.frequentLimit)),
        ),
        ...windowOf(
          'occasional',
          'Occasional',
          remaining(percentUsed(quota.occasionalUsage, quota.occasionalLimit)),
        ),
        ...windowOf(
          'on-demand',
          'On-demand',
          remaining(percentUsed(quota.onDemandUsed, quota.onDemandCap)),
        ),
      ]
      return card
  }
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

// Null means the file is absent. Undefined means its contents could not be read.
async function readJson(file: string): Promise<Fields | null | undefined> {
  try {
    return record(JSON.parse(await readFile(file, 'utf8')))
  } catch (error) {
    return isMissing(error) ? null : undefined
  }
}

async function readQuosparrGrok(homeDir: string): Promise<LocalAccount[] | null | undefined> {
  const directory = path.join(homeDir, '.quosparr')
  const index = await readJson(path.join(directory, 'accounts', 'grok-index.json'))
  if (!index) return index
  if (index.version !== 1 || !Array.isArray(index.accounts)) return undefined
  const accounts = index.accounts
  const widget =
    accounts.length === 1 ? await readJson(path.join(directory, 'widget-snapshot.json')) : undefined
  const grok = list(widget?.providers)
    .map(record)
    .find((provider) => provider?.provider === 'grok')
  const widgetUpdatedAt = toMs(grok?.updatedAt)
  const widgetWindows = list(grok?.quota).flatMap((value) => {
    const quota = record(value)
    const title = string(quota?.title)
    if (!title) return []
    let id = title.toLowerCase()
    if (quota?.source === 'standard') {
      if (quota.windowMinutes === 10_080 || /weekly|周度|7d/i.test(title)) id = 'weekly'
      else if (quota.windowMinutes === 300 || /5h|5小时/i.test(title)) id = '5h'
    }
    return windowOf(id, title, quota?.remainingPercent, quota?.resetsAt)
  })
  return accounts.flatMap((value) => {
    const account = record(value)
    if (!account || !isCockpitAccountId(account.id)) return []
    const isCurrent = account.id === index.currentAccountID
    const identity = record(account.identity)
    const quota = record(account.cachedQuota)
    const period = record(quota?.period)
    const resetsAt = period?.resetsAt
    const kind = period?.kind
    let includedId = 'included'
    if (kind === 'weekly') includedId = 'weekly'
    else if (kind === '5h' || kind === 'five_hour') includedId = '5h'
    const cachedUpdatedAt = toMs(quota?.updatedAt) ?? toMs(account.lastQuotaAt)
    const useWidget =
      isCurrent &&
      widgetWindows.length > 0 &&
      widgetUpdatedAt !== undefined &&
      widgetUpdatedAt >= (cachedUpdatedAt ?? -Infinity)
    const availableCount = number(record(quota?.resetCredits)?.availableCount)
    return [
      {
        card: {
          id: account.id,
          platform: 'grok',
          source: 'quosparr',
          switchable: false,
          isCurrent,
          email: string(identity?.email) ?? '',
          userId: string(identity?.userID) ?? string(identity?.principalID),
          plan: string(quota?.plan),
          tags: [],
          lastSwitchedAt: toMs(account.lastUsedAt),
          quotaUpdatedAt: useWidget ? widgetUpdatedAt : cachedUpdatedAt,
          windows: useWidget
            ? widgetWindows
            : [
                ...windowOf(
                  includedId,
                  'Included',
                  remaining(quota?.includedUsagePercent),
                  resetsAt,
                ),
                ...list(quota?.productUsage).flatMap((value) => {
                  const usage = record(value)
                  const product = string(usage?.product)
                  return product
                    ? windowOf(
                        product.toLowerCase(),
                        product,
                        remaining(usage?.usagePercent),
                        resetsAt,
                      )
                    : []
                }),
              ],
          ...(availableCount !== undefined &&
            availableCount > 0 && { resetCredits: { availableCount } }),
        },
      },
    ]
  })
}

function decryptAccount(value: Fields, key: Buffer | undefined): Fields | undefined {
  if (value.algorithm === undefined) return value
  const { nonce, ciphertext } = value
  if (
    value.algorithm !== 'AES-256-GCM' ||
    key?.length !== 32 ||
    typeof nonce !== 'string' ||
    typeof ciphertext !== 'string'
  )
    return undefined
  try {
    const iv = Buffer.from(nonce, 'base64')
    const encrypted = Buffer.from(ciphertext, 'base64')
    if (iv.length !== 12 || encrypted.length < 16) return undefined
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(encrypted.subarray(-16))
    const plain = Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()])
    return record(JSON.parse(plain.toString('utf8')))
  } catch {
    return undefined
  }
}

class UnconfirmedAutomation extends Error {}

function requestCockpit(
  port: number,
  request: { type: string; payload: Fields },
  responseType: string,
  requestIdKey: 'requestId' | 'request_id',
  timeoutMs: number,
): Promise<Fields> {
  return new Promise((resolve, reject) => {
    // eslint-disable-next-line kettu/one-way-out -- connects only to local 127.0.0.1 Cockpit Tools IPC
    const socket = new globalThis.WebSocket(`ws://127.0.0.1:${port}`)
    let sent = false
    const close = (): void => {
      clearTimeout(timer)
      socket.removeEventListener('open', open)
      socket.removeEventListener('message', message)
      socket.removeEventListener('error', fail)
      socket.removeEventListener('close', fail)
      socket.close()
    }
    const fail = (): void => {
      close()
      reject(
        sent
          ? new UnconfirmedAutomation('Cockpit Tools did not confirm the automation request')
          : new Error('Cockpit Tools automation is unavailable'),
      )
    }
    const open = (): void => {
      socket.send(JSON.stringify(request))
      sent = true
    }
    const message = (event: MessageEvent): void => {
      if (typeof event.data !== 'string') return
      let reply: Fields | undefined
      try {
        reply = record(JSON.parse(event.data))
      } catch {
        return
      }
      const payload = record(reply?.payload)
      if (!payload || payload[requestIdKey] !== request.payload[requestIdKey]) return
      if (reply?.type === 'response.error') {
        fail()
        return
      }
      if (reply?.type !== responseType) return
      close()
      resolve(payload)
    }
    const timer = setTimeout(fail, timeoutMs)
    socket.addEventListener('open', open)
    socket.addEventListener('message', message)
    socket.addEventListener('error', fail)
    socket.addEventListener('close', fail)
  })
}

async function sendAutomation(
  { port, authToken }: AutomationServer,
  command: AutomationCommand,
  timeoutMs = AUTOMATION_MS,
): Promise<AutomationReply> {
  const payload = await requestCockpit(
    port,
    {
      type: 'request.automation',
      payload: { version: 1, requestId: randomUUID(), authToken, command },
    },
    'response.automation',
    'requestId',
    timeoutMs,
  )
  if (payload.version !== 1 || (payload.status !== 'ok' && payload.status !== 'error')) {
    throw new UnconfirmedAutomation('Cockpit Tools did not confirm the automation request')
  }
  return payload.status === 'ok'
    ? { status: 'ok', data: payload.data }
    : { status: 'error', code: string(payload.code) }
}

async function getCurrentAntigravity(port: number): Promise<string | null | undefined> {
  const payload = await requestCockpit(
    port,
    { type: 'request.get_current_account', payload: { request_id: randomUUID() } },
    'response.current_account',
    'request_id',
    CURRENT_ACCOUNT_MS,
  ).catch(() => undefined)
  return payload?.account === null ? null : string(record(payload?.account)?.id)
}

function limitRequests(concurrency: number) {
  let active = 0
  const waiting: (() => void)[] = []
  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (active < concurrency) active++
    else await new Promise<void>((resolve) => waiting.push(resolve))
    try {
      return await run()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
}

type AutomationResult =
  { status: 'ok'; data?: unknown } | { status: 'unavailable' | 'unconfirmed' | 'rejected' }

async function automate(
  sender: NonNullable<CockpitAccountsOptions['automationSender']>,
  server: AutomationServer,
  command: AutomationCommand,
  timeoutMs?: number,
): Promise<AutomationResult> {
  try {
    const reply = await sender(server, command, timeoutMs)
    if (reply.status === 'ok') return reply
    return {
      status:
        reply.code === 'unauthorized' || reply.code === 'version_mismatch'
          ? 'unavailable'
          : 'rejected',
    }
  } catch (error) {
    return { status: error instanceof UnconfirmedAutomation ? 'unconfirmed' : 'unavailable' }
  }
}

export class CockpitAccounts {
  private readonly homeDir: string
  private readonly send: NonNullable<CockpitAccountsOptions['automationSender']>
  private readonly quotaRequest = limitRequests(3)
  private readonly creditRequest = limitRequests(2)
  private readonly creditCache = new Map<
    string,
    CreditDetails & { readAt: number; chatgptAccountId?: string; localCount: number }
  >()
  private readonly creditGen = new Map<string, number>()

  constructor(private readonly options: CockpitAccountsOptions = {}) {
    this.homeDir = options.homeDir ?? os.homedir()
    this.send = options.automationSender ?? sendAutomation
  }

  async read(params: CockpitAccountsReadParams): Promise<CockpitAccountsSnapshot> {
    const deadline = params.refresh ? Date.now() + REFRESH_MS : Infinity
    const creditRead = { params, deadline }
    const directory = await this.dataDirectory()
    const { port, automation: server, disabled } = await this.readServer(directory)
    const local = await this.readLocal(directory, params.platform, port)
    const warnings: string[] = []
    const refreshTargets =
      params.platform !== undefined && params.accountId !== undefined
        ? [
            {
              platform: params.platform,
              id: params.accountId,
              switchable: local.accounts.find(({ card }) => card.id === params.accountId)?.card
                .switchable,
            },
          ]
        : local.accounts.map(({ card }) => card)
    const targets = params.refresh
      ? refreshTargets.filter(({ switchable }) => switchable !== false)
      : []
    if (server && targets.length > 0) {
      const results = await Promise.all(
        targets.map(({ platform, id }) =>
          this.quotaRequest(async () => {
            const remainingMs = deadline - Date.now()
            if (remainingMs <= 0) return
            return automate(
              this.send,
              server,
              {
                operation: 'quota',
                platform: AUTOMATION_PLATFORMS[platform],
                accountId: id,
                refresh: true,
              },
              Math.min(AUTOMATION_MS, remainingMs),
            )
          }),
        ),
      )
      const connected = results.some(
        (result) => result?.status === 'ok' || result?.status === 'rejected',
      )
      const succeeded = results.filter((result) => {
        if (result?.status !== 'ok') return false
        const status = record(record(result.data)?.quota)?.status
        return status === undefined || status === 'available'
      }).length
      if (results.includes(undefined))
        this.warn(warnings, 'Cockpit Tools quota refresh reached its deadline')
      else if (succeeded < targets.length)
        this.warn(warnings, 'Cockpit Tools could not refresh all requested quotas')
      return this.snapshot(
        await this.readLocal(directory, params.platform, port),
        connected,
        warnings,
        creditRead,
        succeeded > 0,
      )
    }
    if (disabled) {
      this.warn(warnings, AUTOMATION_DISABLED)
    } else if (!server && targets.length > 0) {
      this.warn(warnings, 'Cockpit Tools automation is unavailable')
    }
    const connected =
      !!server && (await automate(this.send, server, { operation: 'platforms' })).status === 'ok'
    return this.snapshot(local, connected, warnings, creditRead)
  }

  async switch(params: CockpitAccountSwitchParams): Promise<CockpitAccountSwitchResult> {
    const { platform, accountId } = params
    const directory = await this.dataDirectory()
    const { port, automation: server, disabled } = await this.readServer(directory)
    const warnings: string[] = []
    if (platform === 'grok') {
      const local = await this.readLocal(directory, platform, port)
      if (local.accounts.some(({ card }) => card.source === 'quosparr' && card.id === accountId)) {
        this.warn(warnings, 'This Grok account is synced from Quosparr. Switch it in Quosparr.')
        const connected =
          !!server &&
          (await automate(this.send, server, { operation: 'platforms' })).status === 'ok'
        const snapshot = await this.snapshot(
          await this.readLocal(directory, undefined, port),
          connected,
          [],
        )
        return { ok: false, platform, accountId, warnings, snapshot }
      }
    }
    const outcome = server
      ? await automate(this.send, server, {
          operation: 'switch',
          platform: AUTOMATION_PLATFORMS[platform],
          accountId,
        })
      : { status: 'unavailable' as const }
    let effect: string | undefined
    let ok = outcome.status === 'ok'
    if (outcome.status === 'ok') {
      const data = record(outcome.data)
      const value = string(data?.effect)
      if (value && SWITCH_EFFECTS.has(value)) effect = value
      if (list(data?.warnings).length > 0)
        this.warn(warnings, 'Cockpit Tools reported a warning while switching')
    } else if (outcome.status === 'unavailable' && platform === 'codex') {
      ok = await this.switchWithCli(accountId)
      if (!ok) {
        if (disabled) this.warn(warnings, AUTOMATION_DISABLED)
        this.warn(warnings, 'Cockpit CLI could not switch the Codex account')
      }
    } else {
      this.warn(
        warnings,
        {
          rejected: 'Cockpit Tools rejected the switch',
          unavailable: disabled ? AUTOMATION_DISABLED : 'Cockpit Tools automation is unavailable',
          unconfirmed: 'Cockpit Tools did not confirm the switch',
        }[outcome.status],
      )
    }
    if (ok) {
      try {
        this.options.ledger?.switched(platform, accountId)
      } catch (error) {
        this.warn(warnings, `Could not record the account switch: ${(error as Error).message}`)
      }
    }
    const snapshot = await this.snapshot(
      await this.readLocal(directory, undefined, port),
      outcome.status === 'ok' || outcome.status === 'rejected',
      [],
      undefined,
      false,
      ok ? platform : undefined,
    )
    return { ok, platform, accountId, effect, warnings, snapshot }
  }

  async refreshLedger(): Promise<void> {
    if (!this.options.ledger) return
    const directory = await this.dataDirectory()
    const { port } = await this.readServer(directory)
    const local = await this.readLocal(directory, undefined, port)
    this.options.ledger.observe(
      local.accounts.map(({ card }) => card),
      local.readPlatforms,
      local.observedAt,
      Date.now(),
      undefined,
      local.cockpitDir,
    )
  }

  analytics(params: CockpitAccountsAnalyticsParams): CockpitAccountsAnalytics {
    return this.options.ledger?.analytics(params) ?? emptyCockpitAnalytics(params)
  }

  async redeemResetCredit(
    params: CockpitResetCreditRedeemParams,
  ): Promise<CockpitResetCreditRedeemResult> {
    const { platform, accountId, creditId, requestId } = params
    const directory = await this.dataDirectory()
    const { port, automation: server } = await this.readServer(directory)
    const local = await this.readLocal(directory, platform)
    const account = local.accounts.find(({ card }) => card.id === accountId)
    const warnings: string[] = []
    let code: CockpitResetSpendCode | undefined
    let refreshCredits = false
    if (!account) {
      this.warn(warnings, 'The Codex account could not be found in Cockpit Tools')
    } else if (account.usesEgressProxy) {
      this.warn(
        warnings,
        'Redeem this reset credit in Cockpit Tools to use the account’s custom egress proxy',
      )
    } else if (!account.creditAccessToken) {
      this.warn(
        warnings,
        'The Codex account has no saved access token. Sign in again in Cockpit Tools.',
      )
    } else if (!this.options.fetchFn) {
      this.warn(warnings, 'Network fetch is unavailable for Codex reset credit redemption')
    } else {
      refreshCredits = true
      try {
        const response = await this.options.fetchFn(`${CREDIT_URL}/consume`, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(AUTOMATION_MS),
          headers: {
            ...creditHeaders(account.creditAccessToken, account.chatgptAccountId),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ credit_id: creditId, redeem_request_id: requestId }),
        })
        if (response.status === 401) {
          refreshCredits = false
          this.warn(warnings, 'The Codex sign-in expired. Sign in again in Cockpit Tools.')
        } else {
          const reply = record(await response.json())
          code = SPEND_CODES.find(
            (value) => value === reply?.code && (value !== 'reset' || response.ok),
          )
        }
      } catch {
        // A fresh credit list can show whether an unconfirmed request was applied.
      }
      if (!code && refreshCredits)
        this.warn(warnings, 'Could not confirm Codex reset credit redemption')
    }
    this.creditCache.delete(accountId)
    this.creditGen.set(accountId, (this.creditGen.get(accountId) ?? 0) + 1)

    const ok = code === 'reset'
    const automation =
      server &&
      (ok
        ? await this.quotaRequest(() =>
            automate(this.send, server, {
              operation: 'quota',
              platform,
              accountId,
              refresh: true,
            }),
          )
        : await automate(this.send, server, { operation: 'platforms' }))
    const connected = automation?.status === 'ok' || automation?.status === 'rejected'
    const snapshot = await this.snapshot(
      await this.readLocal(directory, undefined, port),
      connected,
      [],
      refreshCredits
        ? { params: { platform, accountId, refresh: true }, deadline: Date.now() + REFRESH_MS }
        : undefined,
      ok && automation?.status === 'ok',
    )
    return { ok, ...(code && { code }), platform, accountId, creditId, warnings, snapshot }
  }

  private async dataDirectory(): Promise<string> {
    const configured = process.env.COCKPIT_TOOLS_DATA_DIR?.trim()
    if (configured) return configured
    const preferred = path.join(this.homeDir, '.cockpit_tools')
    const available = await stat(preferred).then(
      (entry) => entry.isDirectory(),
      (error: unknown) => !isMissing(error),
    )
    return available ? preferred : path.join(this.homeDir, '.antigravity_cockpit')
  }

  private async readLocal(
    directory: string,
    platform?: CockpitPlatform,
    port?: number,
  ): Promise<LocalSnapshot> {
    const local = await this.readCockpitLocal(directory, platform, port)
    if (local.available && platform !== undefined && platform !== 'grok') return local
    const synced = await readQuosparrGrok(this.homeDir)
    if (synced && (platform === undefined || platform === 'grok')) {
      const grok = local.accounts.filter(({ card }) => card.platform === 'grok')
      local.accounts.push(
        ...synced.filter(
          ({ card }) =>
            !grok.some(
              ({ card: cockpit }) =>
                cockpit.id.toLowerCase() === card.id.toLowerCase() ||
                (card.email !== '' && cockpit.email.toLowerCase() === card.email.toLowerCase()),
            ),
        ),
      )
    }
    if (synced === undefined) local.readPlatforms = local.readPlatforms.filter((id) => id !== 'grok')
    return { ...local, available: local.available || !!synced?.length }
  }

  private async readCockpitLocal(
    directory: string,
    platform?: CockpitPlatform,
    port?: number,
  ): Promise<LocalSnapshot> {
    const observedAt = Date.now()
    const platforms = platform ? [platform] : [...COCKPIT_PLATFORMS]
    const available = await stat(directory).then(
      (entry) => entry.isDirectory(),
      (error: unknown) => (isMissing(error) ? null : false),
    )
    if (!available) {
      return {
        available: false,
        cockpitDir: directory,
        platforms,
        readPlatforms: available === null ? platforms : [],
        accounts: [],
        observedAt,
      }
    }
    const [key, providers] = await Promise.all([
      readFile(path.join(directory, 'secure-account-storage.key'), 'utf8').then(
        (value) => Buffer.from(value.trim(), 'base64'),
        () => undefined,
      ),
      readJson(path.join(directory, 'provider_current_accounts.json')),
    ])
    const current = record(providers?.current_accounts)
    const now = Date.now()
    const accountsByPlatform = await Promise.all(
      platforms.map(async (platform) => {
        const folder = path.join(directory, ACCOUNT_FOLDERS[platform])
        const [entries, index] = await Promise.all([
          readdir(folder, { withFileTypes: true }).catch((error: unknown) =>
            isMissing(error) ? [] : undefined,
          ),
          readJson(`${folder}.json`),
        ])
        const summaries = new Map(
          list(index?.accounts).flatMap((value) => {
            const summary = record(value)
            return summary && isCockpitAccountId(summary.id) ? [[summary.id, summary]] : []
          }),
        )
        let listed = entries !== undefined
        const results = await Promise.all(
          (entries ?? []).map(async (entry) => {
            if (!entry.isFile() || !entry.name.endsWith('.json')) return null
            const id = entry.name.slice(0, -5)
            if (!isCockpitAccountId(id)) return null
            if (platform === 'codex') {
              const tombstone = await readJson(
                path.join(directory, 'codex_account_tombstones', `${id}.json`),
              )
              if (tombstone?.deleted === true) return null
              if (tombstone === undefined) listed = false
            }
            return this.readAccount(folder, id, summaries.get(id), key, platform, now)
          }),
        )
        const accounts = results.filter((account) => account != null)
        listed = listed && !results.includes(undefined)
        if (accounts.length === 0) return { accounts, read: listed }

        let currentId = string(index?.current_account_id)
        let currentRead = index !== undefined
        switch (platform) {
          case 'codex': {
            const authId = await this.readCurrentCodex(accounts)
            if (authId !== CODEX_KEYRING) {
              currentRead = authId !== undefined
              if (authId !== undefined) currentId = authId ?? undefined
            }
            break
          }
          case 'antigravity': {
            const wsId = port === undefined ? undefined : await getCurrentAntigravity(port)
            if (wsId !== undefined) {
              currentId = wsId ?? undefined
              currentRead = true
            } else if (!accounts.some(({ card }) => card.id === currentId)) {
              const account = await readJson(path.join(directory, 'current_account.json'))
              currentRead = currentRead && account !== undefined
              const email = string(account?.email)
              if (email) currentId = accounts.find(({ card }) => card.email === email)?.card.id
            }
            break
          }
          case 'claude':
            currentId = string(current?.claude ?? current?.claude_code_account) ?? currentId
            currentRead = currentRead && providers !== undefined
            break
          case 'grok':
            currentId = string(current?.grok) ?? currentId
            currentRead = currentRead && providers !== undefined
            break
        }
        for (const { card } of accounts) card.isCurrent = card.id === currentId
        accounts.sort(
          ({ card: a }, { card: b }) =>
            Number(b.isCurrent) - Number(a.isCurrent) ||
            (b.lastSwitchedAt ?? 0) - (a.lastSwitchedAt ?? 0) ||
            a.email.localeCompare(b.email),
        )
        return { accounts, read: listed && currentRead }
      }),
    )
    return {
      available,
      cockpitDir: directory,
      platforms,
      readPlatforms: platforms.filter((_, i) => accountsByPlatform[i]!.read),
      accounts: accountsByPlatform.flatMap(({ accounts }) => accounts),
      observedAt,
    }
  }

  private async readCurrentCodex(
    accounts: LocalAccount[],
  ): Promise<string | null | undefined | typeof CODEX_KEYRING> {
    const codexHome = process.env.CODEX_HOME
    const directory = codexHome?.trim() ? codexHome : path.join(this.homeDir, '.codex')
    const config = await readFile(path.join(directory, 'config.toml'), 'utf8')
      .then((text) => record(parseToml(text)))
      .catch(() => undefined)
    if (config?.cli_auth_credentials_store === 'keyring') return CODEX_KEYRING
    const auth = await readJson(path.join(directory, 'auth.json'))
    if (!auth) return auth
    const tokens = record(auth.tokens)
    const claims = jwtClaims(tokens?.id_token)
    const accountIds = [
      string(tokens?.account_id),
      string(claims?.chatgpt_account_id),
      string(record(claims?.['https://api.openai.com/auth'])?.chatgpt_account_id),
    ]
    for (const id of accountIds) {
      if (!id) continue
      const match = accounts.find(({ chatgptAccountId }) => chatgptAccountId === id)
      if (match) return match.card.id
    }
    const email = string(claims?.email)
    return (email && accounts.find(({ card }) => card.email === email)?.card.id) || null
  }

  private async readAccount(
    folder: string,
    id: string,
    summary: Fields | undefined,
    key: Buffer | undefined,
    platform: CockpitPlatform,
    now: number,
  ): Promise<LocalAccount | null | undefined> {
    const value = await readJson(path.join(folder, `${id}.json`))
    if (!value) return value
    const detail = decryptAccount(value, key)
    if (!detail) {
      this.options.log?.('warn', 'Could not decrypt a Cockpit Tools account')
      if (!summary) return undefined
    }
    const account = { ...summary, ...detail }
    const card = accountCard(platform, id, account, false, now)
    if (platform !== 'codex') return { card }
    const usesEgressProxy =
      account.egress_proxy_disabled !== true && !!string(account.egress_proxy_url)?.trim()
    const tokens = record(detail?.tokens)
    return {
      card,
      usesEgressProxy,
      creditAccessToken: usesEgressProxy ? undefined : string(tokens?.access_token)?.trim(),
      chatgptAccountId: string(detail?.account_id ?? tokens?.account_id),
    }
  }

  private async readServer(
    directory: string,
  ): Promise<{ port?: number; automation?: AutomationServer; disabled?: boolean }> {
    const config = await readJson(path.join(directory, 'server.json'))
    if (config === null) {
      const settings = await readJson(path.join(directory, 'config.json'))
      return { disabled: settings?.ws_enabled === false }
    }
    const pid = number(config?.pid)
    if (pid !== undefined && Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') return {}
      }
    }
    const port = number(config?.ws_port)
    const authToken = string(config?.auth_token)
    if (port !== undefined && Number.isInteger(port) && port > 0 && port <= 65_535) {
      return {
        port,
        automation:
          config?.automation_version === 1 && authToken?.trim() ? { port, authToken } : undefined,
      }
    }
    return {}
  }

  private async snapshot(
    local: LocalSnapshot,
    automationConnected: boolean,
    warnings: string[],
    creditRead?: { params: CockpitAccountsReadParams; deadline: number },
    refreshed = false,
    switchedPlatform?: CockpitPlatform,
  ): Promise<CockpitAccountsSnapshot> {
    const accounts = local.accounts.map(({ card }) => card)
    try {
      this.options.ledger?.observe(
        accounts,
        local.readPlatforms,
        local.observedAt,
        Date.now(),
        switchedPlatform,
        local.cockpitDir,
      )
    } catch (error) {
      this.warn(warnings, `Could not update the account usage ledger: ${(error as Error).message}`)
    }
    const { params, deadline } = creditRead ?? {}
    const credits = await Promise.all(
      local.accounts.map((account) => {
        const { card } = account
        if (
          params?.refresh === true &&
          params.platform !== undefined &&
          params.accountId !== undefined
        ) {
          const isTarget = card.platform === params.platform && card.id === params.accountId
          return this.readCredits(account, isTarget, isTarget ? deadline : undefined)
        }
        const force =
          params?.refresh === true &&
          (card.resetCredits?.availableCount ?? 0) > 0 &&
          card.resetCredits?.detailsState !== 'read'
        return this.readCredits(account, force, deadline)
      }),
    )
    if (credits.includes('skipped'))
      this.warn(warnings, 'Codex reset credit refresh reached its deadline')
    if (credits.includes('failed')) this.warn(warnings, 'Could not read Codex reset credit details')
    return {
      available: local.available,
      automationConnected,
      platforms: local.platforms,
      accounts,
      readAt: Date.now(),
      refreshed: refreshed || credits.includes('refreshed'),
      warnings,
    }
  }

  private async readCredits(
    { card, creditAccessToken, chatgptAccountId }: LocalAccount,
    force: boolean,
    deadline?: number,
  ): Promise<'refreshed' | 'failed' | 'skipped' | undefined> {
    if (card.platform !== 'codex') return
    const credits = card.resetCredits
    if (!force && credits?.detailsState === 'read') return
    const localCount = credits?.availableCount ?? 0
    if (!creditAccessToken) {
      if (credits && credits.availableCount > 0) credits.detailsState ??= 'unavailable'
      return
    }

    const applyDetails = (details: CreditDetails): void => {
      if (details.items) {
        const { nextExpiresAt, items, detailsState } = details
        card.resetCredits = { availableCount: items.length, nextExpiresAt, items, detailsState }
      } else if (credits) {
        credits.items = undefined
        credits.detailsState = 'unavailable'
      }
    }

    const applyCached = (): boolean => {
      const cached = this.creditCache.get(card.id)
      const now = Date.now()
      if (
        !force &&
        cached &&
        now - cached.readAt < CREDIT_CACHE_MS &&
        cached.chatgptAccountId === chatgptAccountId &&
        cached.localCount === localCount &&
        (cached.nextExpiresAt === undefined || cached.nextExpiresAt > now)
      ) {
        applyDetails(cached)
        return true
      }
      return false
    }
    if (applyCached()) return
    if (deadline === undefined || (!force && localCount <= 0)) {
      if (credits && credits.availableCount > 0) credits.detailsState ??= 'unavailable'
      return
    }
    return this.creditRequest(async () => {
      if (applyCached()) return
      const remainingMs = deadline - Date.now()
      let details: CreditDetails = { detailsState: 'unavailable' }
      if (remainingMs <= 0) {
        applyDetails(details)
        return 'skipped'
      }
      const readAt = Date.now()
      const gen = this.creditGen.get(card.id) ?? 0
      const fetchFn = this.options.fetchFn
      if (fetchFn) {
        try {
          const response = await fetchFn(CREDIT_URL, {
            method: 'GET',
            redirect: 'error',
            signal: AbortSignal.timeout(Math.min(AUTOMATION_MS, remainingMs)),
            headers: creditHeaders(creditAccessToken, chatgptAccountId),
          })
          const result = response.ok ? record(await response.json()) : undefined
          const rows = result?.credits ?? record(result?.data)?.credits
          if (Array.isArray(rows)) details = creditDetails(rows, Date.now())
        } catch {
          // Keep the quota count when individual credit details cannot be read.
        }
      }
      const latest = this.creditCache.get(card.id)
      if ((this.creditGen.get(card.id) ?? 0) !== gen) {
        if (latest && latest.chatgptAccountId === chatgptAccountId) applyDetails(latest)
        return
      }
      if (details.detailsState === 'read' && (!latest || latest.readAt <= readAt)) {
        this.creditCache.set(card.id, { readAt, chatgptAccountId, localCount, ...details })
      }
      applyDetails(details)
      return details.detailsState === 'unavailable' ? 'failed' : force ? 'refreshed' : undefined
    })
  }

  private async switchWithCli(accountId: string): Promise<boolean> {
    if (accountId.startsWith('-')) return false
    const run = this.options.cliSwitchRunner ?? createExec(() => process.env).exec
    const args = ['switch', 'codex', accountId, '--json']
    const options = { timeoutMs: AUTOMATION_MS }
    try {
      const local = await run(
        path.join(this.homeDir, '.local', 'bin', 'cockpit-cli'),
        args,
        options,
      )
      const result = local.failure === 'not-found' ? await run('cockpit-cli', args, options) : local
      return result.code === 0
    } catch {
      return false
    }
  }

  private warn(warnings: string[], message: string): void {
    warnings.push(message)
    this.options.log?.('warn', message)
  }
}
