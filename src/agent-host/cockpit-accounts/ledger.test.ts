import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CockpitAccountCard, CockpitQuotaWindow } from '@shared/cockpit-accounts'
import { UsageDb, type SourceMap } from '../usage/db'
import { commitPrices, PRICES, type AppliedPrices, type UsageRow } from '../usage/model'
import { CockpitAccounts } from './index'
import { AccountQuotaLedger } from './ledger'

const NOW = Date.parse('2026-12-01T12:00:00Z')
const HOUR = 3_600_000
const DAY = 24 * HOUR
const MODEL = 'claude-opus-5-5'
let folder: string
let usage: UsageDb
let ledger: AccountQuotaLedger
let prices: AppliedPrices
let sources: SourceMap

beforeEach(() => {
  folder = mkdtempSync(path.join(os.tmpdir(), 'kettu-quota-ledger-'))
  vi.spyOn(os, 'homedir').mockReturnValue(folder)
  prices = { ...PRICES }
  sources = {}
  usage = UsageDb.open(path.join(folder, 'usage.db'), vi.fn())
  ledger = new AccountQuotaLedger(folder, () => sources)
})

afterEach(() => {
  ledger.close()
  usage.close()
  commitPrices(prices)
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(folder, { recursive: true, force: true })
})

function card(id: string, fields: Partial<CockpitAccountCard> = {}): CockpitAccountCard {
  return {
    id,
    platform: 'codex',
    email: `${id}@example.com`,
    plan: 'pro',
    isCurrent: true,
    tags: [],
    windows: [],
    ...fields,
  }
}

function event(key: string, at: number, overrides: Partial<UsageRow> = {}): UsageRow {
  return {
    key,
    at,
    model: MODEL,
    input: 1_000_000,
    output: 0,
    reasoning: null,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    agentId: 'codex',
    source: 'log',
    project: null,
    sessionId: null,
    turn: 0,
    ...overrides,
  }
}

function observe(cards: CockpitAccountCard[], now: number): void {
  ledger.observe(cards, [...new Set(cards.map(({ platform }) => platform))], now, now)
}

it('attributes late and updated usage across observed and explicit switches without claiming earlier history', () => {
  const a = card('a')
  const b = card('b')
  const c = card('c')
  const claude = card('claude', { platform: 'claude' })
  usage.write([event('old', NOW - 1)])
  observe([a, claude], NOW)
  ledger.switched('codex', 'b', NOW + HOUR)
  ledger.observe([a, { ...b, isCurrent: false }], ['codex'], NOW + HOUR + 1, NOW + HOUR + 1, 'codex')
  usage.write([
    event('late', NOW + 1),
    event('switch-boundary', NOW + HOUR),
    event('after-switch', NOW + 2 * HOUR),
    event('moved-earlier', NOW + 2 * HOUR),
    event('claude', NOW + 1, { agentId: 'claude-code' }),
    event('review', NOW + HOUR, { model: 'codex-auto-review', cost: 10 }),
    event('worker', NOW + HOUR, { model: 'gemini-flash-worker-agy' }),
  ])
  observe([c], NOW + 3 * HOUR)
  usage.write([
    event('late', NOW + 1, { input: 2_000_000 }),
    event('moved-earlier', NOW - 1, { input: 2_000_000 }),
    event('new-current', NOW + 3 * HOUR, { model: `${MODEL}-high` }),
  ])
  const summary = ledger.analytics({ days: 7, platform: 'codex' }, NOW + 4 * HOUR)
  expect(summary).toMatchObject({ totalActualUsd: 20, totalTokens: 5_000_000 })
  expect(summary.accounts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ accountId: 'a', actualUsd: 8, tokens: 2_000_000 }),
      expect.objectContaining({ accountId: 'b', email: b.email, actualUsd: 8, tokens: 2_000_000 }),
      expect.objectContaining({ accountId: 'c', actualUsd: 4, tokens: 1_000_000 }),
    ]),
  )
  expect(summary.daily).toHaveLength(7)
  expect(summary.daily[0]).toEqual({ day: '2026-11-25', actualUsd: 0, tokens: 0, byPlatform: {} })
  expect(summary.daily.at(-1)).toEqual({
    day: '2026-12-01',
    actualUsd: 20,
    tokens: 5_000_000,
    byPlatform: { codex: 20 },
  })
  const all = ledger.analytics({}, NOW + 4 * HOUR)
  expect(all.totalActualUsd).toBe(24)
  expect(all.daily.at(-1)?.byPlatform).toEqual({ codex: 20, claude: 4 })
})

it('closes the Codex interval on logout and keeps it open on an auth read failure', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW)
  const directory = path.join(folder, '.cockpit_tools')
  const account = path.join(directory, 'codex_accounts', 'a.json')
  const codexDir = path.join(folder, 'codex-home')
  vi.stubEnv('CODEX_HOME', codexDir)
  mkdirSync(codexDir)
  const auth = path.join(codexDir, 'auth.json')
  writeFileSync(auth, '{"tokens":{"account_id":"live-account"}}')
  mkdirSync(path.dirname(account), { recursive: true })
  writeFileSync(account, '{"account_id":"live-account"}')
  writeFileSync(path.join(directory, 'codex_accounts.json'), '{"current_account_id":"a"}')
  observe([card('ag', { platform: 'antigravity' })], NOW)
  const service = new CockpitAccounts({ homeDir: folder, ledger })
  await service.read({ platform: 'codex' })

  clock.mockReturnValue(NOW + HOUR)
  writeFileSync(auth, '{')
  expect((await service.read({ platform: 'codex' })).accounts[0]?.isCurrent).toBe(true)
  usage.write([event('during-failure', NOW + HOUR)])
  expect(ledger.analytics({}, NOW + HOUR).totalActualUsd).toBe(4)

  clock.mockReturnValue(NOW + 2 * HOUR)
  rmSync(auth)
  expect((await service.read({ platform: 'codex' })).accounts[0]?.isCurrent).toBe(false)
  usage.write([
    event('at-logout', NOW + 2 * HOUR),
    event('still-open', NOW + 2 * HOUR, { agentId: 'antigravity' }),
    event('isolated-ag', NOW + 2 * HOUR, { agentId: 'antigravity~work' }),
    event('isolated-codex', NOW + HOUR, { agentId: 'codex~work' }),
  ])
  expect(ledger.analytics({}, NOW + 2 * HOUR).daily.at(-1)?.byPlatform).toEqual({
    codex: 4,
    antigravity: 4,
  })
})

it('uses the usage page’s selected source to avoid counting both records of a turn', () => {
  sources = { codex: 'log' }
  observe([card('a')], NOW)
  usage.write([event('log', NOW, { input: 2_000_000 }), event('record', NOW, { source: 'kettu' })])
  expect(ledger.analytics({}, NOW).totalActualUsd).toBe(8)
  sources = { codex: 'kettu' }
  expect(ledger.analytics({}, NOW).totalActualUsd).toBe(4)
})

it('reconciles a bounded overlap between full ingests', () => {
  observe([card('a')], NOW - 3 * DAY)
  usage.write([event('old', NOW - 2 * DAY)])
  expect(ledger.analytics({}, NOW).totalActualUsd).toBe(4)
  usage.write([
    event('old', NOW - 2 * DAY, { input: 2_000_000 }),
    event('late', NOW - HOUR),
  ])
  expect(ledger.analytics({}, NOW + 1).totalActualUsd).toBe(8)
  ledger.repriceAll(NOW + 1)
  expect(ledger.analytics({}, NOW + 1).totalActualUsd).toBe(12)
})

it.each(['kettu', 'log'] as const)(
  'reconciles old %s usage on the first read after invalidation',
  (source) => {
    observe([card('a')], NOW - 3 * DAY)
    const at = NOW - 2 * DAY
    usage.write([event('old', at, { source })])
    expect(ledger.analytics({}, NOW).totalActualUsd).toBe(4)
    if (source === 'kettu') {
      usage.clearRecord()
    } else {
      usage.removeLogs('codex')
      usage.write([event('reimported', at, { input: 2_000_000 })])
    }
    ledger.invalidate()
    expect(ledger.analytics({}, NOW + 1).totalActualUsd).toBe(source === 'kettu' ? 0 : 8)
  },
)

it('attaches both quota amounts, applies the estimate guardrails and keeps the highest usage observation', () => {
  observe([card('a')], NOW - 8 * DAY)
  usage.write([
    event('week-only', NOW - DAY),
    event('near-start', NOW - 3 * HOUR),
    event('current', NOW),
    event('future', NOW + HOUR),
  ])
  const fiveHour: CockpitQuotaWindow = {
    id: '5h',
    label: '5h',
    remainingPercent: 96,
    resetsAt: NOW + HOUR,
  }
  const weekly: CockpitQuotaWindow = {
    id: 'seven_day',
    label: 'Weekly',
    remainingPercent: 70,
    resetsAt: NOW + DAY,
  }
  const external: CockpitQuotaWindow = { id: '5h', label: '5h', remainingPercent: 95 }
  const other: CockpitQuotaWindow = {
    id: 'gemini:short',
    label: 'Gemini · 5h',
    remainingPercent: 80,
    resetsAt: NOW + 2 * HOUR,
  }
  const unknown: CockpitQuotaWindow = { id: 'daily', label: 'Days', remainingPercent: 90 }
  const modelWindows: CockpitQuotaWindow[] = ['sonnet_7d', 'opus_7d', 'extra'].map((id) => ({
    id,
    label: id,
    remainingPercent: 75,
    resetsAt: NOW + DAY,
  }))
  const a = card('a', { windows: [fiveHour, weekly, other, unknown, ...modelWindows] })
  const b = card('b', { isCurrent: false, windows: [external] })
  observe([a, b], NOW)
  expect(fiveHour.cost).toEqual({
    actualUsd: 8,
    estimatedCapUsd: null,
    estimateNote: 'low_usage',
    pricedTokens: 2_000_000,
    windowStart: NOW - 4 * HOUR,
    windowMinutes: 300,
  })
  expect(weekly.cost).toEqual({
    actualUsd: 12,
    estimatedCapUsd: 40,
    estimateNote: null,
    pricedTokens: 3_000_000,
    windowStart: NOW - 6 * DAY,
    windowMinutes: 10_080,
  })
  expect(external.cost).toMatchObject({
    actualUsd: 0,
    estimatedCapUsd: null,
    estimateNote: 'external_usage',
    windowStart: NOW - 5 * HOUR,
  })
  for (const win of [other, unknown, ...modelWindows]) expect(win.cost).toBeUndefined()
  fiveHour.remainingPercent = 80
  observe([a, b], NOW + 1)
  expect(fiveHour.cost).toMatchObject({ actualUsd: 8, estimatedCapUsd: 40, estimateNote: null })
  fiveHour.remainingPercent = 90
  observe([a, b], NOW + 2)
  expect(fiveHour.cost?.estimatedCapUsd).toBe(80)
  const result = ledger.analytics({ days: 7 }, NOW + 2)
  expect(result).toMatchObject({ avgFiveHourCapUsd: 40, avgWeeklyCapUsd: 40, totalActualUsd: 12 })
  expect(result.accounts[0]).toMatchObject({
    accountId: 'a',
    fiveHourSamples: 1,
    weeklySamples: 1,
    latestFiveHourUsd: 8,
    latestWeeklyUsd: 12,
  })
  expect(result.recentWindows).toHaveLength(3)
  expect(
    result.recentWindows.find((window) => window.windowId === '5h' && window.accountId === 'a'),
  ).toMatchObject({ maxUsedPercent: 20, estimatedCapUsd: 40, windowKind: '5h' })
})

it('uses the sampled quota time for live costs and keeps the matching cost for the peak reading', () => {
  observe([card('a')], NOW - 2 * HOUR)
  usage.write([event('at-sample', NOW - HOUR), event('after-sample', NOW)])
  const quota: CockpitQuotaWindow = {
    id: '5h',
    label: '5h',
    remainingPercent: 50,
    resetsAt: NOW + HOUR,
  }
  const a = card('a', { windows: [quota], quotaUpdatedAt: NOW - HOUR })
  observe([a], NOW)
  expect(quota.cost).toMatchObject({ actualUsd: 4, estimatedCapUsd: 8 })
  quota.remainingPercent = 75
  a.quotaUpdatedAt = NOW
  observe([a], NOW + 1)
  expect(quota.cost).toMatchObject({ actualUsd: 8, estimatedCapUsd: 32 })

  usage.write([event('late-before-sample', NOW - HOUR - 1), event('after-reset', NOW + HOUR + 1)])
  const result = ledger.analytics({}, NOW + 2 * HOUR)
  expect(result.recentWindows).toEqual([
    expect.objectContaining({ maxUsedPercent: 50, actualUsd: 8, estimatedCapUsd: 16 }),
  ])
  const db = new DatabaseSync(path.join(folder, 'account-quota-ledger.db'), { readOnly: true })
  try {
    const row = db.prepare('SELECT observed_at FROM account_window_history').get()
    expect(row?.observed_at).toBe(NOW - HOUR)
  } finally {
    db.close()
  }
})

it('counts the reset event only in the next window, including on historical updates', () => {
  const start = NOW - 5 * HOUR
  observe([card('a')], start)
  usage.write([event('start', start), event('reset', NOW), event('future', NOW + 1)])
  const windows: CockpitQuotaWindow[] = [NOW, NOW + 5 * HOUR].map((resetsAt) => ({
    id: '5h',
    label: '5h',
    remainingPercent: 50,
    resetsAt,
  }))
  observe([card('a', { windows, quotaUpdatedAt: NOW })], NOW + 1)
  expect(windows.map((window) => window.cost?.actualUsd)).toEqual([4, 4])

  usage.write([event('late', NOW - 1)])
  const { recentWindows } = ledger.analytics({}, NOW + 2)
  expect(recentWindows.map(({ resetsAt, actualUsd }) => [resetsAt, actualUsd])).toEqual([
    [NOW + 5 * HOUR, 4],
    [NOW, 8],
  ])
})

it('keeps the observed cost for an unchanged quota reading without a sample timestamp', () => {
  observe([card('a')], NOW - HOUR)
  usage.write([event('sample', NOW)])
  const quota = { id: '5h', label: '5h', remainingPercent: 50, resetsAt: NOW + HOUR }
  const a = card('a', { windows: [quota] })
  observe([a], NOW)
  usage.write([event('later', NOW + 1)])
  observe([a], NOW + 1)
  expect(ledger.analytics({}, NOW + 1).recentWindows[0]).toMatchObject({
    actualUsd: 4,
    estimatedCapUsd: 8,
    updatedAt: NOW,
  })
  quota.remainingPercent = 25
  observe([a], NOW + 2)
  expect(ledger.analytics({}, NOW + 2).recentWindows[0]).toMatchObject({
    actualUsd: 8,
    maxUsedPercent: 75,
    updatedAt: NOW + 2,
  })
})

it('reprices observed windows and includes models that gained a public price', () => {
  observe([card('a')], NOW - HOUR)
  usage.write([
    event('priced', NOW - 1),
    event('new-model', NOW - 1, { model: 'another-public-model' }),
    event('reported', NOW - 1, { cost: 3 }),
  ])
  const quota = { id: '5h', label: '5h', remainingPercent: 50, resetsAt: NOW + HOUR }
  observe([card('a', { windows: [quota] })], NOW)
  expect(ledger.analytics({}, NOW)).toMatchObject({ totalActualUsd: 7, avgFiveHourCapUsd: 14 })
  const rate = { input: 2e-6, output: 0, cacheRead: 0, cacheWrite: 0 }
  commitPrices({
    ...PRICES,
    models: { ...PRICES.models, [MODEL]: rate, 'another-public-model': rate },
  })
  ledger.repriceAll(NOW + 1)
  expect(ledger.analytics({}, NOW + 1)).toMatchObject({
    totalActualUsd: 7,
    avgFiveHourCapUsd: 14,
    totalTokens: 3_000_000,
    recentWindows: [expect.objectContaining({ actualUsd: 7, tokens: 3_000_000, updatedAt: NOW })],
  })
  commitPrices({ ...PRICES, models: { ...PRICES.models, [MODEL]: { ...rate, input: 5e-6 } } })
  ledger.repriceAll(NOW + 2)
  expect(ledger.analytics({}, NOW + 2)).toMatchObject({ totalActualUsd: 10, avgFiveHourCapUsd: 20 })
})

it('prunes expired events, windows and closed intervals while retaining open accounts', () => {
  const a = card('a', {
    windows: [{ id: 'weekly', label: 'Weekly', remainingPercent: 70, resetsAt: NOW + HOUR }],
  })
  const b = card('b')
  observe([a], NOW)
  usage.write([event('expired', NOW)])
  observe([a], NOW + 1)
  observe([b], NOW + 2)
  usage.write([event('kept', NOW + 3 * DAY)])
  expect(ledger.analytics({ days: 60 }, NOW + 4 * DAY).totalActualUsd).toBe(8)
  const result = ledger.analytics({ days: 60 }, NOW + 61 * DAY)
  expect(result).toMatchObject({
    retentionDays: 60,
    totalActualUsd: 4,
    totalTokens: 1_000_000,
    recentWindows: [],
    accounts: [expect.objectContaining({ accountId: 'b' })],
  })
  const db = new DatabaseSync(path.join(folder, 'account-quota-ledger.db'), { readOnly: true })
  try {
    expect(db.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal')
    expect(db.prepare('SELECT account_id, ended_at FROM account_intervals').all()).toEqual([
      { account_id: 'b', ended_at: null },
    ])
    expect(db.prepare('SELECT key FROM account_usage_events').all()).toEqual([{ key: 'kept' }])
  } finally {
    db.close()
  }
})

it('preserves the window totals after retention prunes part of its usage', () => {
  observe([card('a')], NOW - 4 * DAY)
  usage.write([event('pruned', NOW), event('retained', NOW + 3 * DAY)])
  const quota = { id: 'weekly', label: 'Weekly', remainingPercent: 50, resetsAt: NOW + 4 * DAY }
  const a = card('a', { windows: [quota], quotaUpdatedAt: NOW + 3 * DAY })
  observe([a], NOW + 3 * DAY)
  observe([a], NOW + 61 * DAY)
  ledger.repriceAll(NOW + 61 * DAY)
  expect(ledger.analytics({ days: 60 }, NOW + 61 * DAY)).toMatchObject({
    totalActualUsd: 4,
    avgWeeklyCapUsd: 16,
    recentWindows: [expect.objectContaining({ actualUsd: 8, estimatedCapUsd: 16 })],
  })
})
