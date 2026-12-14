import { describe, expect, it } from 'vitest'
import type { Project, SessionSummary } from '@shared/agent-host'
import type { TaskStepSummary, TaskSummary } from '@shared/workflow'
import { runningSidebarItems } from '@renderer/features/sidebar/activity-sessions'

function makeProject(path: string, overrides: Partial<Project> = {}): Project {
  const name = path.split('/').filter(Boolean).pop() ?? 'proj'
  return {
    path,
    name,
    lastOpenedAt: 1,
    missing: false,
    ...overrides,
  }
}

function makeStep(
  overrides: Partial<TaskStepSummary> & { id: string; name: string },
): TaskStepSummary {
  return {
    state: 'running',
    rounds: 1,
    agentId: 'codex',
    sessionId: null,
    startedAt: 1,
    endedAt: null,
    ...overrides,
  }
}

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'claude-code',
    projectPath: '/proj/a',
    acpSessionId: null,
    status: 'ready',
    title: id,
    createdAt: 1,
    updatedAt: 10,
    parentId: null,
    origin: 'user',
    description: null,
    routine: null,
    scratch: false,
    pinnedAt: null,
    archivedAt: null,
    attention: 'none',
    permissionCount: 0,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    ...overrides,
  }
}

function makeTask(id: string, overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    projectPath: '/proj/a',
    title: `Task ${id}`,
    workflowId: 'wf-1',
    workflowName: 'Feature development',
    status: 'running',
    end: null,
    steps: [
      makeStep({
        id: 'plan',
        name: 'Plan',
        state: 'done',
        agentId: 'claude-code',
        sessionId: 'step-1',
        endedAt: 5,
      }),
      makeStep({
        id: 'build',
        name: 'Build',
        state: 'running',
        agentId: 'codex',
        sessionId: 'step-2',
      }),
    ],
    at: 2,
    needsYou: false,
    error: false,
    running: true,
    branch: 'kettu/task',
    worktreePath: '/proj/a/.worktrees/t',
    agents: ['claude-code', 'codex'],
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: 1,
    updatedAt: 20,
    ...overrides,
  }
}

describe('runningSidebarItems — 侧边栏顶部正在运行分类', () => {
  it('聚合运行中、启动中、等待审批与后台运行中的会话和任务，排除已完成与已中断，并按最后执行时间降序', () => {
    const projectA = makeProject('/proj/a')
    const projectB = makeProject('/proj/b')

    const sWaiting = makeSummary('s-wait', {
      projectPath: '/proj/a',
      status: 'awaiting_permission',
      permissionCount: 1,
      updatedAt: 100,
    })
    const sRunning = makeSummary('s-run', {
      projectPath: '/proj/b',
      status: 'running',
      updatedAt: 120,
      turnStartedAt: 500,
    })
    const sStarting = makeSummary('s-start', {
      projectPath: '/proj/a',
      status: 'starting',
      updatedAt: 250,
    })
    const sBg = makeSummary('s-bg', {
      projectPath: '/proj/b',
      status: 'ready',
      updatedAt: 150,
      stillRunning: { commands: 1, subagents: 0, reportsBack: false },
    })
    const sChildActiveParent = makeSummary('s-parent', {
      projectPath: '/proj/a',
      status: 'ready',
      updatedAt: 50,
    })
    const sChildActive = makeSummary('s-child', {
      projectPath: '/proj/a',
      parentId: 's-parent',
      status: 'running',
      updatedAt: 400,
    })
    const sUnread = makeSummary('s-unread', {
      projectPath: '/proj/a',
      status: 'ready',
      attention: 'unread',
      updatedAt: 999,
    })
    const sInterrupted = makeSummary('s-interrupted', {
      projectPath: '/proj/a',
      status: 'ready',
      updatedAt: 998,
      interrupted: { at: 998, reason: 'restart' },
    })
    const taskRunning = makeTask('t-run', {
      projectPath: '/proj/b',
      updatedAt: 300,
    })

    const byId = Object.fromEntries(
      [
        sWaiting,
        sRunning,
        sStarting,
        sBg,
        sChildActiveParent,
        sChildActive,
        sUnread,
        sInterrupted,
      ].map((s) => [s.id, s]),
    )
    const items = runningSidebarItems(byId, { 't-run': taskRunning }, [projectA, projectB])

    expect(items.map((i) => i.id)).toEqual([
      's-run',
      's-parent',
      't-run',
      's-start',
      's-bg',
      's-wait',
    ])
  })

  it('父会话仍有后台任务运行且子会话留有中断标记时，仍归入 runningSidebarItems 而不被中断掩盖', () => {
    const project = makeProject('/proj/a')
    const parent = makeSummary('s-bg-parent', {
      projectPath: '/proj/a',
      status: 'ready',
      updatedAt: 200,
      stillRunning: { commands: 1, subagents: 0, reportsBack: false },
    })
    const interruptedChild = makeSummary('s-int-child', {
      projectPath: '/proj/a',
      parentId: 's-bg-parent',
      status: 'ready',
      updatedAt: 180,
      interrupted: { at: 190, reason: 'restart' },
    })

    const items = runningSidebarItems(
      { [parent.id]: parent, [interruptedChild.id]: interruptedChild },
      {},
      [project],
    )
    expect(items.map((item) => item.id)).toEqual(['s-bg-parent'])
  })
})
