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
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const MODEL = 'claude-opus-5-5'
let folder: string
let usage: UsageDb
let ledger: AccountQuotaLedger
let prices: AppliedPrices
let sources: SourceMap

beforeEach(() => {
  folder = mkdtempSync(path.join(os.tmpdir(), 'kettu-quota-ledger-'))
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

function observe(cards: CockpitAccountCard[], now: number, cockpitDir?: string): void {
  ledger.observe(
    cards,
    [...new Set(cards.map(({ platform }) => platform))],
    now,
    now,
    undefined,
    cockpitDir,
  )
}

function createQuotaHistory(cockpitDir: string): DatabaseSync {
  mkdirSync(cockpitDir)
  const history = new DatabaseSync(path.join(cockpitDir, 'codex-quota-history-v1.sqlite'))
  history.exec(`
    CREATE TABLE quota_samples (
      account_id TEXT, identity TEXT, observed_at INTEGER,
      short_remaining INTEGER, weekly_remaining INTEGER
    )
  `)
  return history
}

it('prices and reprices Antigravity quota windows by model group, including after migration', () => {
  const windows: CockpitQuotaWindow[] = [
    { id: 'gemini:gemini-5h', label: 'Gemini', remainingPercent: 50, resetsAt: NOW + HOUR },
    { id: 'claude:3p-weekly', label: 'Claude', remainingPercent: 75, resetsAt: NOW + HOUR },
  ]
  const account = card('ag', { platform: 'antigravity', lastSwitchedAt: NOW - DAY, windows })
  const gemini = { agentId: 'antigravity', model: 'gemini-2.5-pro', cost: 2 } as const
  const claude = { agentId: 'antigravity', cost: 6 } as const
  usage.write([event('gemini', NOW - HOUR, gemini), event('claude', NOW - HOUR, claude)])
  observe([account], NOW)
  expect(windows.map(({ cost }) => cost)).toEqual([
    expect.objectContaining({ actualUsd: 2, estimatedCapUsd: 4, pricedTokens: 1_000_000 }),
    expect.objectContaining({ actualUsd: 6, estimatedCapUsd: 24, pricedTokens: 1_000_000 }),
  ])

  ledger.close()
  const db = new DatabaseSync(path.join(folder, 'account-quota-ledger.db'))
  try {
    db.exec('ALTER TABLE account_window_history DROP COLUMN observed_at')
  } finally {
    db.close()
  }
  ledger = new AccountQuotaLedger(folder, () => sources)
  usage.write([event('late-gemini', NOW - 1, gemini)])
  expect(ledger.analytics({}, NOW + 1)).toMatchObject({
    totalActualUsd: 10,
    avgFiveHourCapUsd: 8,
    avgWeeklyCapUsd: 24,
    recentWindows: [
      expect.objectContaining({ windowId: 'claude:3p-weekly', actualUsd: 6, estimatedCapUsd: 24 }),
      expect.objectContaining({ windowId: 'gemini:gemini-5h', actualUsd: 4, estimatedCapUsd: 8 }),
    ],
  })
})

it('retries empty and baseline-only Codex history and uses the latest identity per account', () => {
  const first = NOW - 12 * HOUR
  const other = first + HOUR + 5 * MINUTE
  const recent = NOW - 90 * MINUTE
  const reset = first + 2 * HOUR
  const exactReset = other + 2 * HOUR
  const live: CockpitQuotaWindow = {
    id: '5h',
    label: '5h',
    remainingPercent: 80,
    resetsAt: NOW + 3 * HOUR,
  }
  const a = card('a', { windows: [live] })
  const b = card('b', {
    isCurrent: false,
    windows: [{ ...live, id: 'five_hour', remainingPercent: 50, resetsAt: exactReset + MINUTE }],
  })
  usage.write([
    event('first', first - MINUTE),
    event('same-account-gap', first + 30 * MINUTE),
    event('first-more', first + HOUR),
    event('other', other - MINUTE),
    event('other-account-gap', other + HOUR),
    event('recent', recent - MINUTE),
    event('before-live-gap', recent + MINUTE),
    event('current', NOW),
  ])

  const cockpit = path.join(folder, '.cockpit_tools')
  const history = createQuotaHistory(cockpit)
  try {
    observe([a, b], NOW, cockpit)
    expect(live.cost?.actualUsd).toBe(4)
    const put = history.prepare('INSERT INTO quota_samples VALUES (?, ?, ?, ?, ?)')
    put.run('a', 'one', first - HOUR, 100, 100)
    put.run('b', 'one', first, 100, 100)
    observe([a, b], NOW + 1, cockpit)
    put.run('a', 'one', first, 80, 95)
    put.run('a', 'two', first + 20 * MINUTE, 100, 100)
    put.run('a', 'two', first + 30 * MINUTE, 70, 90)
    put.run('a', 'two', first + 40 * MINUTE, 100, 100)
    put.run('a', 'one', first + HOUR, 60, 90)
    put.run('a', 'one', reset, 100, 90)
    put.run('a', 'three', reset + MINUTE, 10, 20)
    put.run('b', 'one', other, 70, 95)
    put.run('b', 'one', exactReset, 100, 95)
    put.run('a', 'one', recent, 80, 85)
  } finally {
    history.close()
  }

  observe([a, b], NOW + 2, cockpit)
  expect(live.cost).toMatchObject({ actualUsd: 8, estimatedCapUsd: 40 })
  const result = ledger.analytics({}, NOW + 2)
  expect(result.accounts).toEqual([
    expect.objectContaining({ accountId: 'a', actualUsd: 16 }),
    expect.objectContaining({ accountId: 'b', email: b.email, plan: b.plan, actualUsd: 4 }),
  ])
  expect(result.recentWindows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ accountId: 'a', resetsAt: reset, actualUsd: 8, estimatedCapUsd: 20 }),
      expect.objectContaining({
        accountId: 'b',
        windowId: 'five_hour',
        resetsAt: exactReset + MINUTE,
        maxUsedPercent: 50,
        actualUsd: 4,
        estimatedCapUsd: 8,
      }),
      expect.objectContaining({
        accountId: 'a',
        resetsAt: live.resetsAt,
        actualUsd: 8,
        estimatedCapUsd: 40,
      }),
    ]),
  )
  expect(result.recentWindows).toHaveLength(3)

  observe([a, b], NOW + 3, cockpit)
  const db = new DatabaseSync(path.join(folder, 'account-quota-ledger.db'), { readOnly: true })
  try {
    expect(
      db.prepare('SELECT account_id, started_at, ended_at FROM account_intervals ORDER BY started_at')
        .all(),
    ).toEqual([
      { account_id: 'a', started_at: first - 10 * MINUTE, ended_at: first + 1 },
      { account_id: 'a', started_at: first + 50 * MINUTE, ended_at: first + HOUR + 1 },
      { account_id: 'b', started_at: first + HOUR + 1, ended_at: other + 1 },
      { account_id: 'a', started_at: recent - 10 * MINUTE, ended_at: recent + 1 },
      { account_id: 'a', started_at: NOW, ended_at: null },
    ])
    expect(db.prepare('SELECT key FROM ledger_meta').all()).toEqual([
      { key: 'codex_history_backfill_v1' },
    ])
  } finally {
    db.close()
  }
})

it('joins a Codex drop 30 minutes before the live interval and keeps the first live 5h window', () => {
  const cockpitDir = path.join(folder, '.cockpit_tools')
  const history = createQuotaHistory(cockpitDir)
  const drop = NOW - 30 * MINUTE
  try {
    const put = history.prepare('INSERT INTO quota_samples VALUES (?, ?, ?, ?, ?)')
    put.run('a', 'one', drop - HOUR, 100, 100)
    put.run('a', 'one', drop, 80, 90)
    put.run('a', 'one', NOW - 1, 100, 90)
  } finally {
    history.close()
  }

  const resetsAt = NOW + HOUR
  const live = { id: 'five_hour', label: '5h', remainingPercent: 80, resetsAt }
  usage.write([event('drop', drop), event('between', NOW - MINUTE), event('live', NOW)])
  observe([card('a', { windows: [live] })], NOW, cockpitDir)
  expect(ledger.analytics({}, NOW)).toMatchObject({
    totalActualUsd: 12,
    recentWindows: [expect.objectContaining({ windowId: live.id, resetsAt, actualUsd: 12 })],
  })
})

it('commits live observations while rolling back both backfills when repricing fails', () => {
  const cockpitDir = path.join(folder, '.cockpit_tools')
  const history = createQuotaHistory(cockpitDir)
  const drop = NOW - 7 * HOUR
  try {
    const put = history.prepare('INSERT INTO quota_samples VALUES (?, ?, ?, ?, ?)')
    put.run('a', 'one', drop - HOUR, 100, 100)
    put.run('a', 'one', drop, 80, 90)
  } finally {
    history.close()
  }
  const a = card('a')
  const claude = card('c', { platform: 'claude' })
  const oldGrok = card('old', { platform: 'grok' })
  const newGrok = card('new', { platform: 'grok' })
  observe([a, claude, oldGrok], NOW - 1)
  a.email = 'updated@example.com'
  a.plan = 'plus'
  claude.lastSwitchedAt = NOW - DAY
  usage.write([event('codex', drop), event('claude', NOW - HOUR, { agentId: 'claude-code' })])

  const db = new DatabaseSync(path.join(folder, 'account-quota-ledger.db'))
  try {
    db.exec(`
      CREATE TRIGGER reject_reprice BEFORE UPDATE OF actual_usd ON account_window_history
      BEGIN SELECT RAISE(ABORT, 'reprice failed'); END;
    `)
    expect(() => observe([a, claude, newGrok], NOW, cockpitDir)).toThrow('reprice failed')
    expect(db.prepare('SELECT key FROM ledger_meta').all()).toEqual([])
    expect(
      db
        .prepare(
          'SELECT account_id, email, plan, started_at, ended_at FROM account_intervals ORDER BY id',
        )
        .all(),
    ).toEqual([
      { account_id: 'a', email: a.email, plan: a.plan, started_at: NOW - 1, ended_at: null },
      expect.objectContaining({ account_id: 'c', started_at: NOW - 1, ended_at: null }),
      expect.objectContaining({ account_id: 'old', started_at: NOW - 1, ended_at: NOW }),
      expect.objectContaining({ account_id: 'new', started_at: NOW, ended_at: null }),
    ])
    expect(db.prepare('SELECT window_id FROM account_window_history').all()).toEqual([])

    db.exec('DROP TRIGGER reject_reprice')
    observe([a, claude, newGrok], NOW + 1, cockpitDir)
    expect(ledger.analytics({}, NOW + 1)).toMatchObject({
      totalActualUsd: 8,
      recentWindows: [expect.objectContaining({ accountId: 'a', actualUsd: 4 })],
    })
    expect(db.prepare('SELECT key FROM ledger_meta ORDER BY key').all()).toEqual([
      { key: 'bootstrap_backdate_v1:claude' },
      { key: 'codex_history_backfill_v1' },
    ])
  } finally {
    db.close()
  }
})

it.each([
  ['weekly', 7 * DAY, 6 * DAY, '7d', '7-day', 'seven_day'],
  ['5h', 5 * HOUR, HOUR, '5-hour', 'five_hour', '5-hour'],
] as const)(
  'merges legacy Grok %s aliases, keeping the newest peak reading',
  (kind, duration, untilReset, older, newer, later) => {
    const resetsAt = NOW + untilReset
    const laterReset = resetsAt + HOUR
    const a = card('a', { platform: 'grok', lastSwitchedAt: NOW - DAY })
    usage.write([event('grok', NOW - HOUR, { agentId: 'grok' })])
    observe([a], NOW)
    ledger.close()

    const db = new DatabaseSync(path.join(folder, 'account-quota-ledger.db'))
    try {
      const put = db.prepare(`
        INSERT INTO account_window_history
        VALUES (?, 'a', ?, NULL, ?, ?, ?, ?, ?, ?, 0, NULL, 0, ?, ?)
      `)
      for (const [platform, id, reset, used, observed] of [
        ['grok', kind, resetsAt, 25, NOW - MINUTE],
        ['grok', older, resetsAt, 60, NOW - 2 * MINUTE],
        ['grok', newer, resetsAt, 60, NOW],
        ['grok', later, laterReset, 40, NOW],
        ['claude', later, resetsAt, 40, NOW],
      ] as const) {
        put.run(platform, id, id, kind, reset - duration, reset, reset, used, observed, observed)
      }

      for (let reopen = 0; reopen < 2; reopen++) {
        ledger = new AccountQuotaLedger(folder, () => sources)
        const { recentWindows } = ledger.analytics({ platform: 'grok' }, NOW + MINUTE)
        expect(recentWindows).toEqual([
          expect.objectContaining({ windowId: kind, resetsAt: laterReset, maxUsedPercent: 40 }),
          expect.objectContaining({
            windowId: kind,
            resetsAt,
            email: newer,
            maxUsedPercent: 60,
            actualUsd: 4,
          }),
        ])
        a.windows = [{ id: older, label: older, remainingPercent: 50, resetsAt }]
        observe([a], NOW + MINUTE)
        expect(db.prepare('SELECT platform, window_id FROM account_window_history').all()).toEqual([
          { platform: 'claude', window_id: later },
          { platform: 'grok', window_id: kind },
          { platform: 'grok', window_id: kind },
        ])
        ledger.close()
      }
    } finally {
      db.close()
    }
  },
)

const antigravityWindow = {
  id: 'gemini:gemini-5h',
  label: 'Gemini',
  remainingPercent: 80,
  resetsAt: NOW + HOUR,
}

it.each([
  ['a strictly newer switch', NOW - 2 * DAY, NOW - 3 * DAY, antigravityWindow, NOW - 2 * DAY],
  ['a used 5h window', NOW - DAY, NOW - DAY, antigravityWindow, NOW - 4 * HOUR],
  ['a 5h window starting at the other switch', undefined, NOW - 4 * HOUR, antigravityWindow, NOW],
  ['a 5h window starting before the other switch', NOW - DAY, NOW - HOUR, antigravityWindow, NOW],
  ['an unused 5h window', undefined, NOW - DAY, { ...antigravityWindow, remainingPercent: 100 }, NOW],
  ['a 5h window with no reset', undefined, NOW - DAY, { ...antigravityWindow, resetsAt: null }, NOW],
  ['a weekly window', undefined, NOW - DAY, { ...antigravityWindow, id: 'weekly' }, NOW],
] as const)(
  'bounds a multi-account backdate with %s',
  (_, currentSwitch, otherSwitch, window, start) => {
    const a = card('a', {
      platform: 'antigravity',
      lastSwitchedAt: currentSwitch,
      windows: [{ ...window }],
    })
    const b = card('b', { platform: 'antigravity', isCurrent: false, lastSwitchedAt: otherSwitch })
    usage.write([
      event('before-start', start - 1, { agentId: 'antigravity' }),
      event('at-start', start, { agentId: 'antigravity' }),
    ])
    observe([a, b], NOW)
    expect(ledger.analytics({ platform: 'antigravity' }, NOW).totalActualUsd).toBe(4)
  },
)

it.each([
  ['a switch', NOW - DAY, [], NOW - DAY],
  ['a dated window', undefined, [antigravityWindow], NOW - 4 * HOUR],
  ['an undated window', undefined, [{ ...antigravityWindow, resetsAt: null }], NOW],
  ['an unrecognized window', undefined, [{ ...antigravityWindow, id: 'daily' }], NOW],
  ['no evidence', undefined, [], NOW],
] as const)('bounds a single-account backdate with %s', (_, lastSwitchedAt, windows, start) => {
  const a = card('a', {
    platform: 'antigravity',
    lastSwitchedAt,
    windows: windows.map((win) => ({ ...win })),
  })
  usage.write([
    event('before-start', start - 1, { agentId: 'antigravity' }),
    event('at-start', start, { agentId: 'antigravity' }),
  ])
  observe([a], NOW)
  expect(ledger.analytics({ platform: 'antigravity' }, NOW).totalActualUsd).toBe(4)
})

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
