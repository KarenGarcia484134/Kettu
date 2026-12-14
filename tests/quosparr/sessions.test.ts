import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { sidebarTabStop, visibleOrder } from '@renderer/stores/sessions'

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'claude-code',
    projectPath: '/proj/a',
    acpSessionId: null,
    status: 'ready',
    title: id,
    createdAt: 1,
    updatedAt: 1,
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

describe('running sidebar and stable execution order', () => {
  it('orders project rows by last execution time descending (turnStartedAt, lastTurn.endedAt, children) and includes RUNNING_GROUP in visibleOrder/tabStop', () => {
    const project = {
      path: '/proj/order',
      name: 'Order',
      addedAt: 1,
      missing: false,
      lastOpenedAt: 1,
    }
    const sOld = makeSummary('s-old', { projectPath: project.path, updatedAt: 100 })
    const sCancelled = makeSummary('s-cancelled', {
      projectPath: project.path,
      updatedAt: 90,
      lastTurn: { reason: 'cancelled', endedAt: 350 },
    })
    const sParent = makeSummary('s-parent', { projectPath: project.path, updatedAt: 80 })
    const sChild = makeSummary('s-child', {
      projectPath: project.path,
      parentId: 's-parent',
      updatedAt: 250,
    })
    const sRunning = makeSummary('s-running', {
      projectPath: project.path,
      status: 'running',
      updatedAt: 120,
      turnStartedAt: 500,
    })
    const byId = {
      's-old': sOld,
      's-cancelled': sCancelled,
      's-parent': sParent,
      's-child': sChild,
      's-running': sRunning,
    }

    const order = visibleOrder(
      {
        main: { kind: 'session', sessionId: 's-old' },
        collapsedProjects: {},
        expandedParents: {},
      },
      byId,
      [project],
    )
    expect(order).toEqual(['s-running', 's-cancelled', 's-parent', 's-old'])

    // When the project is collapsed, the running session remains reachable via the top Running group.
    const collapsedProjectOrder = visibleOrder(
      {
        main: { kind: 'session', sessionId: 's-old' },
        collapsedProjects: { [project.path]: true },
        expandedParents: {},
      },
      byId,
      [project],
    )
    expect(collapsedProjectOrder).toEqual(['s-running'])

    // When both Running group and project are collapsed, the Tab stop lands on the Running group header.
    const stop = sidebarTabStop(
      {
        main: { kind: 'session', sessionId: 's-old' },
        collapsedProjects: { running: true, [project.path]: true },
        expandedParents: {},
      },
      byId,
      [project],
    )
    expect(stop).toEqual({ kind: 'group', key: 'running' })

    // When Running group is open and front session is running, only RunningGroup takes the Tab stop.
    expect(
      sidebarTabStop(
        {
          main: { kind: 'session', sessionId: 's-running' },
          collapsedProjects: {},
          expandedParents: {},
        },
        byId,
        [project],
      ),
    ).toEqual({ kind: 'session', id: 's-running', inRunning: true })

    // When Running group is collapsed, the project row takes the Tab stop (without inRunning).
    expect(
      sidebarTabStop(
        {
          main: { kind: 'session', sessionId: 's-running' },
          collapsedProjects: { running: true },
          expandedParents: {},
        },
        byId,
        [project],
      ),
    ).toEqual({ kind: 'session', id: 's-running' })
  })

  it('bubbles nested subagent execution timestamps to root session ordering', () => {
    const project = { path: '/proj/sub', name: 'Sub', addedAt: 1, missing: false, lastOpenedAt: 1 }
    const sA = makeSummary('s-a', { projectPath: project.path, updatedAt: 200 })
    const sB = makeSummary('s-b', { projectPath: project.path, updatedAt: 100 })
    const sub1 = makeSummary('sub-1', {
      projectPath: project.path,
      parentId: 's-b',
      origin: 'subagent',
      updatedAt: 150,
    })
    const sub2 = makeSummary('sub-2', {
      projectPath: project.path,
      parentId: 'sub-1',
      origin: 'subagent',
      updatedAt: 450,
    })
    const byId = { 's-a': sA, 's-b': sB, 'sub-1': sub1, 'sub-2': sub2 }

    const order = visibleOrder(
      {
        main: { kind: 'session', sessionId: 's-a' },
        collapsedProjects: {},
        expandedParents: {},
      },
      byId,
      [project],
    )
    expect(order).toEqual(['s-b', 's-a'])
  })
})
