import { useMemo } from 'react'
import { ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import type { Project } from '@shared/agent-host'
import { Glyph } from '@renderer/features/shell/glyph'
import { useSessionsStore, type SidebarTabStop } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { RUNNING_GROUP, useViewStore } from '@renderer/stores/view'
import {
  activityContextText,
  runningSidebarItems,
  type ActivitySession,
  type ActivityTask,
} from './activity-sessions'
import { useHostLabel } from './host-label'
import { showsHostAcrossHosts } from './host-pill-model'
import { GroupRenameHints } from './rename-hints'
import { RenameScope } from './rename-scope'
import { SessionRow } from './session-row'
import { TaskRow } from './task-row'

/**
 * Top sidebar section aggregating currently active sessions and workflow tasks (running, starting,
 * awaiting approval, or running background work), ordered by most recent execution time descending.
 * Rows stay listed in their owning project groups as well.
 */
export function RunningGroup({
  projects,
  stop,
  hosts = null,
  away = [],
  onToggle,
}: {
  projects: readonly Project[]
  stop: SidebarTabStop | null
  hosts?: readonly (string | null)[] | null
  away?: readonly string[]
  onToggle: (key: string) => void
}) {
  const { t } = useTranslation('sidebar')
  const open = useViewStore((s) => !s.collapsedProjects[RUNNING_GROUP])
  const byId = useSessionsStore((s) => s.byId)
  const tasks = useTasksStore((s) => s.summaries)
  const taskHosts = useTasksStore((s) => s.hosts)

  const items = useMemo(
    () => runningSidebarItems(byId, tasks, projects, { hosts, away, taskHosts }),
    [byId, tasks, projects, hosts, away, taskHosts],
  )

  if (items.length === 0) return null

  const showHost = showsHostAcrossHosts(hosts)
  const toggle = () => onToggle(RUNNING_GROUP)
  const tabStopId = stop?.kind === 'session' && stop.inRunning ? stop.id : null

  return (
    <section
      aria-label={t('running.label')}
      data-sidebar-running-group=""
      className="ui-as-side__group"
    >
      <button
        type="button"
        data-sidebar-row=""
        data-sidebar-group={RUNNING_GROUP}
        tabIndex={stop?.kind === 'group' && stop.key === RUNNING_GROUP ? 0 : -1}
        aria-expanded={open}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key === 'ArrowRight' && !open) toggle()
          else if (event.key === 'ArrowLeft' && open) toggle()
        }}
        className="ui-as-side__label kettu-side-label"
      >
        <span>{t('running.label')}</span>
        <span className="ml-1 tabular-nums text-(--faint)">{items.length}</span>
        <span className="kettu-side-label__arrow" aria-hidden>
          <Glyph icon={ArrowRight01Icon} size={12} />
        </span>
      </button>
      {open && (
        <ul className="flex flex-col">
          <RenameScope value={RUNNING_GROUP}>
            <AnimatePresence initial={false}>
              {items.map((item) =>
                item.kind === 'task' ? (
                  <RunningTaskItem
                    key={`task:${item.id}`}
                    item={item}
                    tabStopId={tabStopId}
                    showHost={showHost}
                  />
                ) : (
                  <RunningSessionItem
                    key={item.id}
                    item={item}
                    tabStopId={tabStopId}
                    showHost={showHost}
                  />
                ),
              )}
            </AnimatePresence>
          </RenameScope>
          <GroupRenameHints scope={RUNNING_GROUP} />
        </ul>
      )}
    </section>
  )
}

function RunningSessionItem({
  item,
  tabStopId,
  showHost,
}: {
  item: ActivitySession
  tabStopId: string | null
  showHost: boolean
}) {
  const { t } = useTranslation('sidebar')
  const hostName = useHostLabel(item.hostId)
  const context = activityContextText(item, {
    noProjectLabel: t('project.noProject'),
    hostName,
    showHost,
    separator: t('activity.separator'),
  })
  return <SessionRow node={item.node} tabStopId={tabStopId} context={context} />
}

function RunningTaskItem({
  item,
  tabStopId,
  showHost,
}: {
  item: ActivityTask
  tabStopId: string | null
  showHost: boolean
}) {
  const { t } = useTranslation('sidebar')
  const hostName = useHostLabel(item.hostId)
  const context = activityContextText(item, {
    noProjectLabel: t('project.noProject'),
    hostName,
    showHost,
    separator: t('activity.separator'),
  })
  return <TaskRow task={item.task} tabStopId={tabStopId} context={context} flat />
}
