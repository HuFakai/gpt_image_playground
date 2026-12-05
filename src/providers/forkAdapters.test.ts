import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PARAMS, type ApiProfile } from '../types'
import { getApiProfileModelGroups, normalizeApiProfile } from './profileConfig'
import { DEFAULT_SETTINGS, getActiveApiProfile, normalizeSettings } from '../store/settingsSchema'
import { resolveImageSpec } from '../domain/image'
import { callImageApi } from './registry'

const PNG = 'data:image/png;base64,aW1hZ2U='

function settings(provider: string, extra: Partial<ApiProfile> = {}) {
  const profile = normalizeApiProfile({ id: 'fork-test', provider, apiKey: 'test-key', ...extra })
  return normalizeSettings({ ...DEFAULT_SETTINGS, profiles: [profile], activeProfileId: profile.id })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('旧渠道配置迁移', () => {
  it('保留渠道、连接信息和底部显示开关，并允许新开关覆盖旧值', () => {
    const config = normalizeSettings({
      profiles: [
        { id: 'grok', provider: 'grok', model: 'grok-imagine-image-2.0', apiKey: 'grok-key', baseUrl: 'https://grok.aisenno.com/v1', showInModelPicker: true },
        { id: 'agnes', provider: 'agnes', apiKey: 'agnes-key', baseUrl: 'https://apihub.agnes-ai.com/v1', showInModelPicker: true },
        { id: 'hidden', provider: 'agnes', showInModelPicker: true, showInModelList: false },
      ],
      activeProfileId: 'grok',
    })
    expect(config.profiles[0]).toMatchObject({ provider: 'grok', apiKey: 'grok-key', showInModelList: true, responseFormatB64Json: true })
    expect(config.profiles[1]).toMatchObject({ provider: 'agnes', apiKey: 'agnes-key', showInModelList: true, model: 'agnes-image-2.5-flash' })
    expect(config.profiles[2].showInModelList).toBeUndefined()
    expect(getApiProfileModelGroups(config).map((group) => group.profileId)).toEqual(['grok', 'agnes'])
    expect(normalizeSettings(config)).toEqual(config)
  })

  it.each(['grok', 'openai', 'xai'])('%s 的 Grok 2.0 只允许 low 和 medium，默认 medium', (provider) => {
    const config = settings(provider, { model: 'grok-imagine-image-2.0' })
    for (const quality of ['auto', 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
      const spec = resolveImageSpec(config, getActiveApiProfile(config), { ...DEFAULT_PARAMS, quality, size: '720x1280' })
      expect(spec.params).toMatchObject({ quality: quality === 'low' ? 'low' : 'medium', aspect_ratio: '9:16', resolution: '1K' })
      expect(spec.controls.quality.options?.filter((option) => !option.disabledReason).map((option) => option.value)).toEqual(['low', 'medium'])
    }
  })

  it('保留 Agnes 4K 原生尺寸，3K 可在参数栏选择', () => {
    const config = settings('agnes')
    const spec = resolveImageSpec(config, getActiveApiProfile(config), { ...DEFAULT_PARAMS, size: '5248x2944' })
    expect(spec.params).toMatchObject({ aspect_ratio: '16:9', resolution: '4K', quality: 'auto' })
    expect(spec.controls.resolution.options?.map((option) => option.value)).toContain('3K')
  })
})

describe('迁移后的图片请求', () => {
  it.each([0, 1, 2])('Agnes 使用 JSON 传入 %s 张参考图', async (count) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: [{ b64_json: 'aW1hZ2U=' }] })))
    const images = Array.from({ length: count }, () => PNG)
    const result = await callImageApi({ settings: settings('agnes'), prompt: 'A circle', params: { ...DEFAULT_PARAMS, size: '2624x1472' }, inputImageDataUrls: images })
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/images\/generations$/)
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      model: 'agnes-image-2.5-flash', prompt: 'A circle', size: '2K', ratio: '16:9',
      ...(count ? { extra_body: { image: images, response_format: 'b64_json' } } : { return_base64: true }),
    })
    expect(result.images).toHaveLength(1)
  })

  it('Agnes 并发生成保留成功结果及失败槽位', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ b64_json: 'aW1hZ2U=' }] })))
      .mockResolvedValueOnce(new Response('Rejected', { status: 400 }))
    const result = await callImageApi({ settings: settings('agnes'), prompt: 'A circle', params: { ...DEFAULT_PARAMS, n: 2 }, inputImageDataUrls: [] })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.images).toHaveLength(1)
    expect(result.failedRequests).toEqual([{ requestIndex: 1, error: 'Rejected' }])
  })

  it.each(['grok', 'openai'])('%s 的 Grok 网关错误仅重试一次，使用相同的请求', async (provider) => {
    vi.useFakeTimers()
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('Bad gateway', { status: 502 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ b64_json: 'aW1hZ2U=' }] })))
    const request = callImageApi({ settings: settings(provider, { model: 'grok-imagine-image-2.0' }), prompt: 'A circle', params: DEFAULT_PARAMS, inputImageDataUrls: [] })
    await vi.advanceTimersByTimeAsync(1000)
    expect((await request).images).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]).toEqual(fetchMock.mock.calls[0])
  })

  it('取消 Grok 重试等待后不补发请求', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Bad gateway', { status: 502 }))
    const request = expect(callImageApi({ settings: settings('grok'), prompt: 'A circle', params: DEFAULT_PARAMS, inputImageDataUrls: [], signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(100)
    controller.abort()
    await vi.advanceTimersByTimeAsync(1000)
    await request
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
