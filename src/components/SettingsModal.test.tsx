// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { endDataProgress, startDataProgress, useSettingsDataTransfer } from '../lib/dataProgress'
import { DEFAULT_SETTINGS, normalizeSettings } from '../store/settingsSchema'
import { useStore } from '../store/state'
import SettingsModal from './SettingsModal'

describe('settings interactions during data transfers', () => {
  let container: HTMLDivElement
  let root: Root
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
    useSettingsDataTransfer.setState({ mode: null, background: false })
    useStore.setState({ showSettings: true, settingsTabRequest: 'api', settings: normalizeSettings(DEFAULT_SETTINGS), confirmDialog: null, toast: null })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })
  afterEach(() => {
    act(() => {
      root.unmount()
      endDataProgress()
      useSettingsDataTransfer.setState({ mode: null, background: false })
    })
    container.remove()
    vi.unstubAllGlobals()
  })
  function button(text: string) {
    return Array.from(container.querySelectorAll('button')).find((el) => el.textContent === text)!
  }
  it('allows focus, typing, tab changes and closing during background sync', async () => {
    await act(async () => root.render(<SettingsModal />))
    const input = container.querySelector('input')!
    input.focus()
    await act(async () => {
      useSettingsDataTransfer.setState({ mode: 'sync', background: true })
    })
    expect(document.activeElement).toBe(input)
    await act(async () => {
      startDataProgress('sync', true, undefined, true)
    })
    expect(document.activeElement).toBe(input)
    act(() => endDataProgress())
    expect(document.activeElement).toBe(input)
    expect(input.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }))).toBe(true)
    expect(input.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }))).toBe(true)
    act(() => button('习惯配置').click())
    expect(container.textContent).not.toContain('API URL')
    expect(useStore.getState().toast).toBeNull()
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click())
    expect(useStore.getState().showSettings).toBe(false)
  })
  it.each(['sync', 'export', 'import', 'clear'] as const)('keeps %s foreground operations protected', async (mode) => {
    useSettingsDataTransfer.setState({ mode })
    startDataProgress(mode === 'clear' ? 'import' : mode, true)
    await act(async () => root.render(<SettingsModal />))
    const input = container.querySelector('input')!
    let allowed = true
    act(() => { allowed = input.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true })) })
    expect(allowed).toBe(false)
    act(() => button('习惯配置').click())
    expect(container.textContent).toContain('API URL')
    expect(useStore.getState().showSettings).toBe(true)
  })
})
