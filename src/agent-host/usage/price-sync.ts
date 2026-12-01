import { readFile, stat } from 'node:fs/promises'
import type { Fetch } from '../proxy-fetch'
import { readLimited } from '../registry'
import { writeFileAtomic } from '../storage'
import { isExternalRate, MAX_PRICE_FILE_SIZE, parsePriceSnapshot, type PriceSnapshot } from './model'

const URL = 'https://models.dev/api.json?type=all'
const TIMEOUT_MS = 20_000

export function parseModelsDev(value: unknown): PriceSnapshot['models'] {
  const models: PriceSnapshot['models'] = []
  const providers = value as Record<string, { models?: Record<string, { cost?: unknown }> }> | null
  for (const [providerID, provider] of Object.entries(providers ?? {})) {
    for (const [id, model] of Object.entries(provider?.models ?? {})) {
      if (!isExternalRate(model?.cost)) continue
      const { input, output, cache_read, cache_write } = model.cost
      models.push({
        providerID,
        id,
        rate: {
          input,
          output,
          ...(cache_read === undefined ? {} : { cache_read }),
          ...(cache_write === undefined ? {} : { cache_write }),
        },
      })
    }
  }
  if (models.length === 0) throw new Error('models.dev returned no valid model prices')
  return models
}

async function readCached(file: string): Promise<PriceSnapshot | null> {
  try {
    const info = await stat(file)
    if (!info.isFile() || info.size > MAX_PRICE_FILE_SIZE) return null
    const cached: PriceSnapshot = JSON.parse(await readFile(file, 'utf8'))
    parsePriceSnapshot(cached, 'synced')
    return cached
  } catch {
    return null
  }
}

// An entity tag must identify this cached representation, never the wildcard.
function validEtag(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim() === value &&
    /^(?:W\/)?"[!#-~\x80-\xff]*"$/.test(value)
  )
}

export async function syncModelPrices(
  file: string,
  fetchFn: Fetch,
  now: () => number = Date.now,
): Promise<void> {
  const cached = await readCached(file)
  const cachedEtag = cached?.status.etag
  const etag = validEtag(cachedEtag) ? cachedEtag : undefined
  const response = await fetchFn(URL, {
    ...(etag ? { headers: { 'If-None-Match': etag } } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const notModified = response.status === 304 && etag ? cached : null
  if (!notModified && !response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`models.dev price sync failed (HTTP ${response.status})`)
  }
  const responseEtag = response.headers.get('etag')
  if (notModified && responseEtag !== null && responseEtag !== etag) {
    throw new Error('models.dev returned a different ETag with HTTP 304')
  }
  const nextEtag = notModified ? etag : validEtag(responseEtag) ? responseEtag : undefined
  const models =
    notModified?.models ??
    parseModelsDev(JSON.parse((await readLimited(response, MAX_PRICE_FILE_SIZE)) ?? 'null'))
  const snapshot: PriceSnapshot = {
    schema: 1,
    status: {
      lastSuccess: new Date(now()).toISOString(),
      ...(nextEtag ? { etag: nextEtag } : {}),
    },
    models,
  }
  const data = JSON.stringify(snapshot)
  if (Buffer.byteLength(data) > MAX_PRICE_FILE_SIZE) {
    throw new Error('Model price snapshot exceeds 20 MiB')
  }
  parsePriceSnapshot(snapshot, 'synced')
  await writeFileAtomic(file, data)
}
