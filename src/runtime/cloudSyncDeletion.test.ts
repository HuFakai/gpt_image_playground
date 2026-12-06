// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSettingsDataTransfer } from '../lib/dataProgress'
import { DEFAULT_SYNC_CONFIG } from '../lib/syncConfig'
import { useStore } from '../store/state'
import { syncCloudData } from './cloudSync'
import { scheduleCloudDeletionSync } from './cloudSyncDeletion'

vi.mock('./cloudSync', () => ({ syncCloudData: vi.fn(async () => ({ synced: true })) }))

const config = { ...DEFAULT_SYNC_CONFIG, enabled: true, protocol: 'webdav' as const, webdav: { url: 'https://dav.example/', username: '', password: '' } }

describe('background cloud deletion queue', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(syncCloudData).mockClear()
    useStore.setState({ syncConfig: config })
    useSettingsDataTransfer.setState({ mode: null, background: false })
  })
  afterEach(async () => {
    await vi.runAllTimersAsync()
    vi.useRealTimers()
  })
  it('coalesces deletions, waits for uploads, and publishes only task data', async () => {
    useSettingsDataTransfer.setState({ mode: 'sync', background: true })
    scheduleCloudDeletionSync(['updated-task'], ['updated-conversation'])
    scheduleCloudDeletionSync(['updated-task'])
    await vi.advanceTimersByTimeAsync(500)
    expect(syncCloudData).not.toHaveBeenCalled()
    useSettingsDataTransfer.setState({ mode: null, background: false })
    await vi.advanceTimersByTimeAsync(250)
    expect(syncCloudData).toHaveBeenCalledTimes(1)
    expect(syncCloudData).toHaveBeenCalledWith({ reason: 'deletion', deletionChanges: { tasks: ['updated-task'], agentConversations: ['updated-conversation'] }, configOverride: { ...config, syncTasks: true, syncSettings: false } })
  })
  it('does not send deletion records to a different sync target', async () => {
    scheduleCloudDeletionSync()
    useStore.setState({ syncConfig: { ...config, webdav: { ...config.webdav, url: 'https://other.example/' } } })
    await vi.advanceTimersByTimeAsync(250)
    expect(syncCloudData).not.toHaveBeenCalled()
  })
  it('retries a transient failure without blocking the UI', async () => {
    vi.mocked(syncCloudData).mockResolvedValueOnce({ synced: false } as Awaited<ReturnType<typeof syncCloudData>>)
    scheduleCloudDeletionSync()
    await vi.advanceTimersByTimeAsync(250)
    expect(syncCloudData).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(syncCloudData).toHaveBeenCalledTimes(2)
  })
})
