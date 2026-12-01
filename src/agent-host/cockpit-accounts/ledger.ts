import { mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import type {
  CockpitAccountCard,
  CockpitAccountsAnalytics,
  CockpitAccountsAnalyticsParams,
  CockpitAnalyticsAccountSummary,
  CockpitAnalyticsWindowRecord,
  CockpitPlatform,
  CockpitQuotaWindow,
  CockpitQuotaWindowCost,
} from '@shared/cockpit-accounts'
import { transaction } from '../sqlite'
import { SCHEMA_VERSION, type SourceMap } from '../usage/db'
import { estimateRowCost, priceFor, rowTotal, type UsageRow } from '../usage/model'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const RETENTION_DAYS = 60
const INGEST_OVERLAP = DAY
const FIVE_HOUR_WINDOWS = ['5h', '5-hour', 'five_hour']
const WEEKLY_WINDOWS = ['weekly', '7d', '7-day', 'seven_day']

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS account_intervals (
    id INTEGER PRIMARY KEY,
    platform TEXT NOT NULL,
    account_id TEXT NOT NULL,
    email TEXT NOT NULL,
    plan TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS current_account_interval
    ON account_intervals (platform) WHERE ended_at IS NULL;
  CREATE INDEX IF NOT EXISTS account_interval_time ON account_intervals (platform, started_at);
  CREATE TABLE IF NOT EXISTS account_usage_events (
    key TEXT PRIMARY KEY,
    platform TEXT NOT NULL,
    account_id TEXT NOT NULL,
    model TEXT NOT NULL,
    at INTEGER NOT NULL,
    input INTEGER NOT NULL,
    output INTEGER NOT NULL,
    reasoning INTEGER,
    cache_read INTEGER NOT NULL,
    cache_write INTEGER NOT NULL,
    cache_write_1h INTEGER NOT NULL,
    reported_cost REAL,
    actual_usd REAL NOT NULL,
    tokens INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS account_usage_time ON account_usage_events (at);
  CREATE INDEX IF NOT EXISTS account_usage_window
    ON account_usage_events (platform, account_id, at);
  CREATE TABLE IF NOT EXISTS account_window_history (
    platform TEXT NOT NULL,
    account_id TEXT NOT NULL,
    email TEXT NOT NULL,
    plan TEXT,
    window_id TEXT NOT NULL,
    window_kind TEXT NOT NULL,
    window_start INTEGER NOT NULL,
    resets_at INTEGER NOT NULL,
    window_end INTEGER NOT NULL,
    max_used_percent REAL NOT NULL,
    actual_usd REAL NOT NULL,
    estimated_cap_usd REAL,
    tokens INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    observed_at INTEGER NOT NULL,
    PRIMARY KEY (platform, account_id, window_id, resets_at)
  ) STRICT, WITHOUT ROWID;
`

const PRICING_COLUMNS = `
  model, input, output, reasoning, cache_read AS cacheRead,
  cache_write AS cacheWrite, cache_write_1h AS cacheWrite1h`
const TOTALS = 'COALESCE(SUM(actual_usd), 0) AS actualUsd, COALESCE(SUM(tokens), 0) AS tokens'
const WINDOW_TOTALS = `
  SELECT ${TOTALS} FROM account_usage_events
  WHERE platform = ? AND account_id = ? AND at >= ? AND at < ? AND at <= ?`
const ATTRIBUTED_USAGE = `
  FROM incoming.usage u
  JOIN account_intervals i ON i.platform = CASE u.agent_id
    WHEN 'claude-code' THEN 'claude' ELSE u.agent_id END
    AND u.at >= i.started_at AND (i.ended_at IS NULL OR u.at < i.ended_at)
  LEFT JOIN json_each(?) s ON s.key = u.agent_id`
const MAPPED_USAGE = `
  u.at >= ? AND u.agent_id IN ('codex', 'antigravity', 'claude-code', 'grok')
  AND (s.key IS NULL OR s.value = u.source)`

type PriceRow = Pick<
  UsageRow,
  'model' | 'input' | 'output' | 'reasoning' | 'cacheRead' | 'cacheWrite' | 'cacheWrite1h' | 'cost'
>
type EventRow = PriceRow & { key: string; platform: CockpitPlatform; accountId: string; at: number }
type Totals = { actualUsd: number; tokens: number }
type Identity = Pick<CockpitAnalyticsAccountSummary, 'platform' | 'accountId' | 'email' | 'plan'>
type History = CockpitAnalyticsWindowRecord & { plan: string | null }
const accountKey = ({ platform, accountId }: Identity) => `${platform}:${accountId}`

function estimateCap(
  actualUsd: number,
  usedPercent: number,
): Pick<CockpitQuotaWindowCost, 'estimatedCapUsd' | 'estimateNote'> {
  if (usedPercent < 5) return { estimatedCapUsd: null, estimateNote: 'low_usage' }
  if (actualUsd <= 0.001) return { estimatedCapUsd: null, estimateNote: 'external_usage' }
  return { estimatedCapUsd: actualUsd / (usedPercent / 100), estimateNote: null }
}

function windowPeriod(
  win: CockpitQuotaWindow,
): { kind: '5h' | 'weekly'; minutes: number } | undefined {
  if (FIVE_HOUR_WINDOWS.includes(win.id)) return { kind: '5h', minutes: 300 }
  if (WEEKLY_WINDOWS.includes(win.id)) return { kind: 'weekly', minutes: 10_080 }
  return undefined
}

function publicCost(row: PriceRow): number | null {
  return priceFor(row.model) ? estimateRowCost(row).costUsd : null
}

export function emptyCockpitAnalytics(
  { days = 30, platform = 'all' }: CockpitAccountsAnalyticsParams,
  now = Date.now(),
): CockpitAccountsAnalytics {
  const today = Math.floor(now / DAY) * DAY
  return {
    days,
    platform,
    generatedAt: now,
    retentionDays: RETENTION_DAYS,
    totalActualUsd: 0,
    totalTokens: 0,
    avgFiveHourCapUsd: null,
    avgWeeklyCapUsd: null,
    daily: Array.from({ length: days }, (_, i) => ({
      day: new Date(today - (days - i - 1) * DAY).toISOString().slice(0, 10),
      actualUsd: 0,
      tokens: 0,
      byPlatform: {},
    })),
    accounts: [],
    recentWindows: [],
  }
}

export class AccountQuotaLedger {
  private db: DatabaseSync | null = null
  private closed = false
  private attached: string | null = null
  private lastIngest: { version: number; sources: string; at: number } | null = null
  private dirtySince = Infinity
  private readonly observed = new Map<CockpitPlatform, number>()

  constructor(
    private readonly stateDir: string,
    private readonly sources: () => SourceMap = () => ({}),
  ) {}

  private connection(now: number): DatabaseSync {
    if (this.db) return this.db
    mkdirSync(this.stateDir, { recursive: true })
    const db = new DatabaseSync(path.join(this.stateDir, 'account-quota-ledger.db'))
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;')
      db.exec(SCHEMA)
      transaction(db, () => {
        const columns = db.prepare('PRAGMA table_info(account_window_history)').all()
        if (!columns.some(({ name }) => name === 'observed_at')) {
          db.exec(`
            ALTER TABLE account_window_history ADD COLUMN observed_at INTEGER NOT NULL DEFAULT 0;
            UPDATE account_window_history SET observed_at = updated_at;
          `)
          const mainWindows = [...FIVE_HOUR_WINDOWS, ...WEEKLY_WINDOWS]
          db.prepare(
            `
            DELETE FROM account_window_history
            WHERE window_id NOT IN (${mainWindows.map(() => '?').join(', ')})`,
          ).run(...mainWindows)
        }
        this.repriceEvents(db)
        this.repriceWindows(db, now - RETENTION_DAYS * DAY)
      })
    } catch (error) {
      db.close()
      throw error
    }
    this.db = db
    return db
  }

  close(): void {
    this.closed = true
    this.db?.close()
    this.db = null
  }

  switched(platform: CockpitPlatform, accountId: string, now = Date.now()): void {
    if (this.closed) return
    const db = this.connection(now)
    transaction(db, () => {
      const known = db
        .prepare(
          `SELECT email, plan FROM account_intervals WHERE platform = ? AND account_id = ?
          ORDER BY started_at DESC, id DESC LIMIT 1`,
        )
        .get(platform, accountId) as Pick<Identity, 'email' | 'plan'> | undefined
      this.setCurrent(db, platform, { accountId, email: '', plan: null, ...known }, now)
    })
    this.observed.set(platform, now)
  }

  observe(
    cards: CockpitAccountCard[],
    readPlatforms: readonly CockpitPlatform[],
    observedAt = Date.now(),
    now = Date.now(),
    switchedPlatform?: CockpitPlatform,
  ): void {
    if (this.closed) return
    const db = this.connection(now)
    const current = new Map<CockpitPlatform, Identity>()
    const covered = readPlatforms.filter(
      (platform) =>
        platform !== switchedPlatform && observedAt >= (this.observed.get(platform) ?? -Infinity),
    )
    transaction(db, () => {
      const update = db.prepare(`
        UPDATE account_intervals SET email = ?, plan = ?
        WHERE platform = ? AND account_id = ? AND ended_at IS NULL`)
      for (const card of cards) {
        const { platform, id: accountId, email, plan = null } = card
        if (observedAt < (this.observed.get(platform) ?? -Infinity)) continue
        update.run(email, plan, platform, accountId)
        if (card.isCurrent && !current.has(platform)) {
          current.set(platform, { platform, accountId, email, plan })
        }
      }
      for (const platform of covered) {
        this.setCurrent(db, platform, current.get(platform), observedAt)
      }
    })
    for (const platform of covered) this.observed.set(platform, observedAt)
    this.refresh(db, now)
    transaction(db, () => this.observeWindows(db, cards, observedAt, now))
  }

  private setCurrent(
    db: DatabaseSync,
    platform: CockpitPlatform,
    account: Omit<Identity, 'platform'> | undefined,
    at: number,
  ): void {
    const current = db
      .prepare(
        'SELECT id, account_id, started_at FROM account_intervals WHERE platform = ? AND ended_at IS NULL',
      )
      .get(platform)
    if (current?.account_id === account?.accountId || (current && at < Number(current.started_at)))
      return
    if (current) {
      db.prepare('UPDATE account_intervals SET ended_at = ? WHERE id = ?').run(at, current.id!)
    }
    if (account) {
      db.prepare(`
        INSERT INTO account_intervals (platform, account_id, email, plan, started_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(platform, account.accountId, account.email, account.plan, at)
    }
    this.dirtySince = Math.min(this.dirtySince, at)
  }

  private attachUsage(db: DatabaseSync): boolean {
    const file = path.join(this.stateDir, 'usage.db')
    const stat = statSync(file, { throwIfNoEntry: false })
    const identity = stat ? `${stat.dev}:${stat.ino}` : null
    if (identity !== this.attached) {
      if (this.attached !== null) db.exec('DETACH DATABASE incoming')
      this.attached = null
      this.invalidate()
      if (identity !== null) {
        const uri = pathToFileURL(file)
        uri.searchParams.set('mode', 'ro')
        db.prepare('ATTACH DATABASE ? AS incoming').run(uri.href)
        this.attached = identity
      }
    }
    return (
      this.attached !== null &&
      db.prepare('PRAGMA incoming.user_version').get()?.user_version === SCHEMA_VERSION
    )
  }

  private refresh(db: DatabaseSync, now: number, reprice = false): void {
    const cutoff = now - RETENTION_DAYS * DAY
    const { codex, antigravity, 'claude-code': claude, grok } = this.sources()
    const sources = JSON.stringify({ codex, antigravity, 'claude-code': claude, grok })
    const version = this.attachUsage(db)
      ? Number(db.prepare('PRAGMA incoming.data_version').get()?.data_version)
      : null
    const last = this.lastIngest
    const full = reprice || !last || sources !== last.sources
    const ingest =
      version !== null && (full || version !== last?.version || this.dirtySince !== Infinity)
    const from = full
      ? cutoff
      : Math.max(cutoff, Math.min(last.at - INGEST_OVERLAP, this.dirtySince))
    transaction(db, () => {
      db.prepare('DELETE FROM account_usage_events WHERE at < ?').run(cutoff)
      db.prepare('DELETE FROM account_window_history WHERE resets_at < ?').run(cutoff)
      db.prepare('DELETE FROM account_intervals WHERE ended_at <= ?').run(cutoff)
      if (reprice) this.repriceEvents(db)
      const changed = ingest && this.ingest(db, from, cutoff, sources)
      if (changed || reprice) this.repriceWindows(db, cutoff, from)
    })
    if (version !== null && ingest) {
      this.lastIngest = { version, sources, at: now }
      this.dirtySince = Infinity
    }
  }

  private ingest(db: DatabaseSync, from: number, cutoff: number, sources: string): boolean {
    const removed = db
      .prepare(
        `
      DELETE FROM account_usage_events WHERE at >= ? AND NOT EXISTS (
        SELECT 1 ${ATTRIBUTED_USAGE}
        WHERE u.key = account_usage_events.key AND ${MAPPED_USAGE}
      )`,
      )
      .run(from, sources, cutoff)
    const rows = db
      .prepare(
        `
      SELECT u.key, i.platform, i.account_id AS accountId, u.at, u.model,
        u.input, u.output, u.reasoning, u.cache_read AS cacheRead,
        u.cache_write AS cacheWrite, u.cache_write_1h AS cacheWrite1h, u.cost
      ${ATTRIBUTED_USAGE}
      LEFT JOIN account_usage_events e ON e.key = u.key
      WHERE ${MAPPED_USAGE}
        AND (e.key IS NULL OR e.platform <> i.platform OR e.account_id <> i.account_id
          OR e.at <> u.at OR e.model <> u.model
          OR e.input <> u.input OR e.output <> u.output OR e.reasoning IS NOT u.reasoning
          OR e.cache_read <> u.cache_read OR e.cache_write <> u.cache_write
          OR e.cache_write_1h <> u.cache_write_1h OR e.reported_cost IS NOT u.cost)
    `,
      )
      .all(sources, from) as unknown as EventRow[]
    const insert = db.prepare(`
      INSERT INTO account_usage_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        platform = excluded.platform, account_id = excluded.account_id, model = excluded.model,
        at = excluded.at, input = excluded.input, output = excluded.output,
        reasoning = excluded.reasoning, cache_read = excluded.cache_read,
        cache_write = excluded.cache_write, cache_write_1h = excluded.cache_write_1h,
        reported_cost = excluded.reported_cost, actual_usd = excluded.actual_usd, tokens = excluded.tokens
    `)
    const remove = db.prepare('DELETE FROM account_usage_events WHERE key = ?')
    let changed = Boolean(removed.changes)
    for (const row of rows) {
      const cost = publicCost(row)
      if (cost === null) {
        if (remove.run(row.key).changes) changed = true
        continue
      }
      insert.run(
        row.key,
        row.platform,
        row.accountId,
        row.model,
        row.at,
        row.input,
        row.output,
        row.reasoning,
        row.cacheRead,
        row.cacheWrite,
        row.cacheWrite1h,
        row.cost ?? null,
        cost,
        rowTotal(row),
      )
      changed = true
    }
    return changed
  }

  invalidate(): void {
    this.lastIngest = null
  }

  repriceAll(now = Date.now()): void {
    if (this.db) this.refresh(this.db, now, true)
  }

  private repriceEvents(db: DatabaseSync): void {
    const rows = db
      .prepare(
        `
      SELECT key, ${PRICING_COLUMNS}, reported_cost AS cost FROM account_usage_events
    `,
      )
      .all() as unknown as (PriceRow & { key: string })[]
    const update = db.prepare(
      'UPDATE account_usage_events SET actual_usd = ? WHERE key = ? AND actual_usd <> ?',
    )
    const remove = db.prepare('DELETE FROM account_usage_events WHERE key = ?')
    for (const row of rows) {
      const cost = publicCost(row)
      if (cost === null) remove.run(row.key)
      else update.run(cost, row.key, cost)
    }
  }

  private observeWindows(
    db: DatabaseSync,
    cards: CockpitAccountCard[],
    readAt: number,
    now: number,
  ): void {
    const cutoff = now - RETENTION_DAYS * DAY
    const totals = db.prepare(WINDOW_TOTALS)
    const put = db.prepare(`
      INSERT INTO account_window_history
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (platform, account_id, window_id, resets_at) DO UPDATE SET
        email = excluded.email, plan = excluded.plan, window_kind = excluded.window_kind,
        window_start = excluded.window_start, window_end = excluded.window_end,
        max_used_percent = excluded.max_used_percent, actual_usd = excluded.actual_usd,
        estimated_cap_usd = excluded.estimated_cap_usd, tokens = excluded.tokens,
        updated_at = excluded.updated_at, observed_at = excluded.observed_at
      WHERE excluded.max_used_percent > max_used_percent
        OR (? AND excluded.max_used_percent = max_used_percent AND excluded.observed_at >= observed_at)
    `)
    for (const { id, platform, email, plan, quotaUpdatedAt, windows } of cards) {
      const observedAt = quotaUpdatedAt ?? readAt
      for (const win of windows) {
        const period = windowPeriod(win)
        if (!period) continue
        const { kind, minutes } = period
        const end = win.resetsAt ?? observedAt
        const duration = minutes * MINUTE
        const start = end - duration
        if (start < cutoff) continue
        // A rolling window without a known reset shares one history entry per nominal period.
        const reset = win.resetsAt ?? (Math.floor(observedAt / duration) + 1) * duration
        const { actualUsd, tokens } = totals.get(platform, id, start, reset, observedAt) as Totals
        const percent = Math.max(0, Math.min(100, 100 - win.remainingPercent))
        const cap = estimateCap(actualUsd, percent)
        win.cost = {
          actualUsd,
          ...cap,
          pricedTokens: tokens,
          windowStart: start,
          windowMinutes: minutes,
        }
        put.run(
          platform,
          id,
          email,
          plan ?? null,
          win.id,
          kind,
          start,
          reset,
          end,
          percent,
          actualUsd,
          cap.estimatedCapUsd,
          tokens,
          now,
          observedAt,
          quotaUpdatedAt == null ? 0 : 1,
        )
      }
    }
  }

  private repriceWindows(db: DatabaseSync, cutoff: number, from = cutoff): void {
    const windows = db
      .prepare(
        `
      SELECT platform, account_id, window_id, window_start, MIN(observed_at, window_end) AS through,
        resets_at, max_used_percent
      FROM account_window_history
      WHERE window_start >= ? AND observed_at >= ? AND window_end >= ?
    `,
      )
      .all(cutoff, from, from)
    const totals = db.prepare(WINDOW_TOTALS)
    const update = db.prepare(`
      UPDATE account_window_history SET actual_usd = ?, tokens = ?, estimated_cap_usd = ?
      WHERE platform = ? AND account_id = ? AND window_id = ? AND resets_at = ?
    `)
    for (const row of windows) {
      const {
        platform,
        account_id,
        window_id,
        window_start,
        through,
        resets_at,
        max_used_percent,
      } = row
      const { actualUsd, tokens } = totals.get(
        platform!,
        account_id!,
        window_start!,
        resets_at!,
        through!,
      ) as Totals
      const { estimatedCapUsd } = estimateCap(actualUsd, Number(max_used_percent))
      update.run(actualUsd, tokens, estimatedCapUsd, platform!, account_id!, window_id!, resets_at!)
    }
  }

  analytics(params: CockpitAccountsAnalyticsParams, now = Date.now()): CockpitAccountsAnalytics {
    const result = emptyCockpitAnalytics(params, now)
    if (this.closed) return result
    const db = this.connection(now)
    this.refresh(db, now)
    const platform = result.platform === 'all' ? null : result.platform
    const from = Math.floor(now / DAY) * DAY - (result.days - 1) * DAY
    const range = { from, to: now, platform }
    const filter = 'AND (:platform IS NULL OR platform = :platform)'
    const points = new Map(result.daily.map((point) => [point.day, point]))
    const daily = db
      .prepare(
        `
      SELECT strftime('%Y-%m-%d', at / 1000, 'unixepoch') AS day, platform, ${TOTALS}
      FROM account_usage_events WHERE at BETWEEN :from AND :to ${filter}
      GROUP BY day, platform`,
      )
      .all(range) as unknown as (Totals & { day: string; platform: CockpitPlatform })[]
    for (const { day, platform, actualUsd, tokens } of daily) {
      const point = points.get(day)!
      point.actualUsd += actualUsd
      point.tokens += tokens
      point.byPlatform[platform] = actualUsd
      result.totalActualUsd += actualUsd
      result.totalTokens += tokens
    }

    const accounts = new Map<string, CockpitAnalyticsAccountSummary>()
    const account = (identity: Identity): CockpitAnalyticsAccountSummary => {
      const key = accountKey(identity)
      let summary = accounts.get(key)
      if (!summary) {
        summary = {
          platform: identity.platform,
          accountId: identity.accountId,
          email: identity.email,
          plan: identity.plan,
          actualUsd: 0,
          tokens: 0,
          avgFiveHourCapUsd: null,
          fiveHourSamples: 0,
          avgWeeklyCapUsd: null,
          weeklySamples: 0,
          latestFiveHourUsd: null,
          latestWeeklyUsd: null,
        }
        accounts.set(key, summary)
      }
      return summary
    }
    const identities = db
      .prepare(
        `
      SELECT platform, account_id AS accountId, email, plan FROM (
        SELECT *, row_number() OVER (PARTITION BY platform, account_id ORDER BY started_at DESC, id DESC) AS rank
        FROM account_intervals
        WHERE started_at <= :to AND (ended_at IS NULL OR ended_at >= :from) ${filter}
      ) WHERE rank = 1`,
      )
      .all(range) as unknown as Identity[]
    identities.forEach(account)

    const windows = db
      .prepare(
        `
      SELECT platform, account_id AS accountId, email, plan, window_id AS windowId,
        window_kind AS windowKind, window_start AS windowStart, resets_at AS resetsAt,
        max_used_percent AS maxUsedPercent, actual_usd AS actualUsd,
        estimated_cap_usd AS estimatedCapUsd, tokens, updated_at AS updatedAt
      FROM account_window_history WHERE resets_at >= :from AND window_start <= :to ${filter}
      ORDER BY updated_at DESC, resets_at DESC, platform, account_id, window_id
    `,
      )
      .all(range) as unknown as History[]
    let fiveHourTotal = 0
    let fiveHourSamples = 0
    let weeklyTotal = 0
    let weeklySamples = 0
    for (const win of windows) {
      const summary = account(win)
      const cap = win.maxUsedPercent >= 5 ? win.estimatedCapUsd : null
      if (win.windowKind === '5h') {
        summary.latestFiveHourUsd ??= win.actualUsd
        if (cap !== null) {
          summary.avgFiveHourCapUsd = (summary.avgFiveHourCapUsd ?? 0) + cap
          summary.fiveHourSamples++
          fiveHourTotal += cap
          fiveHourSamples++
        }
      } else if (win.windowKind === 'weekly') {
        summary.latestWeeklyUsd ??= win.actualUsd
        if (cap !== null) {
          summary.avgWeeklyCapUsd = (summary.avgWeeklyCapUsd ?? 0) + cap
          summary.weeklySamples++
          weeklyTotal += cap
          weeklySamples++
        }
      }
    }

    const spends = db
      .prepare(
        `
      SELECT platform, account_id AS accountId, ${TOTALS}
      FROM account_usage_events WHERE at BETWEEN :from AND :to ${filter}
      GROUP BY platform, account_id`,
      )
      .all(range) as unknown as (Totals & Pick<Identity, 'platform' | 'accountId'>)[]
    for (const { actualUsd, tokens, ...identity } of spends) {
      const summary = account({ ...identity, email: '', plan: null })
      summary.actualUsd = actualUsd
      summary.tokens = tokens
    }
    for (const summary of accounts.values()) {
      if (summary.avgFiveHourCapUsd !== null) summary.avgFiveHourCapUsd /= summary.fiveHourSamples
      if (summary.avgWeeklyCapUsd !== null) summary.avgWeeklyCapUsd /= summary.weeklySamples
    }
    result.accounts = [...accounts.values()].sort((a, b) => b.actualUsd - a.actualUsd)
    result.avgFiveHourCapUsd = fiveHourSamples ? fiveHourTotal / fiveHourSamples : null
    result.avgWeeklyCapUsd = weeklySamples ? weeklyTotal / weeklySamples : null
    result.recentWindows = windows.slice(0, 60).map(({ plan, ...window }) => (void plan, window))
    return result
  }
}
