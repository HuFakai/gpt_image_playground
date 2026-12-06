import { useSettingsDataTransfer } from '../lib/dataProgress'
import { getSyncScopeKey, validateSyncConnectionConfig } from '../lib/syncConfig'
import { useStore } from '../store/state'
import { syncCloudData } from './cloudSync'

let pendingScope: string | null = null
let timer: ReturnType<typeof setTimeout> | null = null
let running = false
let attempts = 0
let unsubscribe: (() => void) | null = null
const taskChanges = new Set<string>()
const conversationChanges = new Set<string>()

/** 合并连续删除，并等待当前传输结束后发布删除记录和清理未引用原图。 */
export function scheduleCloudDeletionSync(taskIds: string[] = [], conversationIds: string[] = []) {
  const config = useStore.getState().syncConfig
  if (!config.enabled || validateSyncConnectionConfig(config)) return
  if (pendingScope && pendingScope !== getSyncScopeKey(config)) {
    taskChanges.clear()
    conversationChanges.clear()
  }
  for (const id of taskIds) taskChanges.add(id)
  for (const id of conversationIds) conversationChanges.add(id)
  pendingScope = getSyncScopeKey(config)
  attempts = 0
  schedule()
}

function schedule(delay = 250) {
  if (timer || running || !pendingScope) return
  if (useSettingsDataTransfer.getState().mode) {
    unsubscribe ??= useSettingsDataTransfer.subscribe((state) => {
      if (state.mode) return
      unsubscribe?.()
      unsubscribe = null
      schedule()
    })
    return
  }
  timer = setTimeout(() => {
    timer = null
    void run()
  }, delay)
}

async function run() {
  if (useSettingsDataTransfer.getState().mode) {
    schedule()
    return
  }
  const config = useStore.getState().syncConfig
  const scope = pendingScope
  if (!config.enabled || validateSyncConnectionConfig(config) || scope !== getSyncScopeKey(config)) {
    pendingScope = null
    taskChanges.clear()
    conversationChanges.clear()
    return
  }
  pendingScope = null
  const deletionChanges = { tasks: Array.from(taskChanges), agentConversations: Array.from(conversationChanges) }
  taskChanges.clear()
  conversationChanges.clear()
  running = true
  try {
    const result = await syncCloudData({ reason: 'deletion', deletionChanges, configOverride: { ...config, syncTasks: true, syncSettings: false } })
    if (!result.synced && !result.canceled && ++attempts < 3 && (!pendingScope || pendingScope === scope)) {
      pendingScope = scope
      for (const id of deletionChanges.tasks) taskChanges.add(id)
      for (const id of deletionChanges.agentConversations) conversationChanges.add(id)
    }
  } catch (err) {
    console.warn('后台同步删除失败', err)
    if (++attempts < 3 && (!pendingScope || pendingScope === scope)) {
      pendingScope = scope
      for (const id of deletionChanges.tasks) taskChanges.add(id)
      for (const id of deletionChanges.agentConversations) conversationChanges.add(id)
    }
  } finally {
    running = false
    schedule(attempts ? attempts * 2000 : 250)
  }
}
