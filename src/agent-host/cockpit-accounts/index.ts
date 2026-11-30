import { createDecipheriv, randomUUID } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  COCKPIT_PLATFORMS,
  isCockpitAccountId,
  type CockpitAccountCard,
  type CockpitAccountSwitchParams,
  type CockpitAccountSwitchResult,
  type CockpitAccountsReadParams,
  type CockpitAccountsSnapshot,
  type CockpitPlatform,
  type CockpitQuotaWindow,
} from '@shared/cockpit-accounts'
import { createExec, type Exec } from '../git/exec'
import type { Fetch } from '../proxy-fetch'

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
const REFRESH_MS = 45_000
const CURRENT_ACCOUNT_MS = 1_500
const CREDIT_CACHE_MS = 6 * 60 * 60_000
const CREDIT_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits'
const REDEEMED_STATUSES = new Set(['redeemed', 'used', 'consumed', 'expired'])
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
  log?: (level: 'warn', message: string) => void
}

interface LocalAccount {
  card: CockpitAccountCard
  creditAccessToken?: string
  chatgptAccountId?: string
}

interface LocalSnapshot {
  available: boolean
  platforms: CockpitPlatform[]
  accounts: LocalAccount[]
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

export function nextCreditExpiry(credits: unknown, now: number): number | undefined {
  let next: number | undefined
  for (const value of list(credits)) {
    const credit = record(value)
    if (
      !credit ||
      [credit.status, credit.raw_status].some((status) =>
        REDEEMED_STATUSES.has(string(status)?.toLowerCase() ?? ''),
      )
    ) {
      continue
    }
    const expiry = toMs(credit.expires_at)
    if (expiry !== undefined && expiry > now && (next === undefined || expiry < next)) next = expiry
  }
  return next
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
      const availableCount = number(quota.reset_credits_available ?? rawCredits?.available_count)
      if (availableCount !== undefined) {
        const localExpiry = toMs(quota.reset_credits_next_expires_at)
        const expiry = nextCreditExpiry(quota.reset_credits, now)
        card.resetCredits = {
          availableCount,
          nextExpiresAt:
            availableCount > 0
              ? (expiry ??
                (localExpiry !== undefined && localExpiry > now ? localExpiry : undefined))
              : undefined,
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

async function readJson(file: string): Promise<Fields | undefined> {
  try {
    return record(JSON.parse(await readFile(file, 'utf8')))
  } catch {
    return undefined
  }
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
  private readonly creditCache = new Map<string, { readAt: number; expiry?: number }>()

  constructor(private readonly options: CockpitAccountsOptions = {}) {
    this.homeDir = options.homeDir ?? os.homedir()
    this.send = options.automationSender ?? sendAutomation
  }

  async read(params: CockpitAccountsReadParams): Promise<CockpitAccountsSnapshot> {
    const deadline = params.refresh ? Date.now() + REFRESH_MS : Infinity
    const creditRead = { params, deadline }
    const directory = await this.dataDirectory()
    const { port, automation: server } = await this.readServer(directory)
    const local = await this.readLocal(directory, params.platform, port)
    const warnings: string[] = []
    const targets = params.refresh
      ? params.platform !== undefined && params.accountId !== undefined
        ? [{ platform: params.platform, id: params.accountId }]
        : local.accounts.map(({ card }) => card)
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
    if (!server && targets.length > 0) {
      this.warn(warnings, 'Cockpit Tools automation is unavailable')
    }
    const connected =
      !!server && (await automate(this.send, server, { operation: 'platforms' })).status === 'ok'
    return this.snapshot(local, connected, warnings, creditRead)
  }

  async switch(params: CockpitAccountSwitchParams): Promise<CockpitAccountSwitchResult> {
    const { platform, accountId } = params
    const directory = await this.dataDirectory()
    const { port, automation: server } = await this.readServer(directory)
    const outcome = server
      ? await automate(this.send, server, {
          operation: 'switch',
          platform: AUTOMATION_PLATFORMS[platform],
          accountId,
        })
      : { status: 'unavailable' as const }
    const warnings: string[] = []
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
      if (!ok) this.warn(warnings, 'Cockpit CLI could not switch the Codex account')
    } else {
      this.warn(
        warnings,
        {
          rejected: 'Cockpit Tools rejected the switch',
          unavailable: 'Cockpit Tools automation is unavailable',
          unconfirmed: 'Cockpit Tools did not confirm the switch',
        }[outcome.status],
      )
    }
    const snapshot = await this.snapshot(
      await this.readLocal(directory, undefined, port),
      outcome.status === 'ok' || outcome.status === 'rejected',
      [],
    )
    return { ok, platform, accountId, effect, warnings, snapshot }
  }

  private async dataDirectory(): Promise<string> {
    const preferred = path.join(this.homeDir, '.cockpit_tools')
    const available = await stat(preferred).then(
      (entry) => entry.isDirectory(),
      () => false,
    )
    return available ? preferred : path.join(this.homeDir, '.antigravity_cockpit')
  }

  private async readLocal(
    directory: string,
    platform?: CockpitPlatform,
    port?: number,
  ): Promise<LocalSnapshot> {
    const platforms = platform ? [platform] : [...COCKPIT_PLATFORMS]
    const available = await stat(directory).then(
      (entry) => entry.isDirectory(),
      () => false,
    )
    if (!available) return { available, platforms, accounts: [] }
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
          readdir(folder, { withFileTypes: true }).catch(() => []),
          readJson(`${folder}.json`),
        ])
        const summaries = new Map(
          list(index?.accounts).flatMap((value) => {
            const summary = record(value)
            return summary && isCockpitAccountId(summary.id) ? [[summary.id, summary]] : []
          }),
        )
        const accounts = (
          await Promise.all(
            entries.map(async (entry) => {
              if (!entry.isFile() || !entry.name.endsWith('.json')) return
              const id = entry.name.slice(0, -5)
              if (!isCockpitAccountId(id)) return
              if (platform === 'codex') {
                const tombstone = await readJson(
                  path.join(directory, 'codex_account_tombstones', `${id}.json`),
                )
                if (tombstone?.deleted === true) return
              }
              return this.readAccount(folder, id, summaries.get(id), key, platform, now)
            }),
          )
        ).filter((account) => account !== undefined)
        if (accounts.length === 0) return accounts

        let currentId = string(index?.current_account_id)
        switch (platform) {
          case 'codex':
            currentId = (await this.readCurrentCodex(accounts)) ?? currentId
            break
          case 'antigravity': {
            const wsId = port === undefined ? undefined : await getCurrentAntigravity(port)
            if (wsId !== undefined) currentId = wsId ?? undefined
            else if (!accounts.some(({ card }) => card.id === currentId)) {
              const account = await readJson(path.join(directory, 'current_account.json'))
              const email = string(account?.email)
              if (email) currentId = accounts.find(({ card }) => card.email === email)?.card.id
            }
            break
          }
          case 'claude':
            currentId = string(current?.claude ?? current?.claude_code_account) ?? currentId
            break
          case 'grok':
            currentId = string(current?.grok) ?? currentId
            break
        }
        for (const { card } of accounts) card.isCurrent = card.id === currentId
        accounts.sort(
          ({ card: a }, { card: b }) =>
            Number(b.isCurrent) - Number(a.isCurrent) ||
            (b.lastSwitchedAt ?? 0) - (a.lastSwitchedAt ?? 0) ||
            a.email.localeCompare(b.email),
        )
        return accounts
      }),
    )
    return {
      available,
      platforms,
      accounts: accountsByPlatform.flat(),
    }
  }

  private async readCurrentCodex(accounts: LocalAccount[]): Promise<string | undefined> {
    const auth = await readJson(path.join(this.homeDir, '.codex', 'auth.json'))
    const tokens = record(auth?.tokens)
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
    return email ? accounts.find(({ card }) => card.email === email)?.card.id : undefined
  }

  private async readAccount(
    folder: string,
    id: string,
    summary: Fields | undefined,
    key: Buffer | undefined,
    platform: CockpitPlatform,
    now: number,
  ): Promise<LocalAccount | undefined> {
    const value = await readJson(path.join(folder, `${id}.json`))
    if (!value) return undefined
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
    return {
      card,
      creditAccessToken: usesEgressProxy ? undefined : string(record(detail?.tokens)?.access_token),
      chatgptAccountId: string(detail?.account_id),
    }
  }

  private async readServer(
    directory: string,
  ): Promise<{ port?: number; automation?: AutomationServer }> {
    const config = await readJson(path.join(directory, 'server.json'))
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
  ): Promise<CockpitAccountsSnapshot> {
    const params = creditRead?.params
    const credits = await Promise.all(
      local.accounts.map((account) => {
        const force =
          params?.refresh === true &&
          (params.platform === undefined ||
            params.accountId === undefined ||
            account.card.id === params.accountId)
        return this.readCredits(account, force, creditRead?.deadline)
      }),
    )
    if (credits.includes('skipped'))
      this.warn(warnings, 'Codex reset credit refresh reached its deadline')
    if (credits.includes('failed')) this.warn(warnings, 'Could not read Codex reset credit expiry')
    return {
      available: local.available,
      automationConnected,
      platforms: local.platforms,
      accounts: local.accounts.map(({ card }) => card),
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
    const credits = card.resetCredits
    if (!credits || credits.availableCount <= 0 || credits.nextExpiresAt !== undefined) return

    const applyCached = (): boolean => {
      const cached = this.creditCache.get(card.id)
      const now = Date.now()
      if (
        !force &&
        cached &&
        now - cached.readAt < CREDIT_CACHE_MS &&
        (cached.expiry === undefined || cached.expiry > now)
      ) {
        credits.nextExpiresAt = cached.expiry
        return true
      }
      return false
    }
    if (deadline === undefined || !creditAccessToken) {
      applyCached()
      return
    }
    return this.creditRequest(async () => {
      if (applyCached()) return
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) return 'skipped'
      try {
        const response = await (this.options.fetchFn ?? globalThis.fetch)(CREDIT_URL, {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(Math.min(AUTOMATION_MS, remainingMs)),
          headers: {
            Authorization: `Bearer ${creditAccessToken}`,
            originator: 'Codex Desktop',
            'User-Agent': 'Codex Desktop/1.0',
            ...(chatgptAccountId ? { 'ChatGPT-Account-Id': chatgptAccountId } : {}),
          },
        })
        if (!response.ok) return 'failed'
        const result = record(await response.json())
        const rows = result?.credits ?? record(result?.data)?.credits
        if (!Array.isArray(rows)) return 'failed'
        const readAt = Date.now()
        const expiry = nextCreditExpiry(rows, readAt)
        this.creditCache.set(card.id, { readAt, expiry })
        credits.nextExpiresAt = expiry
        return force ? 'refreshed' : undefined
      } catch {
        return 'failed'
      }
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
