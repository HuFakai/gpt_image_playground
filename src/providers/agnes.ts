import type { ApiProfile } from '../types'
import { getAgnesImageSize } from '../lib/agnes'
import { buildProfileApiUrl, readClientDevProxyConfig } from '../lib/devProxy'
import { apiFetch } from '../lib/platform'
import { parseImagesApiResponse } from './openai'
import {
  assertImageInputPayloadSize, callConcurrentImageRequests, createTimedImageRequest,
  getApiErrorMessage, getDataUrlEncodedByteSize, type CallApiOptions, type CallApiResult,
} from './imagePipeline'

export async function callAgnesImageApi(opts: CallApiOptions, profile: ApiProfile): Promise<CallApiResult> {
  const callSingle = async (options: CallApiOptions): Promise<CallApiResult> => {
    const images = options.inputImageDataUrls
    const legacy = getAgnesImageSize(options.params.size)
    const body = {
      model: profile.model,
      prompt: options.prompt,
      size: options.params.resolution ?? legacy.size,
      ratio: options.params.aspect_ratio ?? legacy.ratio,
      ...(images.length
        ? { extra_body: { image: images, response_format: 'b64_json' } }
        : { return_base64: true }),
    }
    assertImageInputPayloadSize(images.reduce((sum, url) => sum + getDataUrlEncodedByteSize(url), 0))
    const request = createTimedImageRequest(profile.timeout, options.signal)
    try {
      const response = await apiFetch(buildProfileApiUrl(profile, 'images/generations', readClientDevProxyConfig(), false), {
        method: 'POST',
        headers: { Authorization: `Bearer ${profile.apiKey}`, 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(body),
        signal: request.controller.signal,
      })
      if (!response.ok) throw new Error(await getApiErrorMessage(response))
      const payload = await response.json()
      clearTimeout(request.timer)
      options.onResultReceived?.()
      return await parseImagesApiResponse(payload, 'image/png', options.signal, profile.timeout)
    } catch (err) {
      console.warn('Agnes 图像请求失败', err)
      throw err
    } finally {
      request.dispose()
    }
  }
  return opts.params.n > 1 ? callConcurrentImageRequests(opts, callSingle) : callSingle(opts)
}
