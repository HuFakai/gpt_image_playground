import { describe, expect, it } from 'vitest'
import type { SyncStatusSnapshot } from './syncStateStorage'
import { getTaskCloudSyncStatus } from './taskCloudSync'

function snapshot(patch: Partial<SyncStatusSnapshot> = {}): SyncStatusSnapshot {
  return {
    syncing: false, scopeKey: 'cloud-a', lastSyncAt: 1, lastSyncSummary: null,
    taskHashes: { t1: 'hash' }, syncedImageIds: new Set(['img1']), activeTaskIds: [], failedTaskIds: [],
    ...patch,
  }
}

describe('task cloud sync status', () => {
  it('requires matching target, task revision and all referenced images', () => {
    expect(getTaskCloudSyncStatus('t1', 'hash', ['img1'], 'cloud-a', snapshot())).toBe('synced')
    expect(getTaskCloudSyncStatus('t1', 'hash', ['img1'], 'cloud-b', snapshot())).toBe('pending')
    expect(getTaskCloudSyncStatus('t1', 'edited', ['img1'], 'cloud-a', snapshot())).toBe('changed')
    expect(getTaskCloudSyncStatus('t1', 'hash', ['missing'], 'cloud-a', snapshot())).toBe('changed')
    expect(getTaskCloudSyncStatus('t2', 'hash', [], 'cloud-a', snapshot())).toBe('pending')
  })

  it('keeps unrelated tasks out of the active and failed states', () => {
    expect(getTaskCloudSyncStatus('t1', 'hash', ['img1'], 'cloud-a', snapshot({ syncing: true, activeTaskIds: ['t2'] }))).toBe('synced')
    expect(getTaskCloudSyncStatus('t1', 'hash', ['img1'], 'cloud-a', snapshot({ syncing: true, activeTaskIds: ['t1'] }))).toBe('synced')
    expect(getTaskCloudSyncStatus('t1', 'hash', ['img1'], 'cloud-a', snapshot({ syncing: true, activeTaskIds: null }))).toBe('synced')
    expect(getTaskCloudSyncStatus('t1', 'edited', ['img1'], 'cloud-a', snapshot({ syncing: true, activeTaskIds: null }))).toBe('syncing')
    expect(getTaskCloudSyncStatus('t1', 'edited', ['img1'], 'cloud-a', snapshot({ failedTaskIds: ['t1'] }))).toBe('error')
    expect(getTaskCloudSyncStatus('t1', 'hash', ['img1'], 'cloud-a', snapshot({ failedTaskIds: ['t1'] }))).toBe('synced')
  })
})
