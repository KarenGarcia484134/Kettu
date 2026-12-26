import { createCipheriv, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { COCKPIT_PLATFORMS } from '@shared/cockpit-accounts'
import type { Exec } from '../git/exec'
import { UsageDb } from '../usage/db'
import { CockpitAccounts } from './index'
import { AccountQuotaLedger } from './ledger'

const NOW = Date.parse('2026-11-30T12:00:00Z')
const HOUR = 60 * 60_000
const SECRETS = {
  access_token: 'local-access-secret',
  refresh_token: 'local-refresh-secret',
  id_token: 'local-id-secret',
  auth_token: 'local-ws-secret',
}

let homeDir: string
let directory: string
let key: Buffer

beforeEach(async () => {
  vi.setSystemTime(NOW)
  vi.stubEnv('CODEX_HOME', undefined)
  vi.stubEnv('COCKPIT_TOOLS_DATA_DIR', undefined)
  homeDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-cockpit-'))
  directory = path.join(homeDir, '.antigravity_cockpit')
  key = randomBytes(32)
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await rm(homeDir, { recursive: true, force: true })
})

async function save(file: string, data: unknown): Promise<void> {
  const target = path.join(directory, file)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, JSON.stringify(data))
}

async function saveCodexAuth(tokens: object): Promise<void> {
  const codexDir = path.join(homeDir, '.codex')
  await mkdir(codexDir, { recursive: true })
  await writeFile(path.join(codexDir, 'auth.json'), JSON.stringify({ tokens }))
}

async function saveEncrypted(file: string, data: unknown): Promise<string> {
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, 'secure-account-storage.key'), `${key.toString('base64')}\n`)
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(data)),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString('base64')
  await save(file, {
    version: 1,
    algorithm: 'AES-256-GCM',
    nonce: nonce.toString('base64'),
    ciphertext,
  })
  return ciphertext
}

function expectPrivate(value: unknown, ...ciphertexts: string[]): void {
  const json = JSON.stringify(value)
  for (const secret of [...Object.keys(SECRETS), ...Object.values(SECRETS), ...ciphertexts]) {
    expect(json).not.toContain(secret)
  }
}

function idToken(claims: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`
}

it('reports a missing Cockpit Tools directory as unavailable', async () => {
  const cockpit = new CockpitAccounts({ homeDir })
  expect(await cockpit.read({})).toEqual({
    available: false,
    automationConnected: false,
    platforms: COCKPIT_PLATFORMS,
    accounts: [],
    readAt: NOW,
    refreshed: false,
    warnings: [],
  })
})

it('explains a disabled WebSocket service and still lets Codex switch via the CLI', async () => {
  const settings = { ws_enabled: false }
  await save('config.json', settings)
  const automationSender = vi.fn().mockResolvedValue({ status: 'ok' })
  const cliSwitchRunner = vi.fn<Exec>().mockResolvedValue({
    code: 0,
    failure: null,
    message: '',
    stdout: '',
    stderr: '',
  })
  const cockpit = new CockpitAccounts({ homeDir, automationSender, cliSwitchRunner })
  const warning =
    'Cockpit Tools WebSocket service is disabled (enable ws_enabled in Cockpit Tools settings)'

  expect(await cockpit.read({})).toMatchObject({
    automationConnected: false,
    warnings: [warning],
  })
  expect(await cockpit.switch({ platform: 'claude', accountId: 'a' })).toMatchObject({
    ok: false,
    warnings: [warning],
  })
  expect(await cockpit.switch({ platform: 'codex', accountId: 'a' })).toMatchObject({
    ok: true,
    warnings: [],
  })
  expect(automationSender).not.toHaveBeenCalled()
  expect(cliSwitchRunner).toHaveBeenCalledOnce()
  expect(await readFile(path.join(directory, 'config.json'), 'utf8')).toBe(JSON.stringify(settings))
})

it('uses the Quosparr Grok widget for one account and per-account quotas for multiple accounts', async () => {
  const quosparr = path.join(homeDir, '.quosparr')
  const resetsAt = NOW + HOUR
  const cachedQuota = {
    plan: 'SuperGrok',
    updatedAt: NOW - HOUR,
    includedUsagePercent: 30,
    period: { resetsAt },
    productUsage: [{ product: 'Build', usagePercent: 5 }],
    resetCredits: { availableCount: 2 },
  }
  const synced = {
    id: 'synced',
    identity: { email: 'synced@example.com', userID: 'grok-user', ...SECRETS },
    lastUsedAt: NOW - 2 * HOUR,
    lastQuotaAt: NOW - HOUR,
    cachedQuota,
  }
  const accountsDir = path.join(quosparr, 'accounts')
  const indexPath = path.join(accountsDir, 'grok-index.json')
  const index = { version: 1, currentAccountID: synced.id }
  await mkdir(accountsDir, { recursive: true })
  await writeFile(indexPath, JSON.stringify({ ...index, accounts: [synced] }))
  const widgetPath = path.join(quosparr, 'widget-snapshot.json')
  const widgetGrok = {
    provider: 'grok',
    updatedAt: new Date(NOW).toISOString(),
    quota: [
      { title: '周度包含额度', source: 'standard', remainingPercent: 50, resetsAt, ...SECRETS },
      { title: 'Included', source: 'standard', windowMinutes: 300, remainingPercent: 75, resetsAt },
      { title: 'Grok Build', source: 'modelSpecific', windowMinutes: 10_080, remainingPercent: 90 },
    ],
  }
  await writeFile(widgetPath, JSON.stringify({ providers: [widgetGrok] }))

  const usage = UsageDb.open(path.join(homeDir, 'usage.db'), vi.fn())
  const ledger = new AccountQuotaLedger(homeDir)
  const automationSender = vi.fn().mockResolvedValue({ status: 'ok' })
  let syncedOnly
  try {
    usage.write([
      {
        key: 'grok-usage',
        agentId: 'grok',
        source: 'log',
        sessionId: null,
        project: null,
        model: 'grok-4',
        at: NOW - HOUR,
        input: 1_000_000,
        output: 0,
        reasoning: null,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite1h: 0,
        turn: 0,
        cost: 4,
      },
    ])
    syncedOnly = await new CockpitAccounts({ homeDir, automationSender, ledger }).read({
      platform: 'grok',
    })
  } finally {
    ledger.close()
    usage.close()
  }
  expect(syncedOnly.available).toBe(true)
  expect(syncedOnly.accounts[0]).toMatchObject({
    id: 'synced',
    source: 'quosparr',
    switchable: false,
    isCurrent: true,
    email: 'synced@example.com',
    userId: 'grok-user',
    plan: 'SuperGrok',
    lastSwitchedAt: NOW - 2 * HOUR,
    quotaUpdatedAt: NOW,
    windows: [
      {
        id: 'weekly',
        label: '周度包含额度',
        remainingPercent: 50,
        resetsAt,
        cost: { actualUsd: 4, estimatedCapUsd: 8, windowMinutes: 10_080 },
      },
      { id: '5h', label: 'Included', cost: { actualUsd: 4, estimatedCapUsd: 16 } },
      { id: 'grok build', label: 'Grok Build' },
    ],
    resetCredits: { availableCount: 2 },
  })
  expect(syncedOnly.accounts[0]?.windows[2]?.cost).toBeUndefined()
  const cachedWindows = [
    { label: 'Included', remainingPercent: 70, resetsAt },
    { label: 'Build', remainingPercent: 95, resetsAt },
  ]
  const service = new CockpitAccounts({ homeDir, automationSender })
  await writeFile(
    widgetPath,
    JSON.stringify({ providers: [{ ...widgetGrok, updatedAt: NOW - 2 * HOUR }] }),
  )
  expect((await service.read({ platform: 'grok' })).accounts[0]).toMatchObject({
    quotaUpdatedAt: NOW - HOUR,
    windows: cachedWindows,
  })
  await writeFile(widgetPath, JSON.stringify({ providers: [widgetGrok] }))
  await writeFile(
    indexPath,
    JSON.stringify({
      ...index,
      accounts: [
        synced,
        {
          ...synced,
          id: 'older',
          identity: { email: 'older@example.com' },
          lastUsedAt: NOW - 3 * HOUR,
          cachedQuota: {
            ...cachedQuota,
            includedUsagePercent: 80,
            period: { resetsAt: resetsAt + HOUR },
          },
        },
        { id: 'DUPLICATE-ID' },
        { id: 'duplicate-email', identity: { email: 'DUPLICATE@example.com' } },
      ],
    }),
  )

  directory = path.join(homeDir, '.cockpit_tools')
  await save('grok_accounts/duplicate-id.json', { email: 'cockpit@example.com' })
  await save('grok_accounts/cockpit-email.json', { email: 'duplicate@example.com' })
  await save('server.json', {
    ws_port: 45123,
    auth_token: SECRETS.auth_token,
    automation_version: 1,
  })
  const merged = await service.read({ platform: 'grok' })
  expect(merged.accounts.map(({ id }) => id).sort()).toEqual([
    'cockpit-email',
    'duplicate-id',
    'older',
    'synced',
  ])
  expect(merged.accounts.find(({ id }) => id === 'synced')).toMatchObject({
    quotaUpdatedAt: NOW - HOUR,
    windows: cachedWindows,
  })
  expect(merged.accounts.find(({ id }) => id === 'older')).toMatchObject({
    isCurrent: false,
    windows: [
      { label: 'Included', remainingPercent: 20, resetsAt: resetsAt + HOUR },
      { label: 'Build', remainingPercent: 95, resetsAt: resetsAt + HOUR },
    ],
  })
  const result = await service.switch({ platform: 'grok', accountId: 'synced' })
  expect(result).toMatchObject({
    ok: false,
    warnings: [expect.stringMatching(/switch it in Quosparr/i)],
  })
  expect(automationSender.mock.calls.map(([, command]) => command.operation)).toEqual([
    'platforms',
    'platforms',
  ])
  expectPrivate([syncedOnly, merged, result])
})

it('classifies cached Grok quota when the widget timestamp is truncated to seconds', async () => {
  directory = path.join(homeDir, '.quosparr')
  const widgetUpdatedAt = NOW - HOUR
  const updatedAt = widgetUpdatedAt + 123
  const resetsAt = NOW + HOUR
  await save('widget-snapshot.json', {
    providers: [
      {
        provider: 'grok',
        updatedAt: new Date(widgetUpdatedAt).toISOString().replace('.000Z', 'Z'),
        quota: [{ title: 'Weekly', source: 'standard', remainingPercent: 50, resetsAt }],
      },
    ],
  })

  const ledger = new AccountQuotaLedger(homeDir)
  const service = new CockpitAccounts({ homeDir, ledger })
  try {
    const periods = [
      ['weekly', 'weekly', 10_080],
      ['5h', '5h', 300],
      ['five_hour', '5h', 300],
      ['unknown', 'included', undefined],
    ] as const
    for (const [kind, id, windowMinutes] of periods) {
      await save('accounts/grok-index.json', {
        version: 1,
        currentAccountID: 'synced',
        accounts: [
          {
            id: 'synced',
            cachedQuota: { updatedAt, includedUsagePercent: 30, period: { kind, resetsAt } },
          },
        ],
      })

      const { accounts } = await service.read({ platform: 'grok' })
      expect(accounts[0]).toMatchObject({
        quotaUpdatedAt: updatedAt,
        windows: [{ id, label: 'Included', remainingPercent: 70, resetsAt }],
      })
      expect(accounts[0]?.windows[0]?.cost?.windowMinutes).toBe(windowMinutes)
    }
  } finally {
    ledger.close()
  }
})

it.each(['directory', 'symlink'])('prefers the new Cockpit data path as a %s', async (kind) => {
  await save('codex_accounts/legacy.json', {})
  const preferred = path.join(homeDir, '.cockpit_tools')
  directory = kind === 'directory' ? preferred : path.join(homeDir, 'linked-cockpit')
  await save('codex_accounts/preferred.json', {})
  await save('server.json', {
    ws_port: 45123,
    auth_token: SECRETS.auth_token,
    automation_version: 1,
  })
  if (kind === 'symlink') await symlink(directory, preferred, 'junction')

  const sockets = simulateAutomation(async () => ({ status: 'ok' }))
  const ledger = new AccountQuotaLedger(homeDir)
  const observe = vi.spyOn(ledger, 'observe').mockImplementation(() => {})
  const service = new CockpitAccounts({ homeDir, ledger })
  const snapshot = await service.read({})
  expect(snapshot).toMatchObject({ available: true, automationConnected: true })
  expect(snapshot.accounts.map(({ id }) => id)).toEqual(['preferred'])
  expect(sockets.requests).toHaveLength(1)
  await service.refreshLedger()
  expect(observe.mock.calls.map((call) => call[5])).toEqual([preferred, preferred])
})

it('uses the configured Cockpit data directory for snapshots and ledger refreshes', async () => {
  await save('codex_accounts/legacy.json', {})
  const preferred = path.join(homeDir, '.cockpit_tools')
  directory = preferred
  await save('codex_accounts/preferred.json', {})
  directory = path.join(homeDir, 'configured-cockpit')
  await save('codex_accounts/configured.json', {})
  vi.stubEnv('COCKPIT_TOOLS_DATA_DIR', `  ${directory}  `)

  const ledger = new AccountQuotaLedger(homeDir)
  const observe = vi.spyOn(ledger, 'observe').mockImplementation(() => {})
  const service = new CockpitAccounts({ homeDir, ledger })
  expect((await service.read({})).accounts.map(({ id }) => id)).toEqual(['configured'])
  await service.refreshLedger()
  expect(observe.mock.calls.map((call) => call[5])).toEqual([directory, directory])

  vi.stubEnv('COCKPIT_TOOLS_DATA_DIR', '  ')
  expect((await service.read({})).accounts.map(({ id }) => id)).toEqual(['preferred'])
  expect(observe.mock.lastCall?.[5]).toBe(preferred)
})

it('reads all four platforms, orders their accounts, and returns only display data', async () => {
  const next = NOW + HOUR
  const nextIso = new Date(next).toISOString()
  const c1 = { id: 'codex-current', email: 'current@example.com' }
  const c2 = { id: 'codex-newer', email: 'newer@example.com' }
  const c3 = { id: 'codex-z', email: 'z@example.com', last_used: 10 }
  const c4 = { id: 'codex-a', email: 'a@example.com', last_used: 10 }
  const token = idToken({ auth_provider: 'google' })
  await save('codex_accounts.json', { current_account_id: c1.id, accounts: [c3, c2, c4, c1] })
  await saveCodexAuth({ id_token: idToken({ email: c1.email }) })
  const ciphertext = await saveEncrypted('codex_accounts/codex-current.json', {
    email: c1.email,
    account_name: 'My Codex',
    plan_type: 'plus',
    user_id: 'user-1',
    auth_mode: 'oauth',
    app_speed: 'fast',
    egress_proxy_disabled: false,
    tags: null,
    last_switched_at: 1,
    last_used: 30,
    usage_updated_at: NOW / 1000,
    subscription_active_until: nextIso,
    tokens: { ...SECRETS, id_token: token },
    quota: {
      hourly_percentage: 70,
      hourly_reset_time: next / 1000,
      weekly_percentage: 90,
      weekly_window_present: false,
      raw_data: { rate_limit_reset_credits: { available_count: 2 } },
      reset_credits: [
        { id: 'used', raw_status: 'used', expires_at: NOW + 1000 },
        { credit_id: 'first', status: 'available', expires_at: nextIso },
        { id: 'second', expiresAt: next + HOUR },
      ],
    },
  })
  await save('codex_accounts/codex-newer.json', { last_used: 20, tags: ['team'] })
  await save('codex_accounts/codex-z.json', {})
  await save('codex_accounts/codex-a.json', {})
  const a1 = { id: 'ag-1', email: 'ag1@example.com' }
  const a2 = { id: 'ag-2', email: 'ag2@example.com' }
  await save('accounts.json', { current_account_id: a2.id, accounts: [a1, a2] })
  await saveEncrypted('accounts/ag-1.json', {
    disabled: true,
    disabled_reason: SECRETS.refresh_token,
    token: SECRETS,
    quota: {
      subscription_tier: 'PRO',
      last_updated: NOW / 1000,
      quota_summary_groups: [
        {
          id: 'gemini',
          name: 'Gemini',
          windows: [{ id: 'short', period: '5h', percentage: 55, reset_time: nextIso }],
        },
      ],
      models: [{ name: 'ignored-model', percentage: 5 }],
    },
  })
  await saveEncrypted('accounts/ag-2.json', {
    quota: {
      is_forbidden: true,
      models: [{ name: 'flash', display_name: 'Flash', percentage: 66, reset_time: next }],
    },
  })
  const claude = { id: 'claude-1', email: 'claude@example.com' }
  await save('claude_accounts.json', { current_account_id: 'old-claude', accounts: [claude] })
  await saveEncrypted('claude_accounts/claude-1.json', {
    ...SECRETS,
    organization_name: 'My Org',
    plan_type: 'team',
    tags: ['work'],
    profile_updated_at: NOW,
    expires_at: nextIso,
    quota: {
      five_hour_percentage: 25,
      five_hour_reset_time: next / 1000,
      seven_day: { utilization: 15, resets_at: nextIso },
      seven_day_sonnet: { remaining_percentage: 65, reset_time: next },
      extra_usage: { used_percent: 90 },
    },
  })
  const grok = { id: 'grok-1', email: 'grok@example.com' }
  await save('grok_accounts.json', { current_account_id: 'old-grok', accounts: [grok] })
  await saveEncrypted('grok_accounts/grok-1.json', {
    ...SECRETS,
    first_name: 'Jane',
    last_name: 'Doe',
    expires_at: next / 1000,
    quota: {
      subscriptionTier: 'super',
      weeklyLimitPercent: 25,
      periodEnd: nextIso,
      frequentUsage: 8,
      frequentLimit: 10,
      occasionalUsage: 1,
      occasionalLimit: 20,
    },
  })
  await save('provider_current_accounts.json', {
    current_accounts: { claude: claude.id, grok: grok.id },
  })

  const fetchFn = vi.fn<typeof fetch>()
  const service = new CockpitAccounts({ homeDir, fetchFn })
  const snapshot = await service.read({})
  expect(snapshot.platforms).toEqual(COCKPIT_PLATFORMS)
  expect(snapshot.accounts.map(({ id }) => id)).toEqual([
    c1.id,
    c2.id,
    c4.id,
    c3.id,
    a2.id,
    a1.id,
    claude.id,
    grok.id,
  ])
  expect(snapshot.accounts.filter(({ isCurrent }) => isCurrent).map(({ id }) => id)).toEqual([
    c1.id,
    a2.id,
    claude.id,
    grok.id,
  ])
  expect(snapshot.accounts[0]).toMatchObject({
    name: 'My Codex',
    plan: 'plus',
    userId: 'user-1',
    authLabel: 'Google',
    speedMode: 'fast',
    proxyEnabled: true,
    tags: [],
    lastSwitchedAt: 1000,
    quotaUpdatedAt: NOW,
    subscriptionActiveUntil: nextIso,
    windows: [{ id: '5h', label: '5h', remainingPercent: 70, resetsAt: next }],
    resetCredits: {
      availableCount: 2,
      nextExpiresAt: next,
      detailsState: 'read',
      items: [
        { id: 'first', expiresAt: next },
        { id: 'second', expiresAt: next + HOUR },
      ],
    },
  })
  expect(snapshot.accounts[2]).toMatchObject({ email: c4.email, lastSwitchedAt: 10_000 })
  expect(snapshot.accounts[4]).toMatchObject({
    extraNote: 'Quota access forbidden',
    windows: [{ id: 'flash', label: 'Flash', remainingPercent: 66, resetsAt: next }],
  })
  expect(snapshot.accounts[5]).toMatchObject({
    plan: 'PRO',
    quotaUpdatedAt: NOW,
    extraNote: 'Account disabled',
    windows: [{ id: 'gemini:short', label: 'Gemini · 5h', remainingPercent: 55, resetsAt: next }],
  })
  expect(snapshot.accounts[6]).toMatchObject({
    name: 'My Org',
    plan: 'team',
    tags: ['work'],
    quotaUpdatedAt: NOW,
    subscriptionActiveUntil: nextIso,
    windows: [
      { label: '5h', remainingPercent: 75, resetsAt: next },
      { label: 'Weekly', remainingPercent: 85, resetsAt: next },
      { label: 'Sonnet 7d', remainingPercent: 65, resetsAt: next },
      { label: 'Extra', remainingPercent: 10 },
    ],
  })
  expect(snapshot.accounts[7]).toMatchObject({
    name: 'Jane Doe',
    plan: 'super',
    subscriptionActiveUntil: nextIso,
    windows: [
      { label: 'Weekly', remainingPercent: 75, resetsAt: next },
      { label: 'Frequent', remainingPercent: 20 },
      { label: 'Occasional', remainingPercent: 95 },
    ],
  })
  const selected = await service.read({ platform: 'claude' })
  expect(selected.platforms).toEqual(['claude'])
  expect(selected.accounts).toEqual([snapshot.accounts[6]])
  expect(fetchFn).not.toHaveBeenCalled()
  expect(
    await readFile(path.join(directory, 'codex_accounts/codex-current.json'), 'utf8'),
  ).toContain(ciphertext)
  expectPrivate(snapshot, ciphertext, token)
})

it('lists accounts from disk, applies Codex tombstones, and supplements with legacy summaries', async () => {
  await writeFile(path.join(homeDir, '.cockpit_tools'), '')
  await save('codex_accounts.json', {
    accounts: [
      { id: 'deleted' },
      { id: 'kept', email: 'stale@example.com', tags: ['work'] },
      { id: 'summary-only' },
    ],
  })
  await save('codex_accounts/deleted.json', {})
  await save('codex_account_tombstones/deleted.json', { deleted: true })
  await save('codex_account_tombstones/kept.json', { deleted: false })
  await save('codex_accounts/kept.json', { email: 'kept@example.com' })
  await save('codex_accounts/ .json', {})
  await save('accounts/new.json', { email: 'new@example.com' })
  await save('claude_accounts.json', { accounts: [{ id: 'missing' }] })
  await save('grok_accounts.json', { accounts: [{ id: 'deleted' }] })
  await mkdir(path.join(directory, 'grok_accounts'))

  const ledger = new AccountQuotaLedger(homeDir)
  const observe = vi.spyOn(ledger, 'observe').mockImplementation(() => {})
  const service = new CockpitAccounts({ homeDir, ledger })
  await service.refreshLedger()
  expect(observe.mock.lastCall?.[5]).toBe(directory)
  const snapshot = await service.read({})
  expect(snapshot.platforms).toEqual(COCKPIT_PLATFORMS)
  expect(snapshot.accounts).toMatchObject([
    { id: 'kept', email: 'kept@example.com', tags: ['work'] },
    { id: 'new', email: 'new@example.com' },
  ])
  expect(await service.read({ platform: 'claude' })).toMatchObject({
    platforms: ['claude'],
    accounts: [],
  })
})

it('uses CODEX_HOME and falls back to the legacy Codex ID only for unreadable auth or keyring', async () => {
  await save('codex_accounts.json', { current_account_id: 'old' })
  await save('codex_accounts/old.json', { email: 'old@example.com', auth_mode: 'oauth' })
  await saveEncrypted('codex_accounts/live.json', {
    account_id: 'live-account',
    email: 'live@example.com',
    tokens: { id_token: idToken({ auth_provider: 'password' }) },
  })
  await saveCodexAuth({ id_token: idToken({ email: 'old@example.com' }) })
  const codexDir = path.join(homeDir, 'custom-codex')
  await mkdir(codexDir)
  vi.stubEnv('CODEX_HOME', codexDir)
  const authFile = path.join(codexDir, 'auth.json')
  const service = new CockpitAccounts({ homeDir })
  const read = () => service.read({ platform: 'codex' })
  const current = async () => (await read()).accounts.find(({ isCurrent }) => isCurrent)?.id
  for (const [tokens, expected] of [
    [{ account_id: 'live-account', id_token: idToken({ email: 'old@example.com' }) }, 'live'],
    [
      {
        id_token: idToken({
          'https://api.openai.com/auth': { chatgpt_account_id: 'live-account' },
        }),
      },
      'live',
    ],
    [{ id_token: idToken({ email: 'live@example.com' }) }, 'live'],
    [{ account_id: 'unknown' }, undefined],
  ] as const) {
    await writeFile(authFile, JSON.stringify({ tokens }))
    const snapshot = await read()
    expect(snapshot.accounts.find(({ isCurrent }) => isCurrent)?.id).toBe(expected)
    expect(snapshot.accounts.find(({ id }) => id === 'old')?.authLabel).toBe('oauth')
    expect(snapshot.accounts.find(({ id }) => id === 'live')?.authLabel).toBe('Password')
    expectPrivate(snapshot)
  }
  await writeFile(authFile, '{')
  expect(await current()).toBe('old')
  await rm(authFile)
  expect(await current()).toBeUndefined()
  await writeFile(path.join(codexDir, 'config.toml'), 'cli_auth_credentials_store = "keyring"\n')
  expect(await current()).toBe('old')
})

it('fetches and caches the earliest future unused credit, with targeted forced refresh', async () => {
  await save('codex_accounts.json', { accounts: [{ id: 'a' }, { id: 'b' }] })
  for (const id of ['a', 'b']) {
    await saveEncrypted(`codex_accounts/${id}.json`, {
      account_id: `chatgpt-${id}`,
      quota: { reset_credits_available: 3 },
      tokens: SECRETS,
    })
  }
  const expiry = NOW + 24 * HOUR
  let refreshed = false
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (_, init) => {
    const account = new Headers(init?.headers).get('ChatGPT-Account-Id')
    const credits = [
      { id: 'no-expiry', expires_at: null },
      { id: 'redeemed', status: 'redeemed', expires_at: NOW + HOUR },
      { id: 'consumed', raw_status: 'CONSUMED', expires_at: NOW + 2 * HOUR },
      { id: 'expired', status: 'expired' },
      { id: 'past-expiry', expires_at: NOW - HOUR },
      { id: 'later', expiresAt: new Date(expiry + HOUR).toISOString() },
      {
        credit_id: 'soonest',
        id: 'ignored',
        status: 'available',
        expires_at: String(expiry / 1000),
      },
    ]
    return Response.json(
      account === 'chatgpt-a'
        ? { data: { credits: refreshed ? [{ id: 'new', expiresAt: expiry }] : credits } }
        : { credits },
    )
  })
  const service = new CockpitAccounts({ homeDir, fetchFn })
  const first = await service.read({})
  const expectedCredits = {
    availableCount: 3,
    nextExpiresAt: expiry,
    detailsState: 'read',
    items: [
      { id: 'soonest', expiresAt: expiry },
      { id: 'later', expiresAt: expiry + HOUR },
      { id: 'no-expiry', expiresAt: null },
    ],
  }
  expect(first.accounts.map(({ resetCredits }) => resetCredits)).toEqual([
    expectedCredits,
    expectedCredits,
  ])
  expect(fetchFn).toHaveBeenCalledTimes(2)
  expect(fetchFn).toHaveBeenCalledWith(
    'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits',
    expect.objectContaining({
      method: 'GET',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${SECRETS.access_token}`,
        originator: 'Codex Desktop',
        'User-Agent': 'Codex Desktop/1.0',
        'ChatGPT-Account-Id': 'chatgpt-a',
      },
    }),
  )
  vi.setSystemTime(NOW + 5 * HOUR)
  expect((await service.read({})).accounts).toEqual(first.accounts)
  expect(fetchFn).toHaveBeenCalledTimes(2)
  refreshed = true
  const fresh = await service.read({ platform: 'codex', accountId: 'a', refresh: true })
  expect(fresh.refreshed).toBe(true)
  expect(fresh.accounts.map(({ resetCredits }) => resetCredits)).toEqual([
    { ...expectedCredits, availableCount: 1, items: [{ id: 'new', expiresAt: expiry }] },
    expectedCredits,
  ])
  expect(fetchFn).toHaveBeenCalledTimes(3)
  vi.setSystemTime(NOW + 6 * HOUR)
  expect((await service.read({})).accounts).toEqual(fresh.accounts)
  expect(fetchFn).toHaveBeenCalledTimes(4)
  expect(new Headers(fetchFn.mock.lastCall?.[1]?.headers).get('ChatGPT-Account-Id')).toBe(
    'chatgpt-b',
  )
  expectPrivate(first)
})

it.each([
  ['workspace changes', 'chatgpt-other', 1, 2],
  ['local count changes', 'chatgpt-saved', 2, 2],
  ['local count drops to zero', 'chatgpt-saved', 0, 1],
] as const)('does not reuse cached credits when the %s', async (_, workspaceId, count, calls) => {
  const file = 'codex_accounts/saved.json'
  const saveAccount = (id: string, localCount: number) =>
    save(file, { account_id: id, tokens: SECRETS, quota: { reset_credits_available: localCount } })
  await saveAccount('chatgpt-saved', 1)
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ credits: [{ id: 'old' }] }))
    .mockResolvedValueOnce(Response.json({ credits: [{ id: 'new' }] }))
  const service = new CockpitAccounts({ homeDir, fetchFn })
  expect((await service.read({})).accounts[0]?.resetCredits?.items).toEqual([
    { id: 'old', expiresAt: null },
  ])

  await saveAccount(workspaceId, count)
  const credits = (await service.read({})).accounts[0]?.resetCredits
  if (count === 0) expect(credits).toEqual({ availableCount: 0 })
  else expect(credits?.items).toEqual([{ id: 'new', expiresAt: null }])
  expect(fetchFn).toHaveBeenCalledTimes(calls)
})

it('prefers complete local credit details over the cache unless forced', async () => {
  const file = 'codex_accounts/saved.json'
  const account = { tokens: SECRETS, quota: { reset_credits_available: 1 } }
  await save(file, account)
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ credits: [{ id: 'old' }] }))
    .mockResolvedValueOnce(Response.json({ credits: [{ id: 'forced' }] }))
  const service = new CockpitAccounts({ homeDir, fetchFn })
  await service.read({})

  await save(file, { ...account, quota: { ...account.quota, reset_credits: [{ id: 'local' }] } })
  expect((await service.read({})).accounts[0]?.resetCredits?.items).toEqual([
    { id: 'local', expiresAt: null },
  ])
  expect(fetchFn).toHaveBeenCalledTimes(1)
  const forced = await service.read({ platform: 'codex', accountId: 'saved', refresh: true })
  expect(forced.accounts[0]?.resetCredits?.items).toEqual([{ id: 'forced', expiresAt: null }])
  expect(fetchFn).toHaveBeenCalledTimes(2)
})

it('keeps credit lookups on the global network only for accounts without an enabled proxy URL', async () => {
  const proxy = { egress_proxy_url: 'http://proxy.example:8080' }
  for (const [id, settings] of Object.entries({
    default: {},
    'missing-url': { egress_proxy_disabled: false },
    'disabled-proxy': { ...proxy, egress_proxy_disabled: true },
    'enabled-proxy': { ...proxy, egress_proxy_disabled: false },
    'implicit-proxy': proxy,
  })) {
    await saveEncrypted(`codex_accounts/${id}.json`, {
      ...settings,
      account_id: id,
      quota: { reset_credits_available: 1 },
      tokens: SECRETS,
    })
  }
  const expiry = NOW + HOUR
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockImplementation(async () =>
      Response.json({ credits: [{ id: 'credit', expires_at: expiry }] }),
    )
  const service = new CockpitAccounts({ homeDir, fetchFn })
  const snapshot = await service.read({ platform: 'codex', refresh: true })
  expect(
    fetchFn.mock.calls
      .map(([, init]) => new Headers(init?.headers).get('ChatGPT-Account-Id'))
      .sort(),
  ).toEqual(['default', 'disabled-proxy', 'missing-url'])
  expect(
    snapshot.accounts
      .filter(({ resetCredits }) => resetCredits?.detailsState === 'unavailable')
      .map(({ id }) => id)
      .sort(),
  ).toEqual(['enabled-proxy', 'implicit-proxy'])
  expect(
    snapshot.accounts
      .filter(({ resetCredits }) => resetCredits?.nextExpiresAt === expiry)
      .map(({ id }) => id)
      .sort(),
  ).toEqual(['default', 'disabled-proxy', 'missing-url'])
})

it('uses cached credit expiry in the switch snapshot without fetching missing credit data', async () => {
  const expiry = NOW + HOUR
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockImplementation(async () =>
      Response.json({ credits: [{ id: 'credit', expires_at: expiry }] }),
    )
  const cliSwitchRunner = vi.fn<Exec>().mockResolvedValue({
    code: 0,
    failure: null,
    message: '',
    stdout: '',
    stderr: '',
  })
  const service = new CockpitAccounts({ homeDir, fetchFn, cliSwitchRunner })
  const account = { quota: { reset_credits_available: 1 }, tokens: SECRETS }
  await saveEncrypted('codex_accounts/cached.json', { ...account, email: 'cached@example.com' })
  await service.read({ platform: 'codex' })
  await saveEncrypted('codex_accounts/uncached.json', { ...account, email: 'uncached@example.com' })

  const switched = await service.switch({ platform: 'codex', accountId: 'uncached' })
  expect(switched.ok).toBe(true)
  expect(
    switched.snapshot.accounts.map(({ id, resetCredits }) => [id, resetCredits?.nextExpiresAt]),
  ).toEqual([
    ['cached', expiry],
    ['uncached', undefined],
  ])
  expect(fetchFn).toHaveBeenCalledTimes(1)
})

const redemption = {
  platform: 'codex',
  accountId: 'saved',
  creditId: 'credit-1',
  requestId: 'request-1',
} as const

it('redeems a saved Codex credit and refreshes quota and previously cached credit details', async () => {
  directory = path.join(homeDir, '.cockpit_tools')
  const file = 'codex_accounts/saved.json'
  const ciphertext = await saveEncrypted(file, {
    account_id: 'chatgpt-saved',
    tokens: SECRETS,
    egress_proxy_disabled: true,
    egress_proxy_url: 'https://proxy.example',
    quota: { reset_credits_available: 1 },
  })
  const original = await readFile(path.join(directory, file), 'utf8')
  await save('server.json', {
    ws_port: 45123,
    auth_token: SECRETS.auth_token,
    automation_version: 1,
  })
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ credits: [{ id: redemption.creditId }] }))
    .mockResolvedValueOnce(Response.json({ code: 'reset', ...SECRETS }))
    .mockResolvedValueOnce(Response.json({ credits: [] }))
    .mockResolvedValueOnce(Response.json({ credits: [{ id: 'other-credit' }] }))
  const automationSender = vi.fn().mockResolvedValue({ status: 'ok', data: SECRETS })
  const log = vi.fn()
  const service = new CockpitAccounts({ homeDir, fetchFn, automationSender, log })
  expect((await service.read({ platform: 'codex' })).accounts[0]?.resetCredits?.items).toEqual([
    { id: redemption.creditId, expiresAt: null },
  ])
  await save('codex_accounts/other.json', {
    account_id: 'chatgpt-other',
    email: 'other@example.com',
    tokens: SECRETS,
    quota: { reset_credits_available: 1 },
  })
  await save('accounts/ag.json', {})
  await save('claude_accounts/claude.json', {})
  await save('grok_accounts/grok.json', {})
  const sockets = simulateSocket<{ payload: { request_id: string } }>(async ({ payload }) => [
    { type: 'response.current_account', payload: { ...payload, account: { id: 'ag' } } },
  ])

  const result = await service.redeemResetCredit(redemption)
  expect(result).toMatchObject({
    ok: true,
    code: 'reset',
    platform: 'codex',
    accountId: 'saved',
    creditId: 'credit-1',
    warnings: [],
    snapshot: {
      automationConnected: true,
      refreshed: true,
      platforms: COCKPIT_PLATFORMS,
      accounts: [
        {
          id: 'saved',
          resetCredits: { availableCount: 0, items: [], detailsState: 'read' },
        },
        { id: 'other', resetCredits: { availableCount: 1 } },
        { id: 'ag', platform: 'antigravity', isCurrent: true },
        { id: 'claude', platform: 'claude' },
        { id: 'grok', platform: 'grok' },
      ],
    },
  })
  expect(sockets.urls).toEqual(['ws://127.0.0.1:45123'])
  expect(fetchFn).toHaveBeenNthCalledWith(
    2,
    'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume',
    expect.objectContaining({
      method: 'POST',
      redirect: 'error',
      headers: expect.objectContaining({
        Authorization: `Bearer ${SECRETS.access_token}`,
        'ChatGPT-Account-Id': 'chatgpt-saved',
        'Content-Type': 'application/json',
      }),
      body: JSON.stringify({
        credit_id: redemption.creditId,
        redeem_request_id: redemption.requestId,
      }),
    }),
  )
  expect(fetchFn.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST', 'GET'])
  expect(automationSender.mock.calls.map(([, command]) => command)).toEqual([
    { operation: 'platforms' },
    { operation: 'quota', platform: 'codex', accountId: 'saved', refresh: true },
  ])
  const codex = await service.read({ platform: 'codex' })
  expect(codex.accounts[0]).toEqual(result.snapshot.accounts[0])
  expect(codex.accounts[1]?.resetCredits?.items).toEqual([{ id: 'other-credit', expiresAt: null }])
  expect(fetchFn).toHaveBeenCalledTimes(4)
  expect(await readFile(path.join(directory, file), 'utf8')).toBe(original)
  expectPrivate([result, log.mock.calls], ciphertext, redemption.requestId)
})

it('discards a credit lookup that completes after redemption refreshes the cache', async () => {
  await save('codex_accounts/saved.json', {
    tokens: SECRETS,
    quota: { reset_credits_available: 1 },
  })
  const lookupStarted = Promise.withResolvers<void>()
  const oldResponse = Promise.withResolvers<Response>()
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockImplementationOnce(() => {
      lookupStarted.resolve()
      return oldResponse.promise
    })
    .mockResolvedValueOnce(Response.json({ code: 'reset' }))
    .mockResolvedValueOnce(Response.json({ credits: [] }))
  const service = new CockpitAccounts({ homeDir, fetchFn })
  const inFlight = service.read({ platform: 'codex' })
  await lookupStarted.promise

  const result = await service.redeemResetCredit(redemption)
  oldResponse.resolve(Response.json({ credits: [{ id: redemption.creditId }] }))
  const credits = { availableCount: 0, items: [], detailsState: 'read' }
  expect(result.ok).toBe(true)
  expect(result.snapshot.accounts[0]?.resetCredits).toMatchObject(credits)
  expect((await inFlight).accounts[0]?.resetCredits).toMatchObject(credits)
  expect((await service.read({})).accounts[0]?.resetCredits).toMatchObject(credits)
  expect(fetchFn.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST', 'GET'])
})

it.each(['nothing_to_reset', 'no_credit', 'already_redeemed'])(
  'returns %s and refreshes the list without refreshing quota',
  async (code) => {
    await save('codex_accounts/saved.json', {
      tokens: SECRETS,
      quota: {
        reset_credits_available: 1,
        reset_credits: [{ id: redemption.creditId }],
      },
    })
    await save('server.json', {
      ws_port: 45123,
      auth_token: SECRETS.auth_token,
      automation_version: 1,
    })
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ code, ...SECRETS }))
      .mockResolvedValueOnce(Response.json({ credits: [] }))
    const automationSender = vi.fn().mockResolvedValue({ status: 'ok' })
    const result = await new CockpitAccounts({
      homeDir,
      fetchFn,
      automationSender,
    }).redeemResetCredit(redemption)
    expect(result).toMatchObject({ ok: false, code, warnings: [], snapshot: { refreshed: true } })
    expect(result.snapshot.accounts[0]?.resetCredits).toMatchObject({
      availableCount: 0,
      items: [],
    })
    expect(fetchFn.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET'])
    expect(automationSender.mock.calls.map(([, command]) => command)).toEqual([
      { operation: 'platforms' },
    ])
    expectPrivate(result)
  },
)

it('reports an expired Codex sign-in without returning server errors or retrying the token', async () => {
  await save('codex_accounts/saved.json', {
    tokens: SECRETS,
    quota: { reset_credits_available: 1 },
  })
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ code: 'reset', ...SECRETS }, { status: 401 }))
  const log = vi.fn()
  const result = await new CockpitAccounts({ homeDir, fetchFn, log }).redeemResetCredit(redemption)
  expect(result).toMatchObject({ ok: false, warnings: [expect.stringMatching(/sign-in expired/i)] })
  expect(result.code).toBeUndefined()
  expect(result.snapshot.accounts[0]?.resetCredits).toMatchObject({
    availableCount: 1,
    detailsState: 'unavailable',
  })
  expect(fetchFn).toHaveBeenCalledTimes(1)
  expectPrivate([result, log.mock.calls])
})

it.each([
  ['missing account', undefined, /could not be found/i],
  [
    'missing access token',
    { tokens: { refresh_token: SECRETS.refresh_token } },
    /no saved access token/i,
  ],
  [
    'per-account proxy',
    { tokens: SECRETS, egress_proxy_url: `http://${SECRETS.access_token}@proxy.example` },
    /custom egress proxy/i,
  ],
] as const)('blocks redemption with a %s before fetching', async (_, account, warning) => {
  if (account)
    await saveEncrypted('codex_accounts/saved.json', {
      ...account,
      quota: { reset_credits_available: 1 },
    })
  const fetchFn = vi.fn<typeof fetch>()
  const log = vi.fn()
  const result = await new CockpitAccounts({ homeDir, fetchFn, log }).redeemResetCredit(redemption)
  expect(result).toMatchObject({ ok: false, warnings: [expect.stringMatching(warning)] })
  expect(result.snapshot.accounts.map(({ id }) => id)).toEqual(account ? ['saved'] : [])
  expect(fetchFn).not.toHaveBeenCalled()
  expectPrivate([result, log.mock.calls])
})

it('keeps the local credit count when a fetch fails and retries the details on the next read', async () => {
  await save('codex_accounts/saved.json', {
    tokens: SECRETS,
    quota: { reset_credits_available: 1 },
  })
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new Error(SECRETS.access_token))
    .mockResolvedValueOnce(Response.json({ credits: [{ id: 'new' }] }))
  const log = vi.fn()
  const service = new CockpitAccounts({ homeDir, fetchFn, log })
  const first = await service.read({ platform: 'codex' })
  expect(first.accounts[0]?.resetCredits).toMatchObject({
    availableCount: 1,
    detailsState: 'unavailable',
  })
  expect(fetchFn).toHaveBeenCalledTimes(1)
  const fresh = await service.read({ platform: 'codex' })
  expect(fresh.accounts[0]?.resetCredits).toMatchObject({
    detailsState: 'read',
    items: [{ id: 'new', expiresAt: null }],
  })
  expect(fetchFn).toHaveBeenCalledTimes(2)
  expectPrivate([first, fresh, log.mock.calls])
})

it('skips queued credit lookups when the refresh deadline has passed', async () => {
  for (const id of ['a', 'b', 'c']) {
    await save(`codex_accounts/${id}.json`, {
      quota: { reset_credits_available: 1 },
      tokens: SECRETS,
    })
  }
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => {
    if (fetchFn.mock.calls.length === 2) vi.setSystemTime(NOW + 45_000)
    return Response.json({ credits: [] })
  })
  const log = vi.fn()
  const snapshot = await new CockpitAccounts({ homeDir, fetchFn, log }).read({ refresh: true })
  expect(fetchFn).toHaveBeenCalledTimes(2)
  expect(snapshot.warnings).toContain('Codex reset credit refresh reached its deadline')
  expect(log).toHaveBeenCalledWith('warn', 'Codex reset credit refresh reached its deadline')
})

type SocketRequest = {
  type: string
  payload: {
    version: number
    requestId: string
    authToken: string
    command: { operation: string; platform?: string; accountId?: string; refresh?: boolean }
  }
}

function simulateSocket<Request>(answer: (request: Request) => Promise<unknown[] | undefined>) {
  const requests: Request[] = []
  const urls: string[] = []
  let openSockets = 0
  vi.stubGlobal(
    'WebSocket',
    class extends EventTarget {
      constructor(url: string) {
        super()
        urls.push(url)
        openSockets++
        queueMicrotask(() => this.dispatchEvent(new Event('open')))
      }

      send(text: string): void {
        const request = JSON.parse(text) as Request
        requests.push(request)
        void answer(request).then((replies) => {
          if (!replies) {
            this.dispatchEvent(new Event('close'))
            return
          }
          for (const reply of replies) {
            this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) }))
          }
        })
      }

      close(): void {
        openSockets--
      }
    },
  )
  return { requests, urls, openSockets: () => openSockets }
}

function simulateAutomation(answer: (request: SocketRequest) => Promise<unknown>) {
  return simulateSocket<SocketRequest>(async (request) => {
    const reply = await answer(request)
    if (!reply) return undefined
    return ['other-request', request.payload.requestId].map((requestId) => ({
      type: 'response.automation',
      payload: {
        version: 1,
        requestId,
        ...(requestId === 'other-request' ? { status: 'error' } : reply),
      },
    }))
  })
}

it('uses the Antigravity WebSocket current account and falls back to local files', async () => {
  await save('accounts.json', { current_account_id: 'old', accounts: [{ id: 'old' }] })
  await save('accounts/old.json', { email: 'old@example.com' })
  await save('accounts/live.json', { email: 'live@example.com' })
  await save('current_account.json', { email: 'live@example.com' })
  await save('server.json', { ws_port: 45123 })

  let account: { id: string } | null | undefined = { id: 'live' }
  const sockets = simulateSocket<{ type: string; payload: { request_id: string } }>(
    async ({ payload }) =>
      account === undefined
        ? undefined
        : [
            {
              type: 'response.current_account',
              payload: { request_id: 'other-request', account: { id: 'old' } },
            },
            { type: 'response.current_account', payload: { ...payload, account } },
          ],
  )
  const service = new CockpitAccounts({ homeDir })
  const current = async () =>
    (await service.read({ platform: 'antigravity' })).accounts
      .filter(({ isCurrent }) => isCurrent)
      .map(({ id }) => id)
  expect(await current()).toEqual(['live'])
  expect(sockets.requests[0]).toEqual({
    type: 'request.get_current_account',
    payload: { request_id: expect.any(String) },
  })
  account = null
  expect(await current()).toEqual([])
  account = undefined
  expect(await current()).toEqual(['old'])
  await save('accounts.json', { current_account_id: 'deleted' })
  expect(await current()).toEqual(['live'])
  expect(sockets.openSockets()).toBe(0)
})

it.each([undefined, '1', 2])('uses the Codex CLI for automation version %s', async (version) => {
  await save('server.json', {
    ws_port: 45123,
    auth_token: SECRETS.auth_token,
    automation_version: version,
  })
  const automationSender = vi.fn().mockResolvedValue({ status: 'ok' })
  const cliSwitchRunner = vi.fn<Exec>().mockResolvedValue({
    code: 0,
    failure: null,
    message: '',
    stdout: '',
    stderr: '',
  })
  const service = new CockpitAccounts({ homeDir, automationSender, cliSwitchRunner })
  const result = await service.switch({ platform: 'codex', accountId: 'a' })
  expect(result).toMatchObject({ ok: true, snapshot: { automationConnected: false } })
  expect(automationSender).not.toHaveBeenCalled()
  expect(cliSwitchRunner).toHaveBeenCalledOnce()
})

it.each([
  { code: undefined, connected: true },
  { code: 'EPERM', connected: true },
  { code: 'ESRCH', connected: false },
])('checks the Cockpit server PID when kill returns $code', async ({ code, connected }) => {
  await save('server.json', {
    ws_port: 45123,
    auth_token: SECRETS.auth_token,
    automation_version: 1,
    pid: process.pid,
  })
  await save('accounts/a.json', {})
  const kill = vi.spyOn(process, 'kill')
  if (code) {
    kill.mockImplementation(() => {
      throw Object.assign(new Error(code), { code })
    })
  }
  const sockets = simulateSocket<{ type: string }>(async () => undefined)
  const automationSender = vi.fn().mockResolvedValue({ status: 'ok' })
  const snapshot = await new CockpitAccounts({ homeDir, automationSender }).read({})
  expect(kill).toHaveBeenCalledWith(process.pid, 0)
  expect(snapshot.automationConnected).toBe(connected)
  expect(automationSender).toHaveBeenCalledTimes(Number(connected))
  expect(sockets.requests.map(({ type }) => type)).toEqual(
    connected ? ['request.get_current_account'] : [],
  )
})

it('uses authenticated loopback automation, limits refresh concurrency, and rereads a switch', async () => {
  const ids = ['c1', 'c2', 'c3', 'c4', 'c5']
  for (const id of ids) await save(`claude_accounts/${id}.json`, { email: `${id}@example.com` })
  await save('provider_current_accounts.json', { current_accounts: { claude_code_account: 'c1' } })
  await save('server.json', {
    ws_port: 45123,
    auth_token: SECRETS.auth_token,
    automation_version: 1,
  })
  let active = 0
  let peak = 0
  const sockets = simulateAutomation(async ({ payload: { command } }) => {
    if (command.operation === 'quota') {
      peak = Math.max(peak, ++active)
      await save(`claude_accounts/${command.accountId}.json`, {
        email: `${command.accountId}@example.com`,
        quota: { five_hour_percentage: 30 },
      })
      active--
    }
    if (command.operation === 'switch') {
      await save('provider_current_accounts.json', {
        current_accounts: { claude_code_account: command.accountId },
      })
    }
    return { status: 'ok', data: { effect: 'client_credentials_applied', ...SECRETS } }
  })
  const service = new CockpitAccounts({ homeDir })
  expect((await service.read({})).automationConnected).toBe(true)
  expect(sockets.requests[0]).toMatchObject({
    type: 'request.automation',
    payload: { version: 1, authToken: SECRETS.auth_token, command: { operation: 'platforms' } },
  })
  const selected = await service.read({ platform: 'claude', accountId: 'c2', refresh: true })
  expect(selected).toMatchObject({ automationConnected: true, refreshed: true, warnings: [] })
  expect(selected.accounts.find(({ id }) => id === 'c2')?.windows[0]?.remainingPercent).toBe(70)
  expect(sockets.requests.slice(1).map(({ payload }) => payload.command)).toEqual([
    { operation: 'quota', platform: 'claude_manager', accountId: 'c2', refresh: true },
  ])
  const all = await service.read({ refresh: true })
  expect(all.accounts.every(({ windows }) => windows.length === 1)).toBe(true)
  expect(sockets.requests.slice(2).map(({ payload }) => payload.command.accountId)).toEqual(ids)
  expect(peak).toBe(3)

  const switched = await service.switch({ platform: 'claude', accountId: 'c5' })
  expect(switched).toMatchObject({ ok: true, effect: 'client_credentials_applied', warnings: [] })
  expect(switched.snapshot.accounts[0]).toMatchObject({ id: 'c5', isCurrent: true })
  expect(sockets.requests.at(-1)?.payload.command).toEqual({
    operation: 'switch',
    platform: 'claude_manager',
    accountId: 'c5',
  })
  expect(new Set(sockets.urls)).toEqual(new Set(['ws://127.0.0.1:45123']))
  expect(sockets.openSockets()).toBe(0)
  expectPrivate(switched)
})

it('shares the refresh deadline across quota waves and credit lookups', async () => {
  for (let i = 0; i < 10; i++) {
    await save(`claude_accounts/c${i}.json`, {})
  }
  await save('codex_accounts/a.json', {
    quota: { reset_credits_available: 1 },
    tokens: SECRETS,
  })
  await save('server.json', {
    ws_port: 45123,
    auth_token: SECRETS.auth_token,
    automation_version: 1,
  })
  vi.useFakeTimers({ now: NOW })
  const started = Promise.withResolvers<void>()
  const sockets = simulateAutomation(() => {
    if (sockets.requests.length === 3) started.resolve()
    return new Promise(() => {})
  })
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ credits: [] }))
  const reading = new CockpitAccounts({ homeDir, fetchFn }).read({ refresh: true })
  await started.promise
  await vi.advanceTimersByTimeAsync(45_000)
  expect(sockets.requests).toHaveLength(9)
  expect(sockets.openSockets()).toBe(0)
  expect((await reading).warnings).toContain('Cockpit Tools quota refresh reached its deadline')
  expect(fetchFn).not.toHaveBeenCalled()
})

it('falls back to the Codex CLI on connection failure, with a fresh snapshot and private output', async () => {
  const accounts = [{ id: 'a' }, { id: 'b' }]
  await save('codex_accounts.json', { current_account_id: 'a', accounts })
  for (const { id } of accounts) await save(`codex_accounts/${id}.json`, { account_id: id })
  await save('server.json', {
    ws_port: 45123,
    auth_token: SECRETS.auth_token,
    automation_version: 1,
  })
  const log = vi.fn()
  const automationSender = vi.fn().mockRejectedValue(new Error(SECRETS.auth_token))
  const cliSwitchRunner = vi.fn<Exec>().mockImplementation(async (file) => {
    const details = JSON.stringify(SECRETS)
    if (path.isAbsolute(file)) {
      return { code: null, failure: 'not-found', message: details, stdout: '', stderr: details }
    }
    await save('codex_accounts.json', { current_account_id: 'b', accounts })
    await saveCodexAuth({ account_id: 'b' })
    return { code: 0, failure: null, message: details, stdout: details, stderr: details }
  })
  const service = new CockpitAccounts({ homeDir, automationSender, cliSwitchRunner, log })
  const switched = await service.switch({ platform: 'codex', accountId: 'b' })
  expect(automationSender).toHaveBeenCalled()
  expect(switched).toMatchObject({ ok: true, platform: 'codex', accountId: 'b' })
  expect(switched.snapshot.automationConnected).toBe(false)
  expect(switched.snapshot.accounts[0]).toMatchObject({ id: 'b', isCurrent: true })
  expect(cliSwitchRunner.mock.calls.map(([file, args]) => [file, args])).toEqual([
    [path.join(homeDir, '.local', 'bin', 'cockpit-cli'), ['switch', 'codex', 'b', '--json']],
    ['cockpit-cli', ['switch', 'codex', 'b', '--json']],
  ])
  expect((await service.switch({ platform: 'grok', accountId: 'b' })).ok).toBe(false)
  expect(cliSwitchRunner).toHaveBeenCalledTimes(2)
  expectPrivate({ switched, logs: log.mock.calls })
})

it('does not retry a switch that was sent over WebSocket', async () => {
  await save('server.json', {
    ws_port: 45123,
    auth_token: SECRETS.auth_token,
    automation_version: 1,
  })
  const answer = vi
    .fn()
    .mockResolvedValueOnce({
      status: 'error',
      code: 'switch_failed',
      message: JSON.stringify(SECRETS),
    })
    .mockResolvedValueOnce(undefined)
  const sockets = simulateAutomation(answer)
  const log = vi.fn()
  const cliSwitchRunner = vi.fn<Exec>()
  const service = new CockpitAccounts({ homeDir, cliSwitchRunner, log })
  const rejected = await service.switch({ platform: 'codex', accountId: 'b' })
  const disconnected = await service.switch({ platform: 'codex', accountId: 'b' })
  expect(rejected).toMatchObject({ ok: false, snapshot: { automationConnected: true } })
  expect(disconnected).toMatchObject({ ok: false, snapshot: { automationConnected: false } })
  expect(cliSwitchRunner).not.toHaveBeenCalled()
  expect(sockets.openSockets()).toBe(0)
  expectPrivate({ rejected, disconnected, logs: log.mock.calls })
})
