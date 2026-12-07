import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { QuosparrSnapshot } from '@shared/quosparr'
import type { ExitInfo } from '../agent-process'
import { CockpitAccounts } from '../cockpit-accounts'
import { AgentRequestError } from '../connection'
import { Quosparr } from '../quosparr'
import { FakeAppServer, threadResponse, turn } from '../testing/fake-app-server'
import { startTestHost, type TestHost, type TestPort } from '../testing/harness'

let testHost: TestHost | undefined

afterEach(async () => {
  await testHost?.stop()
  vi.restoreAllMocks()
})

function mockSwitch(ok = true, onCodexSwitch?: (email: string) => void) {
  return vi.spyOn(CockpitAccounts.prototype, 'switch').mockImplementation(async (params) => {
    if (ok && params.platform === 'codex') onCodexSwitch?.(params.accountId)
    return {
      ...params,
      ok,
      warnings: [],
      snapshot: {
        available: true,
        automationConnected: true,
        platforms: [params.platform],
        accounts: [],
        readAt: Date.now(),
        refreshed: false,
        warnings: [],
      },
    }
  })
}

async function setup(ok = true) {
  let activeAccount = 'old@example.com'
  const switched = mockSwitch(ok, (email) => {
    activeAccount = email
  })
  const quota = Promise.withResolvers<Awaited<ReturnType<Quosparr['read']>>>()
  const refreshQuota = vi.spyOn(Quosparr.prototype, 'read').mockReturnValue(quota.promise)
  const servers: FakeAppServer[] = []
  testHost = await startTestHost({
    fakeAs: ['codex'],
    protocols: { codex: 'codex-app-server' },
    agentTimings: { idleMs: 600_000 },
    sessionTimings: { releaseUnusedMs: 600_000, releaseShownMs: 600_000 },
    launcher: {
      launch: () => {
        const email = activeAccount
        const server = new FakeAppServer()
          .on('account/read', () => ({
            account: { type: 'chatgpt', email, planType: 'plus' },
            requiresOpenaiAuth: true,
          }))
          .on('account/rateLimits/read', () => ({
            rateLimits: {
              limitId: 'codex',
              primary: {
                usedPercent: email === 'old@example.com' ? 75 : 20,
                windowDurationMins: 300,
                resetsAt: Math.floor(Date.now() / 1000) + 3600,
              },
            },
          }))
          .on('turn/start', ({ threadId }) => ({ turn: turn(`turn-${threadId}`) }))
        servers.push(server)
        const { promise: exited, resolve } = Promise.withResolvers<ExitInfo>()
        const stop = () => {
          server.close()
          resolve({ code: 0, signal: null })
        }
        return {
          pid: null,
          startedAt: Date.now(),
          transport: server.transport,
          exited,
          get hasExited() {
            return server.closed
          },
          stop: async () => {
            stop()
            return exited
          },
          kill: async () => stop(),
        }
      },
    },
  })
  const { host } = testHost
  const window = testHost.connect()
  const session = await window.request('sessions.create', {
    agentId: 'codex',
    projectPath: testHost.project,
    title: 'First session',
  })
  await window.open(session.id)
  await window.request('agents.refreshLimits', { agentId: 'codex' })
  expect(host.agents.limitsOf('codex')[0]?.usedPercent).toBe(75)
  const refreshAccount = vi.spyOn(host.agents, 'refreshAccount')
  return {
    host,
    window,
    session,
    servers,
    switched,
    refreshQuota,
    refreshAccount,
    project: testHost.project,
  }
}

const accountId = 'new@example.com'

async function prompt(window: TestPort, sessionId: string) {
  await window.request('sessions.prompt', {
    sessionId,
    content: [{ type: 'text', text: 'Busy turn' }],
  })
}

function complete(server: FakeAppServer, threadId: string) {
  server.notify('turn/completed', {
    threadId,
    turn: turn(`turn-${threadId}`, 'completed'),
  })
}

describe('switching accounts through Cockpit', () => {
  it('releases idle and prepared sessions and stops the old process before replying', async () => {
    const { host, window, session, servers, refreshQuota, refreshAccount, project } = await setup()
    const prepared = await window.request('sessions.prepare', {
      agentId: 'codex',
      projectPath: project,
    })
    const oldServer = servers[0]!

    expect(
      await window.request('cockpit.accounts.switch', { platform: 'codex', accountId }),
    ).toMatchObject({ ok: true })
    expect(window.thread(session.id).session.status).toBe('closed')
    expect(oldServer.sent('thread/unsubscribe')).toContainEqual({ threadId: session.acpSessionId })
    expect(oldServer.sent('thread/unsubscribe')).toContainEqual({ threadId: prepared.acpSessionId })
    expect(oldServer.closed).toBe(true)
    expect(refreshAccount).toHaveBeenCalledExactlyOnceWith('codex', { force: true })
    expect(refreshQuota).toHaveBeenCalledExactlyOnceWith({ provider: 'codex', refresh: true })

    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'After switching' }],
    })
    await vi.waitFor(() => {
      expect(servers[1]?.sent('turn/start')).toContainEqual(
        expect.objectContaining({ threadId: session.acpSessionId }),
      )
      expect(host.agents.status('codex').account?.email).toBe(accountId)
      expect(host.agents.limitsOf('codex')[0]?.usedPercent).toBe(20)
    })
  })

  it.each([false, true])(
    'waits for a busy turn before restarting (queued follow-up: %s)',
    async (queued) => {
      const { host, window, session, servers, refreshAccount } = await setup()
      const oldServer = servers[0]!
      await window.request('sessions.prompt', {
        sessionId: session.id,
        content: [{ type: 'text', text: 'Busy turn' }],
      })
      await vi.waitFor(() =>
        expect(oldServer.sent('turn/start')).toContainEqual(
          expect.objectContaining({ threadId: session.acpSessionId }),
        ),
      )

      await window.request('cockpit.accounts.switch', { platform: 'codex', accountId })
      expect(oldServer.closed).toBe(false)
      expect(host.agents.limitsOf('codex')).toEqual([])
      expect(refreshAccount).not.toHaveBeenCalled()
      await window.request('agents.refreshLimits', { agentId: 'codex' })
      expect(oldServer.sent('account/rateLimits/read')).toHaveLength(1)
      if (queued) {
        await window.request('sessions.queue', {
          sessionId: session.id,
          content: [{ type: 'text', text: 'Queued follow-up' }],
        })
      }

      oldServer.notify('turn/completed', {
        threadId: session.acpSessionId,
        turn: turn(`turn-${session.acpSessionId}`, 'completed'),
      })
      await vi.waitFor(() => {
        expect(oldServer.closed).toBe(true)
        expect(host.agents.limitsOf('codex')[0]?.usedPercent).toBe(20)
      })
      expect(oldServer.sent('account/rateLimits/read')).toHaveLength(1)
      expect(refreshAccount).toHaveBeenCalledExactlyOnceWith('codex', { force: true })
      if (queued) {
        await vi.waitFor(() =>
          expect(servers[1]?.sent('turn/start')).toContainEqual(
            expect.objectContaining({ threadId: session.acpSessionId }),
          ),
        )
      }
    },
  )

  it('keeps a queued follow-up and a new session off the draining process', async () => {
    const { host, window, session, servers, project } = await setup()
    const second = await window.request('sessions.create', {
      agentId: 'codex',
      projectPath: project,
      title: 'Second session',
    })
    await window.open(second.id)
    const oldServer = servers[0]!
    await prompt(window, session.id)
    await prompt(window, second.id)
    await vi.waitFor(() => expect(oldServer.sent('turn/start')).toHaveLength(2))
    await window.request('sessions.queue', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'Queued follow-up' }],
    })
    await window.request('cockpit.accounts.switch', { platform: 'codex', accountId })

    const ensureReady = vi.spyOn(host.agents, 'ensureReady')
    const created = window.request('sessions.create', { agentId: 'codex', projectPath: project })
    void created.catch(() => {})
    complete(oldServer, session.acpSessionId!)
    await vi.waitFor(() => expect(ensureReady).toHaveBeenCalledTimes(2))
    expect(oldServer.closed).toBe(false)
    expect(oldServer.sent('thread/start')).toHaveLength(2)
    expect(oldServer.sent('thread/resume')).toEqual([])
    expect(oldServer.sent('turn/start')).toHaveLength(2)

    complete(oldServer, second.acpSessionId!)
    await created
    await vi.waitFor(() => {
      expect(oldServer.closed).toBe(true)
      expect(servers).toHaveLength(2)
      expect(servers[1]?.sent('thread/start')).toHaveLength(1)
      expect(servers[1]?.sent('turn/start')).toContainEqual(
        expect.objectContaining({ threadId: session.acpSessionId }),
      )
      expect(host.agents.status('codex').account?.email).toBe(accountId)
    })
    expect(oldServer.sent('thread/start')).toHaveLength(2)
    expect(oldServer.sent('thread/resume')).toEqual([])
  })

  it('skips context reads while the old process drains', async () => {
    const { host, window, session, servers } = await setup()
    const oldServer = servers[0]!
    vi.spyOn(host.agents, 'hasContext').mockReturnValue(true)
    await prompt(window, session.id)
    await vi.waitFor(() => expect(oldServer.sent('turn/start')).toHaveLength(1))

    const detection = Promise.withResolvers<void>()
    const detectAll = vi.spyOn(host.agents, 'detectAll').mockReturnValueOnce(detection.promise)
    const context = window.request('sessions.context', { sessionId: session.id })
    void context.catch(() => {})
    await vi.waitFor(() => expect(detectAll).toHaveBeenCalledOnce())
    await window.request('cockpit.accounts.switch', { platform: 'codex', accountId })
    detection.resolve()
    expect(await context).toBeNull()
    expect(await window.request('sessions.context', { sessionId: session.id })).toBeNull()

    complete(oldServer, session.acpSessionId!)
    await vi.waitFor(() => expect(oldServer.closed).toBe(true))
  })

  it('drains a turn that needs sign-in and retries it on the new process', async () => {
    const { window, session, servers, refreshAccount } = await setup()
    const oldServer = servers[0]!
    refreshAccount.mockResolvedValueOnce(undefined)
    await prompt(window, session.id)
    await vi.waitFor(() => expect(oldServer.sent('turn/start')).toHaveLength(1))

    await window.request('cockpit.accounts.switch', { platform: 'codex', accountId })
    oldServer.notify('turn/completed', {
      threadId: session.acpSessionId,
      turn: turn(`turn-${session.acpSessionId}`, 'failed', {
        codexErrorInfo: 'unauthorized',
        message: 'Sign-in required',
        additionalDetails: null,
      }),
    })
    await vi.waitFor(() => {
      expect(oldServer.closed).toBe(true)
      expect(window.thread(session.id).session.status).toBe('auth_required')
    })
    expect(oldServer.sent('thread/unsubscribe')).toContainEqual({ threadId: session.acpSessionId })

    await window.request('sessions.retry', { sessionId: session.id })
    await vi.waitFor(() => expect(servers[1]?.sent('turn/start')).toHaveLength(1))
  })

  it('discards account and limits pushed by the draining process', async () => {
    const { host, window, session, servers } = await setup()
    const oldServer = servers[0]!
    await prompt(window, session.id)
    await vi.waitFor(() => expect(oldServer.sent('turn/start')).toHaveLength(1))

    await window.request('cockpit.accounts.switch', { platform: 'codex', accountId })
    const reads = oldServer.sent('account/read').length
    oldServer.notify('account/rateLimits/updated', {
      rateLimits: { limitId: 'codex', primary: { usedPercent: 99, windowDurationMins: 300 } },
    })
    oldServer.notify('account/updated', {})
    await vi.waitFor(() => expect(oldServer.sent('account/read')).toHaveLength(reads + 1))
    expect(host.agents.status('codex').account).toBeNull()
    expect(host.agents.limitsOf('codex')).toEqual([])

    complete(oldServer, session.acpSessionId!)
    await vi.waitFor(() => expect(host.agents.status('codex').account?.email).toBe(accountId))
  })

  it('discards a limits read that returns while the old process drains', async () => {
    const { host, window, session, servers } = await setup()
    const oldServer = servers[0]!
    await prompt(window, session.id)
    await vi.waitFor(() => expect(oldServer.sent('turn/start')).toHaveLength(1))
    const limits = Promise.withResolvers<unknown>()
    oldServer.on('account/rateLimits/read', () => limits.promise)
    const reading = host.agents.refreshLimits('codex', { force: true })
    await vi.waitFor(() => expect(oldServer.sent('account/rateLimits/read')).toHaveLength(2))

    await window.request('cockpit.accounts.switch', { platform: 'codex', accountId })
    limits.resolve({
      rateLimits: { limitId: 'codex', primary: { usedPercent: 99, windowDurationMins: 300 } },
    })
    await reading
    expect(host.agents.limitsOf('codex')).toEqual([])
    expect(oldServer.closed).toBe(false)

    complete(oldServer, session.acpSessionId!)
    await vi.waitFor(() => expect(host.agents.limitsOf('codex')[0]?.usedPercent).toBe(20))
  })

  it('stops the old process when its last starting session fails before attaching', async () => {
    const { host, window, servers, project } = await setup()
    const oldServer = servers[0]!
    const { connection } = host.agents.runtime('codex')!
    const start = Promise.withResolvers<Awaited<ReturnType<typeof connection.newSession>>>()
    const newSession = vi.spyOn(connection, 'newSession').mockReturnValueOnce(start.promise)
    const created = window.request('sessions.create', { agentId: 'codex', projectPath: project })
    void created.catch(() => {})
    await vi.waitFor(() => expect(newSession).toHaveBeenCalledOnce())

    await window.request('cockpit.accounts.switch', { platform: 'codex', accountId })
    expect(oldServer.closed).toBe(false)
    start.reject(new AgentRequestError('auth_required', 'Sign-in required'))

    expect(await created).toMatchObject({ status: 'auth_required' })
    await vi.waitFor(() => expect(oldServer.closed).toBe(true))
  })

  it('rebuilds a session whose start completes on the draining process', async () => {
    const { window, servers, project } = await setup()
    const oldServer = servers[0]!
    const start = Promise.withResolvers<ReturnType<typeof threadResponse>>()
    oldServer.on('thread/start', () => start.promise)
    const created = window.request('sessions.create', {
      agentId: 'codex',
      projectPath: project,
      prompt: [{ type: 'text', text: 'First prompt' }],
    })
    void created.catch(() => {})
    await vi.waitFor(() => expect(oldServer.sent('thread/start')).toHaveLength(2))

    await window.request('cockpit.accounts.switch', { platform: 'codex', accountId })
    start.resolve(threadResponse('stale-thread'))

    const session = await created
    expect(oldServer.closed).toBe(true)
    expect(oldServer.sent('thread/unsubscribe')).toContainEqual({ threadId: 'stale-thread' })
    expect(oldServer.sent('turn/start')).toEqual([])
    await vi.waitFor(() =>
      expect(servers[1]?.sent('turn/start')).toContainEqual(
        expect.objectContaining({ threadId: session.acpSessionId }),
      ),
    )
  })

  it('rejects the pre-switch Gemini snapshot when Quosparr cannot refresh it', async () => {
    mockSwitch()
    const read = Quosparr.prototype.read
    const refreshQuota = vi.spyOn(Quosparr.prototype, 'read').mockImplementation(function (
      this: Quosparr,
      params,
    ) {
      return read.call(this, { ...params, refresh: false })
    })
    testHost = await startTestHost({ fakeAs: ['antigravity'] })
    const { host, dir } = testHost
    const window = testHost.connect()
    const folder = path.join(dir, '.quosparr')
    await mkdir(folder, { recursive: true })
    const file = path.join(folder, 'widget-snapshot.json')
    const writeSnapshot = (timestamp: number, usedPercent: number, dated = true) => {
      const generatedAt = new Date(timestamp).toISOString()
      const snapshot: QuosparrSnapshot = {
        generatedAt,
        schemaVersion: 1,
        providers: [
          {
            provider: 'gemini',
            availability: 'available',
            ...(dated ? { updatedAt: generatedAt } : {}),
            plan: 'Google AI Pro',
            quota: [
              {
                title: '5-hour',
                source: 'standard',
                usedPercent,
                remainingPercent: 100 - usedPercent,
              },
            ],
            dailyTokens: [],
          },
        ],
      }
      return writeFile(file, JSON.stringify(snapshot))
    }
    await writeSnapshot(Date.now() - 1000, 75)
    await window.request('quosparr.read', {})
    expect(host.agents.limitsOf('antigravity')[0]?.usedPercent).toBe(75)

    await window.request('cockpit.accounts.switch', { platform: 'antigravity', accountId })
    expect(refreshQuota).toHaveBeenLastCalledWith({ provider: 'gemini', refresh: true })
    expect(await refreshQuota.mock.results.at(-1)?.value).toMatchObject({ refreshed: false })
    expect(host.agents.limitsOf('antigravity')).toEqual([])

    await writeSnapshot(Date.now() + 1000, 75, false)
    await window.request('quosparr.read', { provider: 'codex' })
    expect(host.agents.limitsOf('antigravity')).toEqual([])

    await writeSnapshot(Date.now() + 1000, 20)
    await window.request('quosparr.read', {})
    expect(host.agents.limitsOf('antigravity')[0]?.usedPercent).toBe(20)
  })

  it.each([
    { platform: 'codex', ok: false },
    { platform: 'grok', ok: true },
  ] as const)(
    'keeps the old process and limits for $platform with ok: $ok',
    async ({ platform, ok }) => {
      const { host, window, session, servers, switched, refreshQuota, refreshAccount } =
        await setup(ok)
      const result = await window.request('cockpit.accounts.switch', { platform, accountId })

      expect(result.ok).toBe(ok)
      expect(switched).toHaveBeenCalledExactlyOnceWith({ platform, accountId })
      expect(window.thread(session.id).session.status).toBe('ready')
      expect(servers[0]?.closed).toBe(false)
      expect(host.agents.limitsOf('codex')[0]?.usedPercent).toBe(75)
      expect(refreshAccount).not.toHaveBeenCalled()
      expect(refreshQuota).not.toHaveBeenCalled()
    },
  )
})
