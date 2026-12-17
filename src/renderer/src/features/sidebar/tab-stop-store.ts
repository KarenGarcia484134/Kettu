import { create } from 'zustand'
import type { SidebarTabStop } from '@renderer/stores/sessions'

interface SidebarTabStopState {
  stopKey: string
}

export const useSidebarTabStopStore = create<SidebarTabStopState>()(() => ({
  stopKey: '',
}))

/** Encodes a sidebar tab stop as a comparable string key. */
export function tabStopKey(stop: SidebarTabStop | null): string {
  if (!stop) return ''
  if (stop.kind === 'group') return `group:${stop.key}`
  return `${stop.inRunning ? 'running-session' : 'session'}:${stop.id}`
}

/** Updates the active sidebar tab stop key only when it actually changed. */
export function setSidebarTabStopKey(stopKey: string): void {
  if (useSidebarTabStopStore.getState().stopKey !== stopKey) {
    useSidebarTabStopStore.setState({ stopKey })
  }
}

/** Subscribes a sidebar row (session, task, or step) to a boolean indicating whether it owns the Tab stop. */
export function useIsSessionTabStop(id: string, enabled = true, inRunning = false): boolean {
  const target = `${inRunning ? 'running-session' : 'session'}:${id}`
  return useSidebarTabStopStore((s) => enabled && s.stopKey === target)
}

/** Subscribes a sidebar group header to a boolean indicating whether it owns the Tab stop. */
export function useIsGroupTabStop(key: string, enabled = true): boolean {
  const target = `group:${key}`
  return useSidebarTabStopStore((s) => enabled && s.stopKey === target)
}
