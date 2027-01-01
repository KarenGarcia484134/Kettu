// What the usage database stores and what the log readers hand it: one row per request (a log
// message) or per turn and model (Kettu's record), and a cursor per log file read.

import { readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import type { UsagePriceStatus, UsageSource } from '@shared/usage'
import prices from './prices.json'

export type { UsageSource }

/** Every time zone's offset is a multiple of 15 minutes, so a local day is a range of these. */
export const QUARTER_MS = 900_000

export interface UsageRow {
  /** Unique across sources; importing the same request again changes nothing. */
  key: string
  source: UsageSource
  agentId: AgentId
  /** The agent's own session id. */
  sessionId: string | null
  /** The working folder, when known. */
  project: string | null
  /** Normalized with `normalizeModel`; '' when unknown. */
  model: string
  /** ms since the epoch: the request's time, or the turn's end. */
  at: number
  /** Input tokens without the cached part. */
  input: number
  output: number
  /** Only where the agent reports it apart from output. */
  reasoning: number | null
  cacheRead: number
  /** All cache writes; the hour's part is also counted in `cacheWrite1h`. */
  cacheWrite: number
  cacheWrite1h: number
  /** 1 on one row of each of Kettu's turns, else 0. */
  turn: number
  /** 1 on one row of each model of each of Kettu's turns, else 0; as `turn` when left out. */
  modelTurn?: number
  /** Confirmed USD cost reported by the agent's own log; null or omitted to estimate from PRICES. */
  cost?: number | null
  /** True when the reported token counts are unknown or gateway-estimated and excluded from totals. */
  usageUnknown?: boolean
  /** Read from a line a fork copied; the session it was copied from keeps the row. Not stored. */
  copied?: boolean
  /** A backfill may add missing keys but must not replace existing rows. Not stored. */
  insertOnly?: boolean
}

/** One model's part of a running total. */
export type ModelTotal = Pick<
  UsageRow,
  'model' | 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'cacheWrite1h'
>

/**
 * What a session's log says all its requests have used so far, as Claude Code writes it when a
 * process ends. It counts the requests no message is written for, such as the permission checks of
 * auto mode, so the messages before it leave a part unaccounted for.
 */
export interface RunningTotal {
  /** Orders the totals of one session: the offset of its line. */
  seq: number
  /** The last message before it. */
  at: number
  /** The first message after it, once there is one: whatever came before is in this total. */
  until: number | null
  /** When the counting began, as the log says; null when it does not. */
  start: number | null
  /**
   * May hold what another session used, as after a fork or a session continued in the same
   * process, so it is only where the next one starts from.
   */
  base: boolean
  models: ModelTotal[]
}

/** The running totals one read of a session's log found. */
export interface SessionTotals {
  sessionId: string
  agentId: AgentId
  project: string | null
  /** The log was read from its start, so these replace the ones stored before. */
  whole: boolean
  /** The first message of this read, which closes a total an earlier read left open. */
  next: number | null
  totals: RunningTotal[]
}

/** How far a log file, or a reader's database, has been read. */
export interface FileCursor {
  /** The file's path, or a name that survives the file moving (Codex rollouts). */
  id: string
  agentId: AgentId
  size: number
  mtimeNs: bigint
  /** Bytes of complete lines read. */
  offset: number
  /** 32 bits of a hash of the 4 KB before `offset`; null at offset 0. */
  tail: number | null
  /** A reader's own state, such as Codex's running totals. */
  state: string | null
}

/** What a reader is given for one scan. Everything it writes goes through `commit`. */
export interface ScanContext {
  /** The environment the agents run with, so CLAUDE_CONFIG_DIR and the like are honored. */
  readonly env: Readonly<Record<string, string | undefined>>
  readonly home: string
  readonly platform: Platform
  readonly signal: AbortSignal
  /** Optional user-configured custom log directories or files to scan alongside default paths. */
  readonly extraPaths?: readonly string[]
  /** Canonical or raw paths owned by sibling instances of the same harness, skipped by auto-discovery. */
  readonly excludePaths?: readonly string[]
  /** Log folders of the harness that shares this one's format, whose files are split by owner. */
  readonly peerPaths?: readonly string[]
  cursor(id: string): FileCursor | null
  /** Stores a file's new rows, its running totals and its cursor in one transaction. */
  commit(rows: UsageRow[], cursor: FileCursor, totals?: SessionTotals): void
  /** Announces how much this scan will read, once the files are listed. */
  plan(files: number, bytes: number): void
  /** Reports a file done, with the bytes it accounted for in `plan`. */
  done(bytes: number): void
  log(level: 'info' | 'warn' | 'error', message: string): void
}

export interface LogReader {
  readonly agentId: AgentId
  /** The folders or files it reads, for Settings. */
  locations(
    env: ScanContext['env'],
    home: string,
    platform?: Platform,
    extraPaths?: readonly string[],
    excludePaths?: readonly string[],
  ): string[]
  /** Reads what changed since the cursors; resolves false when the agent's logs were not found. */
  scan(context: ScanContext): Promise<boolean>
  /** Creates an independent reader bound to an added instance of this harness. */
  forAgent?(agentId: AgentId): LogReader
  /** The keys of the rows it stores from a file, for a harness whose files can change owner. */
  rowKeys?(file: string, signal: AbortSignal): Promise<string[]>
}

/** A row's total, counting reasoning only where it is reported apart from output. */
export function rowTotal(
  row: Pick<UsageRow, 'input' | 'output' | 'reasoning' | 'cacheRead' | 'cacheWrite'>,
): number {
  return row.input + row.output + (row.reasoning ?? 0) + row.cacheRead + row.cacheWrite
}

const EFFORTS = new Set([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'x-high',
  'extra-high',
  'max',
  'persistent',
  'none',
  'off',
])

const TRAILING_TAG =
  /(?:\s*\[[^\]]*\]|\s*\((?:extra-high|x-high|minimal|low|medium|high|xhigh|max|persistent|thinking|tiered|none|off)\))$/

/**
 * `gemini-4-helium` is the name some agents log for `gemini-helium`, the one the price list has.
 * Only effort and routing suffixes may follow, so a model with an entry of its own, such as
 * `gemini-4-helium-eap`, keeps its name.
 */
const HELIUM_ALIAS =
  /^gemini-4-helium(?=(?:[-:](?:extra-high|x-high|minimal|low|medium|high|xhigh|max|persistent|thinking|tiered|none|off))*$)/

/** The one name a stored model counts under, for rows written before its aliases were merged. */
export function canonicalModel(model: string): string {
  return model.replace(HELIUM_ALIAS, 'gemini-helium')
}

/**
 * One name per model across agents: lower-cased, without a provider prefix (`openai/`), a
 * reasoning effort (`/high`, `(persistent)`), a context tag (`[1m]`) or a date suffix
 * (`-20250929`, `-2026-03-05`), and with aliases merged.
 */
export function normalizeModel(name: string | null | undefined): string {
  let model = (name ?? '').trim().toLowerCase()
  for (let i = 0; i < 3; i++) {
    const next = model.replace(TRAILING_TAG, '').trim()
    if (next === model) break
    model = next
  }
  const parts = model.split('/').filter(Boolean)
  if (parts.length > 1 && EFFORTS.has(parts[parts.length - 1]!)) parts.pop()
  model = parts[parts.length - 1] ?? ''
  return canonicalModel(model.replace(/-\d{8}$/, '').replace(/-\d{4}-\d{2}-\d{2}$/, ''))
}

/** One model's prices, in dollars per token. */
export interface ModelPrice {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** The hour's cache writes, where LiteLLM prices them apart. */
  cacheWrite1h?: number
}

/** Chat model prices keyed by `normalizeModel`. */
export interface PriceList {
  /** The date the snapshot was taken. */
  asOf: string
  models: Record<string, ModelPrice>
}

const VERSION_SEPARATOR = /(?<=\d)[.-](?=\d)/g

function bundledPrices(): PriceList['models'] {
  const models = Object.assign(Object.create(null), prices.models) as PriceList['models']
  const hourRates = new Map<string, number>()
  for (const [model, { cacheWrite1h }] of Object.entries(models)) {
    if (cacheWrite1h !== undefined) {
      hourRates.set(model.replace(VERSION_SEPARATOR, '-'), cacheWrite1h)
    }
  }
  for (const [model, price] of Object.entries(models)) {
    const cacheWrite1h = hourRates.get(model.replace(VERSION_SEPARATOR, '-'))
    if (price.cacheWrite1h === undefined && cacheWrite1h !== undefined) {
      models[model] = { ...price, cacheWrite1h }
    }
  }
  return models
}

export type AppliedPrices = PriceList & Pick<UsagePriceStatus, 'source' | 'syncedAt'>

export const BUNDLED_PRICES: AppliedPrices = {
  asOf: prices.asOf,
  models: bundledPrices(),
  source: 'bundled',
  syncedAt: null,
}
export const PRICES: AppliedPrices = { ...BUNDLED_PRICES }

export const PRICE_FILE = 'model-prices-v1.json'
export const MAX_PRICE_FILE_SIZE = 20 * 1024 * 1024

const OFFICIAL_PROVIDERS = [
  'openai',
  'google',
  'anthropic',
  'xai',
  'deepseek',
  'moonshotai',
  'zhipuai',
  'minimax',
  'google-vertex',
  'google-vertex-anthropic',
]

export interface ExternalRate {
  input: number
  output: number
  cache_read?: number
  cache_write?: number
}

export interface PriceSnapshot {
  schema: 1
  status: { lastSuccess: string; etag?: string }
  models: { providerID: string; id: string; rate: ExternalRate }[]
}

export function isExternalRate(value: unknown): value is ExternalRate {
  const rate = value as Partial<ExternalRate> | null | undefined
  const valid = (rate: unknown): rate is number =>
    typeof rate === 'number' && Number.isFinite(rate) && rate >= 0
  return (
    valid(rate?.input) &&
    valid(rate?.output) &&
    (rate.cache_read === undefined || valid(rate.cache_read)) &&
    (rate.cache_write === undefined || valid(rate.cache_write))
  )
}

// eslint-disable-next-line no-control-regex
const ASCII_CONTROL = /[\x00-\x1f\x7f]/

export function parsePriceSnapshot(value: unknown, source: 'synced' | 'quosparr'): AppliedPrices {
  const snapshot = value as Partial<PriceSnapshot> | null
  const lastSuccess = snapshot?.status?.lastSuccess
  if (
    snapshot?.schema !== 1 ||
    !Array.isArray(snapshot.models) ||
    typeof lastSuccess !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(lastSuccess) ||
    !Number.isFinite(Date.parse(lastSuccess))
  ) {
    throw new Error('Invalid model price snapshot')
  }

  const models = Object.assign(Object.create(null) as PriceList['models'], BUNDLED_PRICES.models)
  const canonical = (model: string): string =>
    model.replace(/@default$/, '').replace(VERSION_SEPARATOR, '-')
  const bundledAliases = new Map<string, string[]>()
  for (const model of Object.keys(models)) {
    const key = canonical(model)
    const aliases = bundledAliases.get(key)
    if (aliases) aliases.push(model)
    else bundledAliases.set(key, [model])
  }
  const external = new Map<string, { rank: number; rate: ExternalRate; names: Set<string> }>()
  for (const entry of snapshot.models) {
    if (
      typeof entry?.providerID !== 'string' ||
      !entry.providerID ||
      typeof entry.id !== 'string' ||
      ASCII_CONTROL.test(entry.id)
    ) {
      continue
    }
    const model = normalizeModel(entry.id.trim().replace(/@default$/i, ''))
    if (!model || !isExternalRate(entry.rate)) continue
    const key = canonical(model)
    const official = OFFICIAL_PROVIDERS.indexOf(entry.providerID)
    const rank = official === -1 ? OFFICIAL_PROVIDERS.length : official
    const group = external.get(key)
    if (group) group.names.add(model)
    if (!group || rank < group.rank) {
      external.set(key, { rank, rate: entry.rate, names: group?.names ?? new Set([model]) })
    }
  }
  if (external.size === 0 && (source === 'synced' || snapshot.models.length > 0)) {
    throw new Error('The model price snapshot has no valid model rates')
  }
  for (const [key, { rank, rate, names }] of external) {
    const aliases = bundledAliases.get(key) ?? []
    const existing = models[key] ?? (aliases.length ? models[aliases[0]!] : undefined)
    if (rank === OFFICIAL_PROVIDERS.length && existing) {
      for (const name of names) models[name] ??= existing
      continue
    }
    const { input, output, cache_read, cache_write } = rate
    const cacheWrite1h =
      existing?.cacheWrite1h ??
      aliases.map((name) => models[name]?.cacheWrite1h).find((cost) => cost !== undefined)
    const price = {
      ...existing,
      input: input / 1_000_000,
      output: output / 1_000_000,
      cacheRead: cache_read === undefined ? (existing?.cacheRead ?? 0) : cache_read / 1_000_000,
      cacheWrite: cache_write === undefined ? (existing?.cacheWrite ?? 0) : cache_write / 1_000_000,
      ...(cacheWrite1h === undefined ? {} : { cacheWrite1h }),
    }
    models[key] = price
    for (const name of aliases) models[name] = price
    for (const name of names) models[name] = price
  }
  return { asOf: lastSuccess.slice(0, 10), models, source, syncedAt: Date.parse(lastSuccess) }
}

/** Keeps the parsed copy of each file until it changes or is removed. */
export class PriceFiles {
  private readonly cached = new Map<string, { stamp: string; prices?: AppliedPrices }>()

  constructor(private readonly stateDir: string) {}

  read(homeDir = os.homedir(), warn?: (error: unknown) => void): AppliedPrices {
    const synced = this.readFile(path.join(this.stateDir, PRICE_FILE), 'synced', warn)
    const quosparr = this.readFile(path.join(homeDir, '.quosparr', PRICE_FILE), 'quosparr', warn)
    if (!synced) return quosparr ?? BUNDLED_PRICES
    return quosparr && quosparr.syncedAt! > synced.syncedAt! ? quosparr : synced
  }

  private readFile(
    file: string,
    source: 'synced' | 'quosparr',
    warn?: (error: unknown) => void,
  ): AppliedPrices | undefined {
    const cached = this.cached.get(file)
    try {
      const stat = statSync(file, { throwIfNoEntry: false })
      if (!stat) {
        this.cached.delete(file)
        return undefined
      }
      const stamp = `${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}:${stat.size}`
      if (cached?.stamp === stamp) return cached.prices
      this.cached.set(file, { stamp, prices: cached?.prices })
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PRICE_FILE_SIZE) {
        throw new Error('Model prices must be a nonempty regular file up to 20 MiB')
      }
      const prices = parsePriceSnapshot(JSON.parse(readFileSync(file, 'utf8')), source)
      this.cached.set(file, { stamp, prices })
      return prices
    } catch (error) {
      warn?.(error)
      return cached?.prices
    }
  }
}

export function commitPrices(next: AppliedPrices): void {
  Object.assign(PRICES, next)
}

export function samePriceRates(a: PriceList['models'], b: PriceList['models']): boolean {
  if (a === b) return true
  const models = Object.keys(a)
  return (
    models.length === Object.keys(b).length &&
    models.every((model) => {
      if (!Object.hasOwn(b, model)) return false
      const left = a[model]!
      const right = b[model]!
      return (
        left.input === right.input &&
        left.output === right.output &&
        left.cacheRead === right.cacheRead &&
        left.cacheWrite === right.cacheWrite &&
        (left.cacheWrite1h ?? left.cacheWrite) === (right.cacheWrite1h ?? right.cacheWrite)
      )
    })
  )
}

export function getPriceStatus(): UsagePriceStatus {
  const { asOf, models, source, syncedAt } = PRICES
  return { asOf, modelCount: Object.keys(models).length, source, syncedAt }
}

const TRAILING_VARIANT =
  /(?:[-:](?:extra-high|x-high|minimal|low|medium|high|xhigh|max|persistent|thinking|tiered|fast|none|off)|-[a-z]|-\d{8}|-\d{4}-\d{2}-\d{2})$/

function lookupPrice(candidate: string, models: PriceList['models']): ModelPrice | null {
  if (!candidate) return null
  if (Object.hasOwn(models, candidate)) return models[candidate]!
  const dotted = candidate.replace(/(?<=\d)-(?=\d)/g, '.')
  if (dotted !== candidate && Object.hasOwn(models, dotted)) return models[dotted]!
  const dashed = candidate.replace(/(?<=\d)\.(?=\d)/g, '-')
  if (dashed !== candidate && Object.hasOwn(models, dashed)) return models[dashed]!
  return null
}

/**
 * Finds the public API pricing for a model name: tries exact match, normalizes provider/tag
 * wrappers, matches hyphen/dot version spelling, strips trailing reasoning effort / thinking /
 * routing / date suffixes, and finally falls back to `-preview`.
 * Returns null for any model not listed in `models`.
 */
export function priceFor(model: string, models = PRICES.models): ModelPrice | null {
  if (!model) return null
  if (Object.hasOwn(models, model)) return models[model]!

  const normalized = normalizeModel(model)
  const direct = lookupPrice(normalized, models)
  if (direct) return direct

  // Strip trailing reasoning effort, thinking, routing, or date suffixes (e.g. -persistent, -high, -n).
  let base = normalized
  for (let i = 0; i < 4; i++) {
    const next = base.replace(TRAILING_VARIANT, '')
    if (next === base) break
    base = next
    const matched = lookupPrice(base, models)
    if (matched) return matched
  }

  return lookupPrice(`${base}-preview`, models)
}

/**
 * Estimates a single usage row's USD cost using reported log cost when present, otherwise API list
 * prices from `PRICES`. Returns null when the model is unpriced (never fabricates $0.00).
 */
export function estimateRowCost(
  row: Pick<
    UsageRow,
    | 'model'
    | 'input'
    | 'output'
    | 'reasoning'
    | 'cacheRead'
    | 'cacheWrite'
    | 'cacheWrite1h'
    | 'cost'
  >,
): { costUsd: number | null; fromPriceList: boolean } {
  if (typeof row.cost === 'number' && Number.isFinite(row.cost) && row.cost >= 0) {
    return { costUsd: row.cost, fromPriceList: false }
  }
  const price = priceFor(row.model)
  if (!price) return { costUsd: null, fromPriceList: false }
  const reasoning = row.reasoning ?? 0
  const write1h = Math.min(Math.max(0, row.cacheWrite1h), Math.max(0, row.cacheWrite))
  const write5m = Math.max(0, row.cacheWrite - write1h)
  const hourPrice = price.cacheWrite1h ?? price.cacheWrite
  const cost =
    row.input * price.input +
    (row.output + reasoning) * price.output +
    row.cacheRead * price.cacheRead +
    write5m * price.cacheWrite +
    write1h * hourPrice
  return Number.isFinite(cost) && cost >= 0
    ? { costUsd: cost, fromPriceList: true }
    : { costUsd: null, fromPriceList: false }
}
