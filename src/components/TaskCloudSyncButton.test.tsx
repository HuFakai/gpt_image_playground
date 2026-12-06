// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PARAMS, type TaskRecord } from '../types'
import { DEFAULT_SYNC_CONFIG, getSyncScopeKey } from '../lib/syncConfig'
import { useSettingsDataTransfer } from '../lib/dataProgress'
import { hashEntity } from '../lib/syncModel'
import { useSyncStatus } from '../lib/syncStateStorage'
import { useStore } from '../store/state'
import { getPersistableTask } from '../store/persistence'
import { syncCloudData } from '../store'
import TaskCloudSyncButton from './TaskCloudSyncButton'

vi.mock('../store', async () => ({
  useStore: (await import('../store/state')).useStore,
  syncCloudData: vi.fn(async () => undefined),
}))

const config = { ...DEFAULT_SYNC_CONFIG, enabled: true, protocol: 'webdav' as const, webdav: { url: 'https://dav.example/', username: '', password: '' } }
const task: TaskRecord = { id: 'card-task', prompt: 'test', params: { ...DEFAULT_PARAMS }, status: 'done', inputImageIds: [], outputImages: ['img'], error: null, createdAt: 1, finishedAt: 2, elapsed: 1 }

describe('task card cloud sync control', () => {
  let container: HTMLDivElement
  let root: Root
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    useStore.setState({ syncConfig: config, showSettings: false })
    useSettingsDataTransfer.setState({ mode: null })
    useSyncStatus.setState({ syncing: false, scopeKey: getSyncScopeKey(config), taskHashes: {}, syncedImageIds: new Set(), activeTaskIds: [], failedTaskIds: [] })
    vi.clearAllMocks()
  })
  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })
  function render(value = task) {
    act(() => root.render(<TaskCloudSyncButton task={value} />))
    return container.querySelector('button')!
  }
  it('shows status and starts a sync limited to this task without opening the task', () => {
    const button = render()
    expect(button.textContent).toBe('')
    expect(button.getAttribute('aria-label')).toBe('同步此任务：未同步')
    act(() => button.click())
    expect(syncCloudData).toHaveBeenCalledWith({ reason: 'manual', taskIds: [task.id] })
  })
  it('updates the confirmed status when the task is edited', () => {
    const icon = render().querySelector('svg')!.innerHTML
    act(() => useSyncStatus.setState({ taskHashes: { [task.id]: hashEntity(getPersistableTask(task)) }, syncedImageIds: new Set(['img']) }))
    const button = render()
    expect(button.getAttribute('aria-label')).toBe('同步此任务：已同步')
    expect(button.disabled).toBe(true)
    expect(button.className).toContain('text-tone-green')
    expect(button.querySelector('svg')!.innerHTML).toBe(icon)
    act(() => button.click())
    expect(syncCloudData).not.toHaveBeenCalled()
    expect(render({ ...task, prompt: 'edited' }).getAttribute('aria-label')).toBe('同步此任务：待更新')
    expect(button.disabled).toBe(false)
  })
  it('opens settings when cloud sync is disabled and blocks active data operations', () => {
    useStore.setState({ syncConfig: { ...config, enabled: false } })
    const button = render()
    act(() => button.click())
    expect(useStore.getState().showSettings).toBe(true)
    expect(syncCloudData).not.toHaveBeenCalled()
    act(() => useSettingsDataTransfer.setState({ mode: 'sync' }))
    expect(button.disabled).toBe(true)
    expect(render({ ...task, status: 'running' }).disabled).toBe(true)
    expect(container.textContent).toBe('')
  })
})
