// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { endDataProgress, startDataProgress, useDataProgress } from '../lib/dataProgress'
import DataProgressDialog from './DataProgressDialog'

afterEach(() => {
  endDataProgress()
  vi.unstubAllGlobals()
})

it('keeps focus and keyboard input available during background sync', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  const input = document.createElement('input')
  document.body.append(container, input)
  input.focus()
  const root = createRoot(container)
  await act(async () => {
    startDataProgress('sync', true, undefined, true)
    root.render(<DataProgressDialog />)
  })
  expect(useDataProgress.getState().progress?.background).toBe(true)
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(document.activeElement).toBe(input)
  const event = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true })
  expect(input.dispatchEvent(event)).toBe(true)
  act(() => root.unmount())
  container.remove()
  input.remove()
})
