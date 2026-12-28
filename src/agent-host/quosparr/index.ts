import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { PlanLimit } from '@shared/agent-host'
import type {
  QuosparrCostReport,
  QuosparrCostRow,
  QuosparrCostTotals,
  QuosparrProvider,
  QuosparrReadParams,
  QuosparrReadResult,
  QuosparrSnapshot,
} from '@shared/quosparr'
import { watchUntilGone } from '../watch-until-gone'

const SNAPSHOT_FILE = 'widget-snapshot.json'
const COST_FILE = 'api-equivalent-cost.json'
const STALE_MS = 60 * 60_000
const REFRESH_MS = 2500
const REFRESH_POLL_MS = 250
const WATCH_DEBOUNCE_MS = 500
// eslint-disable-next-line kettu/child-env -- local macOS pgrep/open only
const run = promisify(execFile)

type FileProvider = Omit<QuosparrProvider, 'quota' | 'dailyTokens'> & {
  quota: QuosparrProvider['quota'] | null
  dailyTokens: QuosparrProvider['dailyTokens'] | null
}
type FileSnapshot = Omit<QuosparrSnapshot, 'providers'> & { providers: FileProvider[] }
type CostRows = 'dailyRows' | 'modelRows' | 'clientRows'
type FileCost = Omit<QuosparrCostReport, CostRows> & Record<CostRows, QuosparrCostRow[] | null>

function quosparrDirectory(homeDir = os.homedir()): string {
  return path.join(homeDir, '.quosparr')
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch {
    return null
  }
}

async function readQuosparrSnapshot(quosparrDir: string): Promise<QuosparrSnapshot | null> {
  const snapshot = await readJson<FileSnapshot>(path.join(quosparrDir, SNAPSHOT_FILE))
  if (!Array.isArray(snapshot?.providers)) return null
  const { generatedAt, schemaVersion, providers, resetToday } = snapshot
  try {
    return {
      generatedAt,
      schemaVersion,
      providers: providers.map((provider) => ({
        provider: provider.provider,
        availability: provider.availability,
        plan: provider.plan,
        updatedAt: provider.updatedAt,
        quota: (provider.quota ?? []).map((quota) => ({
          title: quota.title,
          windowMinutes: quota.windowMinutes,
          source: quota.source,
          usedPercent: quota.usedPercent,
          remainingPercent: quota.remainingPercent,
          resetsAt: quota.resetsAt,
          valueText: quota.valueText,
        })),
        balanceUSD: provider.balanceUSD,
        balanceText: provider.balanceText,
        apiEquivalentCostUSD: provider.apiEquivalentCostUSD,
        apiEquivalentCostPartial: provider.apiEquivalentCostPartial,
        tokenSource: provider.tokenSource,
        dailyTokens: (provider.dailyTokens ?? []).map(({ date, tokens }) => ({ date, tokens })),
        resetCredits:
          provider.resetCredits == null
            ? provider.resetCredits
            : {
                availableCount: provider.resetCredits.availableCount,
                expiringCount: provider.resetCredits.expiringCount,
              },
      })),
      resetToday:
        resetToday == null
          ? resetToday
          : {
              state: resetToday.state,
              fetchedAt: resetToday.fetchedAt,
              lastSuccessfulCheckAt: resetToday.lastSuccessfulCheckAt,
              timeline: resetToday.timeline?.map(({ effectiveAt, state, reason }) => ({
                effectiveAt,
                state,
                reason,
              })),
            },
    }
  } catch {
    return null
  }
}

function costTotals(totals: QuosparrCostTotals): QuosparrCostTotals {
  const result = {
    totalTokens: totals.totalTokens,
    uncachedInputTokens: totals.uncachedInputTokens,
    cachedInputTokens: totals.cachedInputTokens,
    outputTokens: totals.outputTokens,
    turns: totals.turns,
    threads: totals.threads,
  }
  if (!Object.values(result).every(Number.isFinite)) throw new Error('Invalid Quosparr cost totals')
  return result
}

function costRow(row: QuosparrCostRow): QuosparrCostRow {
  const { name, date, totals, estimatedUSD, unpricedTokens } = row
  if ((name != null && typeof name !== 'string') || (date != null && typeof date !== 'string')) {
    throw new Error('Invalid Quosparr cost row')
  }
  return { name, date, totals: costTotals(totals), estimatedUSD, unpricedTokens }
}

async function readCost(quosparrDir: string): Promise<QuosparrCostReport | null> {
  const cost = await readJson<FileCost>(path.join(quosparrDir, COST_FILE))
  if (!cost) return null
  const dailyRows = cost.dailyRows ?? []
  const modelRows = cost.modelRows ?? []
  const clientRows = cost.clientRows ?? []
  if (!Array.isArray(dailyRows) || !Array.isArray(modelRows) || !Array.isArray(clientRows)) {
    return null
  }
  try {
    return {
      source: cost.source,
      confidence: cost.confidence,
      window: cost.window
        ? { start: cost.window.start, duration: cost.window.duration }
        : undefined,
      estimatedUSD: cost.estimatedUSD,
      unpricedTokens: cost.unpricedTokens,
      totals: costTotals(cost.totals),
      dailyRows: dailyRows
        .map(costRow)
        .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''))
        .slice(0, 30),
      modelRows: modelRows.slice(0, 20).map(costRow),
      clientRows: clientRows.slice(0, 20).map(costRow),
      calculatedAt: cost.calculatedAt,
    }
  } catch {
    return null
  }
}

async function canRefreshQuosparr(): Promise<boolean> {
  return (
    process.platform === 'darwin' &&
    (await run('pgrep', ['-x', 'Quosparr'], { timeout: REFRESH_MS }).then(
      () => true,
      () => false,
    ))
  )
}

async function refreshSnapshot(
  snapshotFile: string,
  scope: NonNullable<QuosparrReadParams['provider']> | 'both',
): Promise<boolean> {
  const readTimestamp = async (): Promise<number> => {
    const snapshot = await readJson<FileSnapshot>(snapshotFile)
    const providers = Array.isArray(snapshot?.providers) ? snapshot.providers : []
    if (scope === 'both') {
      let latest = -Infinity
      for (const provider of providers) {
        const updatedAt = provider?.updatedAt
        const time = typeof updatedAt === 'string' ? Date.parse(updatedAt) : NaN
        if (Number.isFinite(time)) latest = Math.max(latest, time)
      }
      if (latest !== -Infinity) return latest
    }
    const timestamp =
      scope === 'both'
        ? snapshot?.generatedAt
        : providers.find((provider) => provider?.provider === scope)?.updatedAt
    const time = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN
    return Number.isFinite(time) ? time : -Infinity
  }
  const before = await readTimestamp()
  try {
    await run('open', ['-g', `quosparr://widget?provider=${scope}&section=overview`], {
      timeout: REFRESH_MS,
    })
  } catch {
    return false
  }
  const deadline = performance.now() + REFRESH_MS
  let remaining = REFRESH_MS
  while (remaining > 0) {
    await delay(Math.min(REFRESH_POLL_MS, remaining))
    if ((await readTimestamp()) > before) return true
    remaining = deadline - performance.now()
  }
  return false
}

export async function readQuosparr(
  params: QuosparrReadParams,
  quosparrDir = quosparrDirectory(),
  onSnapshot?: (snapshot: QuosparrSnapshot | null, refreshed: boolean) => void,
): Promise<QuosparrReadResult> {
  const canRefreshApp = await canRefreshQuosparr()
  const refreshed =
    params.refresh === true &&
    canRefreshApp &&
    (await refreshSnapshot(path.join(quosparrDir, SNAPSHOT_FILE), params.provider ?? 'both'))
  const [snapshot, cost] = await Promise.all([
    readQuosparrSnapshot(quosparrDir).then((snapshot) => {
      onSnapshot?.(snapshot, refreshed)
      return snapshot
    }),
    readCost(quosparrDir),
  ])
  const readAt = Date.now()
  const generatedAt = Date.parse(snapshot?.generatedAt ?? '')
  const stale = !Number.isFinite(generatedAt) || readAt - generatedAt > STALE_MS
  return { snapshot, cost, stale, canRefreshApp, refreshed, readAt }
}

const slug = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '')

export function quosparrAntigravityLimits(snapshot: QuosparrSnapshot | null): {
  limits: PlanLimit[]
  plan: string | null
} {
  const provider = snapshot?.providers.find(
    (provider) => provider.provider === 'gemini' && provider.availability === 'available',
  )
  if (!provider) return { limits: [], plan: null }
  const updatedAt = Date.parse(provider.updatedAt ?? snapshot?.generatedAt ?? '')
  const observedAt = Number.isFinite(updatedAt) ? updatedAt : Date.now()
  const limits: PlanLimit[] = []
  for (const q of provider.quota) {
    if (typeof q.title !== 'string') continue
    if (q.valueText !== undefined || !Number.isFinite(q.usedPercent)) continue
    const dot = q.title.indexOf('·')
    const scope = dot >= 0 ? q.title.slice(0, dot).trim() : ''
    const title = q.title.slice(dot + 1).trim()
    let prefix = slug(title) || 'usage'
    let label = title
    if (q.windowMinutes === 300 || /5\s*小时|5[\s-]*h/i.test(title)) {
      prefix = 'five_hour'
      label = '5-hour'
    } else if (q.windowMinutes === 10080 || /每周|每週|weekly|7[\s-]*day/i.test(title)) {
      prefix = 'seven_day'
      label = 'Weekly'
    }
    const usedPercent = Math.min(100, Math.max(0, Math.round(q.usedPercent)))
    const resetsAt = Date.parse(q.resetsAt ?? '')
    limits.push({
      window: scope ? `${prefix}_${slug(scope)}` : prefix,
      label: scope ? `${label} · ${scope}` : label,
      ...(scope ? { models: [scope] } : {}),
      usedPercent,
      resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
      state: usedPercent >= 100 ? 'reached' : usedPercent >= 80 ? 'warning' : 'ok',
      observedAt,
    })
  }
  return { limits, plan: provider.plan ?? null }
}

export function watchQuosparrSnapshot(quosparrDir: string, onChange: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const watcher = watchUntilGone(quosparrDir, { persistent: false }, (_event, filename) => {
      if (filename !== SNAPSHOT_FILE) return
      clearTimeout(timer)
      timer = setTimeout(onChange, WATCH_DEBOUNCE_MS)
    })
    const dispose = (): void => {
      clearTimeout(timer)
      watcher.close()
    }
    watcher.on('error', dispose)
    return dispose
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return () => {}
  }
}

export class Quosparr {
  private readonly dir: string
  private unwatch?: () => void
  private stopped = false
  private lastSyncedAt = -Infinity
  private geminiInvalidatedAt: number | null = null

  constructor(
    homeDir: string | undefined,
    private readonly setLimits: (limits: PlanLimit[], plan: string | null) => void,
    private readonly log: (level: 'warn', message: string) => void,
  ) {
    this.dir = quosparrDirectory(homeDir)
  }

  start(): void {
    const log = (error: unknown): void =>
      this.log('warn', `Quosparr snapshot: ${(error as Error).message}`)
    const sync = (): void => {
      void this.readLimits(false).catch(log)
    }
    try {
      this.unwatch = watchQuosparrSnapshot(this.dir, sync)
    } catch (error) {
      log(error)
    }
    sync()
  }

  read(params: QuosparrReadParams): Promise<QuosparrReadResult> {
    const invalidatedAt = this.geminiInvalidatedAt
    return readQuosparr(params, this.dir, (snapshot, refreshed) => {
      this.syncLimits(
        snapshot,
        params.provider === 'gemini' && refreshed && invalidatedAt === this.geminiInvalidatedAt,
      )
    })
  }

  async readLimits(refresh: boolean): Promise<void> {
    const invalidatedAt = this.geminiInvalidatedAt
    const refreshed =
      refresh &&
      (await canRefreshQuosparr()) &&
      (await refreshSnapshot(path.join(this.dir, SNAPSHOT_FILE), 'gemini'))
    const snapshot = await readQuosparrSnapshot(this.dir)
    this.syncLimits(snapshot, refreshed && invalidatedAt === this.geminiInvalidatedAt)
  }

  invalidateGemini(): void {
    this.geminiInvalidatedAt = Math.max(
      this.lastSyncedAt,
      this.geminiInvalidatedAt ?? -Infinity,
      Date.now(),
    )
  }

  private syncLimits(snapshot: QuosparrSnapshot | null, geminiRefreshed: boolean): void {
    if (this.stopped) return
    const gemini = snapshot?.providers.find((provider) => provider.provider === 'gemini')
    const geminiUpdatedAt = Date.parse(gemini?.updatedAt ?? '')
    if (snapshot && this.geminiInvalidatedAt !== null) {
      if (!geminiRefreshed && !(geminiUpdatedAt > this.geminiInvalidatedAt)) return
      this.geminiInvalidatedAt = null
      this.lastSyncedAt = -Infinity
    }
    const updatedAt = Date.parse(gemini?.updatedAt ?? snapshot?.generatedAt ?? '')
    const syncedAt = Number.isFinite(updatedAt) ? updatedAt : -Infinity
    if (snapshot === null || (syncedAt !== -Infinity && Date.now() - syncedAt > STALE_MS)) {
      this.setLimits([], null)
      this.lastSyncedAt = -Infinity
      return
    }
    if (syncedAt < this.lastSyncedAt) return
    const { limits, plan } = quosparrAntigravityLimits(snapshot)
    this.setLimits(limits, plan)
    this.lastSyncedAt = syncedAt
  }

  stop(): void {
    this.stopped = true
    this.unwatch?.()
  }
}
