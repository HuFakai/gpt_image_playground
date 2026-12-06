import { useMemo } from 'react'
import type { TaskRecord } from '../types'
import { collectReferencedImageIds } from '../lib/imageReferences'
import { useSettingsDataTransfer } from '../lib/dataProgress'
import { getSyncScopeKey, validateSyncConnectionConfig } from '../lib/syncConfig'
import { hashEntity } from '../lib/syncModel'
import { useSyncStatus } from '../lib/syncStateStorage'
import { getTaskCloudSyncStatus } from '../lib/taskCloudSync'
import { isTaskActive } from '../lib/taskState'
import { syncCloudData, useStore } from '../store'
import { getPersistableTask } from '../store/persistence'
import { CheckIcon, CloudSyncIcon, ExclamationIcon, SpinnerIcon } from './icons'
import { TooltipButton } from './TooltipButton'

const labels = { pending: '未同步', changed: '待更新', synced: '已同步', syncing: '同步中', error: '同步失败' }

export default function TaskCloudSyncButton({ task }: { task: TaskRecord }) {
  const config = useStore((s) => s.syncConfig)
  const busy = useSettingsDataTransfer((s) => Boolean(s.mode))
  const hash = useMemo(() => hashEntity(getPersistableTask(task)), [task])
  const images = useMemo(() => collectReferencedImageIds([task], []), [task])
  const scopeKey = getSyncScopeKey(config)
  const status = useSyncStatus((s) => getTaskCloudSyncStatus(task.id, hash, images, scopeKey, s))
  const active = isTaskActive(task)
  const ready = config.enabled && !validateSyncConnectionConfig(config)
  const tooltip = active ? '任务完成后可同步'
    : !ready ? '打开云同步设置'
      : busy ? '正在执行数据操作，请稍后再试'
        : '上传此任务及其引用图片，并接收云端更新'
  const color = status === 'synced' ? 'text-tone-green'
    : status === 'error' ? 'text-tone-red' : 'text-fg-faint hover:text-tone-blue'
  const Icon = status === 'syncing' ? SpinnerIcon : status === 'synced' ? CheckIcon : status === 'error' ? ExclamationIcon : CloudSyncIcon

  return (
    <TooltipButton
      tooltip={tooltip}
      ariaLabel={ready ? `同步此任务：${labels[status]}` : '配置任务云同步'}
      disabled={active || busy}
      stopPropagation
      onClick={() => {
        if (!ready) {
          useStore.getState().setShowSettings(true, 'sync')
          return
        }
        void syncCloudData({ reason: 'manual', taskIds: [task.id] })
      }}
      className={`flex items-center gap-1 rounded-md px-1.5 py-1.5 text-[11px] whitespace-nowrap hover:bg-fill transition disabled:opacity-50 ${color}`}
    >
      <Icon className={`h-3.5 w-3.5 ${status === 'syncing' ? 'animate-spin' : ''}`} />
      <span>{active ? '待完成' : !config.enabled ? '未启用' : labels[status]}</span>
    </TooltipButton>
  )
}
