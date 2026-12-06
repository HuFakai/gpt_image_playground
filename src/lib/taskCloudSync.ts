import type { SyncStatusSnapshot } from './syncStateStorage'

export type TaskCloudSyncStatus = 'pending' | 'changed' | 'synced' | 'syncing' | 'error'

export function getTaskCloudSyncStatus(
  taskId: string,
  hash: string,
  imageIds: Iterable<string>,
  scopeKey: string,
  snapshot: SyncStatusSnapshot,
): TaskCloudSyncStatus {
  if (snapshot.scopeKey !== scopeKey) return 'pending'
  const previous = snapshot.taskHashes[taskId]
  if (previous === hash && Array.from(imageIds).every((id) => snapshot.syncedImageIds.has(id))) return 'synced'
  if (snapshot.syncing && (snapshot.activeTaskIds === null || snapshot.activeTaskIds.includes(taskId))) return 'syncing'
  if (snapshot.failedTaskIds.includes(taskId)) return 'error'
  return previous ? 'changed' : 'pending'
}
