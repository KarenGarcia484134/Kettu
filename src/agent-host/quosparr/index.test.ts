import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { limitsForModel, windowParts } from '@shared/plan-limits'
import type {
  QuosparrCostTotals,
  QuosparrProvider,
  QuosparrQuotaWindow,
  QuosparrSnapshot,
} from '@shared/quosparr'
import type { ConfigOption } from '@shared/thread'
import { Quosparr, quosparrAntigravityLimits, readQuosparr, watchQuosparrSnapshot } from './index'

const watch = vi.hoisted(() => vi.fn())
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, watch }
})

const SNAPSHOT = 'widget-snapshot.json'
const COST = 'api-equivalent-cost.json'
const totals: QuosparrCostTotals = {
  totalTokens: 100,
  uncachedInputTokens: 40,
  cachedInputTokens: 50,
  outputTokens: 10,
  turns: 1,
  threads: 1,
}

function snapshot(provider: Partial<QuosparrProvider> = {}): QuosparrSnapshot {
  return {
    generatedAt: new Date().toISOString(),
    schemaVersion: 1,
    providers: [
      {
        provider: 'gemini',
        availability: 'available',
        plan: 'Google AI Pro',
        quota: [],
        dailyTokens: [{ date: '2026-11-30', tokens: 100 }],
        ...provider,
      },
    ],
  }
}

describe('Quosparr files', () => {
  let dir: string
  const write = (name: string, value: unknown) =>
    writeFile(path.join(dir, name), JSON.stringify(value))
  const read = () => readQuosparr({}, dir)

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-quosparr-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('reads the snapshot and cost, keeping the latest days and top ranked rows', async () => {
    const data = snapshot({ apiEquivalentCostUSD: '0.02' })
    const dailyRows = Array.from({ length: 32 }, (_, i) => ({
      date: new Date(Date.UTC(2026, 9, i + 1)).toISOString().slice(0, 10),
      totals,
    }))
    const ranked = Array.from({ length: 22 }, (_, i) => ({ name: `row-${i}`, totals }))
    const cost = {
      estimatedUSD: '0.02',
      totals,
      dailyRows,
      modelRows: ranked,
      clientRows: ranked,
    }
    await Promise.all([write(SNAPSHOT, data), write(COST, cost)])

    expect(await read()).toMatchObject({
      snapshot: data,
      cost: {
        ...cost,
        dailyRows: dailyRows.slice().reverse().slice(0, 30),
        modelRows: ranked.slice(0, 20),
        clientRows: ranked.slice(0, 20),
      },
      stale: false,
      refreshed: false,
      readAt: expect.any(Number),
    })
  })

  it('returns only declared snapshot and cost fields', async () => {
    const data = snapshot()
    const provider = data.providers[0]!
    const localPath = '/private/quosparr/data'
    const row = { date: '2026-11-30', totals }
    const cost = { totals, dailyRows: [row], modelRows: [], clientRows: [] }
    await Promise.all([
      write(SNAPSHOT, {
        ...data,
        localPath,
        providers: [
          {
            ...provider,
            localPath,
            dailyTokens: provider.dailyTokens.map((day) => ({ ...day, localPath })),
          },
        ],
      }),
      write(COST, {
        ...cost,
        localPath,
        totals: { ...totals, localPath },
        dailyRows: [{ ...row, localPath }],
        projectRows: [{ name: localPath, totals }],
      }),
    ])

    const result = await read()
    expect(result.snapshot).toEqual(data)
    expect(result.cost).toEqual(cost)
  })

  it.each([
    { dailyRows: {} },
    { dailyRows: [{ date: 123, totals }] },
    { modelRows: 'invalid' },
    { clientRows: {} },
    { totals: {} },
  ])('keeps the snapshot when the cost shape is invalid (%j)', async (invalid) => {
    const data = snapshot()
    await Promise.all([write(SNAPSHOT, data), write(COST, { totals, ...invalid })])
    expect(await read()).toMatchObject({ snapshot: data, cost: null })
  })

  it('returns null for missing files', async () => {
    expect(await read()).toMatchObject({
      snapshot: null,
      cost: null,
      stale: true,
      refreshed: false,
    })
  })

  it('treats malformed JSON in either file independently', async () => {
    const data = snapshot()
    const cost = { totals, dailyRows: [], modelRows: [], clientRows: [] }
    await Promise.all([write(SNAPSHOT, data), writeFile(path.join(dir, COST), '{')])
    expect(await read()).toMatchObject({ snapshot: data, cost: null, stale: false })
    await Promise.all([writeFile(path.join(dir, SNAPSHOT), '{'), write(COST, cost)])
    expect(await read()).toMatchObject({ snapshot: null, cost, stale: true })
  })

  it('normalizes nullable Go slices', async () => {
    const data = snapshot()
    const provider = data.providers[0]!
    await Promise.all([
      write(SNAPSHOT, { ...data, providers: [{ ...provider, quota: null, dailyTokens: null }] }),
      write(COST, {
        totals,
        dailyRows: null,
        modelRows: null,
        clientRows: null,
      }),
    ])
    expect(await read()).toMatchObject({
      snapshot: { providers: [{ ...provider, quota: [], dailyTokens: [] }] },
      cost: { totals, dailyRows: [], modelRows: [], clientRows: [] },
    })
  })

  it.each([undefined, 'invalid', new Date(Date.now() - 61 * 60_000).toISOString()])(
    'marks generation time %s stale',
    async (generatedAt) => {
      await write(SNAPSHOT, { ...snapshot(), generatedAt })
      expect(await read()).toMatchObject({ stale: true })
    },
  )

  it('debounces snapshot replacements and ignores other file changes', () => {
    vi.useFakeTimers()
    try {
      const close = vi.fn()
      const watcher = Object.assign(new EventEmitter(), { close })
      watch.mockReturnValueOnce(watcher)
      const changed = vi.fn()
      const dispose = watchQuosparrSnapshot(dir, changed)
      const onFile = watch.mock.lastCall![2] as (event: string, filename: string) => void

      onFile('change', COST)
      vi.advanceTimersByTime(500)
      expect(changed).not.toHaveBeenCalled()

      onFile('rename', SNAPSHOT)
      vi.advanceTimersByTime(250)
      onFile('change', SNAPSHOT)
      vi.advanceTimersByTime(499)
      expect(changed).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(changed).toHaveBeenCalledTimes(1)

      onFile('change', SNAPSHOT)
      dispose()
      vi.advanceTimersByTime(500)
      expect(close).toHaveBeenCalledOnce()
      expect(changed).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('can be disposed when Quosparr has yet to create its folder', () => {
    watch.mockImplementationOnce(() => {
      throw Object.assign(new Error('Missing Quosparr directory'), { code: 'ENOENT' })
    })
    expect(() => watchQuosparrSnapshot(path.join(dir, '.quosparr'), vi.fn())()).not.toThrow()
  })
})

describe('Antigravity plan limits', () => {
  const window = (
    title: string,
    usedPercent: number,
    fields?: Partial<QuosparrQuotaWindow>,
  ): QuosparrQuotaWindow => ({
    title,
    source: 'standard',
    usedPercent,
    remainingPercent: 100 - usedPercent,
    ...fields,
  })

  it('maps model groups to native windows and filters them by the selected model', () => {
    const updatedAt = '2026-11-30T08:00:00Z'
    const resetsAt = '2026-11-30T13:00:00Z'
    const data = snapshot({
      updatedAt,
      quota: [
        window('Gemini · 5小时', 79.6, { resetsAt }),
        window('Gemini · 每週', 43.4, { windowMinutes: 10080, resetsAt: 'invalid' }),
        window('Claude · 5h', 105, { source: 'modelSpecific' }),
        window('Claude · Weekly', -1, { source: 'modelSpecific' }),
        window('5-hour', 21, { windowMinutes: 300 }),
        window('Other Models · 7 day', 20),
        window('Extra / pool', 11),
        window('API balance', 0, { valueText: '$12' }),
      ],
    })
    const { limits, plan } = quosparrAntigravityLimits(data)
    expect(plan).toBe('Google AI Pro')
    expect(limits.map(({ window, label, models }) => [window, label, models])).toEqual([
      ['five_hour_gemini', '5-hour · Gemini', ['Gemini']],
      ['seven_day_gemini', 'Weekly · Gemini', ['Gemini']],
      ['five_hour_claude', '5-hour · Claude', ['Claude']],
      ['seven_day_claude', 'Weekly · Claude', ['Claude']],
      ['five_hour', '5-hour', undefined],
      ['seven_day_other_models', 'Weekly · Other Models', ['Other Models']],
      ['extra_pool', 'Extra / pool', undefined],
    ])
    expect(limits.map((limit) => [limit.usedPercent, limit.state])).toEqual([
      [80, 'warning'],
      [43, 'ok'],
      [100, 'reached'],
      [0, 'ok'],
      [21, 'ok'],
      [20, 'ok'],
      [11, 'ok'],
    ])
    expect(limits[0]?.resetsAt).toBe(Date.parse(resetsAt))
    expect(limits[1]?.resetsAt).toBeNull()
    expect(limits.every((limit) => limit.observedAt === Date.parse(updatedAt))).toBe(true)
    expect(
      limits.map((limit) => windowParts(limit)).map(({ kind, scope }) => [kind, scope]),
    ).toEqual([
      ['five_hour', 'Gemini'],
      ['seven_day', 'Gemini'],
      ['five_hour', 'Claude'],
      ['seven_day', 'Claude'],
      ['five_hour', null],
      ['seven_day', 'Other Models'],
      [null, null],
    ])

    const model: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini',
      choices: [
        { value: 'gemini', name: 'Gemini Flash' },
        { value: 'claude', name: 'Claude Opus' },
      ],
    }
    expect(limitsForModel(limits, model)).toEqual([limits[0], limits[1], limits[4], limits[6]])
    expect(limitsForModel(limits, { ...model, value: 'claude' })).toEqual([
      limits[2],
      limits[3],
      limits[4],
      limits[6],
    ])
  })

  it('uses the snapshot time when the provider has no update time', () => {
    const data = snapshot({ quota: [window('每周', 5)] })
    expect(quosparrAntigravityLimits(data).limits[0]).toMatchObject({
      observedAt: Date.parse(data.generatedAt),
      window: 'seven_day',
    })
  })

  it('skips quota windows with a non-string title', () => {
    const data = snapshot({ quota: [window(123 as unknown as string, 60), window('Weekly', 20)] })
    const { limits } = quosparrAntigravityLimits(data)
    expect(limits.map((limit) => limit.window)).toEqual(['seven_day'])
  })

  it('keeps newer limits and clears them for stale or deleted snapshots', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-quosparr-'))
    const dir = path.join(home, '.quosparr')
    const file = path.join(dir, SNAPSHOT)
    const setLimits = vi.fn()
    const quosparr = new Quosparr(home, setLimits, vi.fn())
    const now = Date.now()
    const newer = snapshot({
      updatedAt: new Date(now).toISOString(),
      quota: [window('5-hour', 60)],
    })
    const older = snapshot({
      updatedAt: new Date(now - 60_000).toISOString(),
      quota: [window('5-hour', 20)],
    })
    try {
      await mkdir(dir)
      await writeFile(file, JSON.stringify(newer))
      await quosparr.readLimits(false)
      await writeFile(file, JSON.stringify(older))

      const result = await quosparr.read({})

      expect(result.snapshot).toEqual(older)
      expect(setLimits).toHaveBeenCalledTimes(1)
      expect(setLimits).toHaveBeenCalledWith(
        [expect.objectContaining({ usedPercent: 60 })],
        'Google AI Pro',
      )

      const stale = snapshot({
        updatedAt: new Date(now - 61 * 60_000).toISOString(),
        quota: [window('5-hour', 10)],
      })
      await writeFile(file, JSON.stringify(stale))
      await quosparr.readLimits(false)
      expect(setLimits).toHaveBeenLastCalledWith([], null)

      await writeFile(file, JSON.stringify(older))
      await quosparr.readLimits(false)
      expect(setLimits).toHaveBeenLastCalledWith(
        [expect.objectContaining({ usedPercent: 20 })],
        'Google AI Pro',
      )

      await rm(file)
      await quosparr.readLimits(false)
      expect(setLimits).toHaveBeenLastCalledWith([], null)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('returns no limits without an available Gemini provider', () => {
    const empty = { limits: [], plan: null }
    expect(quosparrAntigravityLimits(null)).toEqual(empty)
    expect(quosparrAntigravityLimits(snapshot({ provider: 'codex' }))).toEqual(empty)
    expect(quosparrAntigravityLimits(snapshot({ availability: 'notLoggedIn' }))).toEqual(empty)
  })
})
