import type {
  AgentConversation,
  ApiProfile,
  AppSettings,
  CustomProviderDefinition,
  FavoriteCollection,
  TaskRecord,
} from '../types'
import { isEmptyAgentConversation, normalizeAgentConversations } from '../lib/agentConversationState'
import { getPersistableAgentConversations } from '../lib/agentResponseState'
import { updateDataProgress } from '../lib/dataProgress'
import { getAllAgentConversations, getAllImageIds, getAllTasks, putImage } from '../lib/db'
import { getExistingImageIds, payloadToDataUrl } from '../lib/dbTauri'
import { readLocalImageBytes } from '../lib/exportImages'
import { cacheImage } from '../lib/imageCache'
import { collectReferencedImageIds } from '../lib/imageReferences'
import { isTauri } from '../lib/platform'
import {
  getPresetConfig,
  getPresetProfileIds,
  isPresetConfigDeletionPrevented,
  isPresetProviderDeletionPrevented,
} from '../lib/presetConfig'
import { sha256HexAsync } from '../lib/syncCrypto'
import { preserveSyncLocalChanges } from '../lib/syncLocalChanges'
import { isTaskActive } from '../lib/taskState'
import {
  blobHashToRemoteKey,
  diffEntityMap,
  diffSingleton,
  extractSyncSettingsPreferences,
  hashEntity,
  resolveEntityMap,
  resolveSingleton,
  SYNC_FORMAT_VERSION,
  type SyncBaseline,
  type SyncDeltaFile,
  type SyncEntityRecord,
  type SyncImageMeta,
} from '../lib/syncModel'
import type { LocalSyncState } from '../lib/syncStateStorage'
import type { SyncStorage } from '../lib/syncStorage'
import { isHttpUrl } from '../providers/imagePipeline'
import { BUILT_IN_PROVIDER_IDS, hasOnlyDefaultProfiles } from '../providers/profileConfig'
import { deleteUnreferencedImageIds } from '../store/helpers'
import { getPersistableTask } from '../store/persistence'
import {
  LOCAL_ONLY_SETTING_KEYS,
  normalizeSettings,
  pickSettingFields,
  stripProfileDefaultFlag,
} from '../store/settingsSchema'
import { useStore } from '../store/state'
import { BLOB_HASH_RE, runWithConcurrency, type RemoteDomainPull } from './cloudSyncRemote'
import {
  applyTaskDomainState,
  isSamePresetTarget,
  sanitizeIncomingTask,
  syncPresetVisibility,
  validateIncomingSettingsSafety,
} from './dataApply'

export interface TaskDomainApplyPayload {
  localSnapshot: Pick<ReturnType<typeof useStore.getState>, 'tasks' | 'favoriteCollections' | 'defaultFavoriteCollectionId' | 'agentConversations'>
  tasks: TaskRecord[]
  tasksToPut: TaskRecord[]
  deletedTaskIds: string[]
  preDownloadTasksById: Map<string, TaskRecord>
  favoriteCollections: FavoriteCollection[]
  defaultFavoriteCollectionId: string | null
  agentConversations: AgentConversation[]
  deletedConversationIds: string[]
  preDownloadConversationsById: Map<string, AgentConversation>
  remoteUpdatedTaskIds: Set<string>
  remoteUpdatedConversationIds: Set<string>
  imageSourceUrlsPatch: Record<string, string>
  importedImageIds: string[]
}

export interface TaskDomainReconcileResult {
  baselinePatch: Pick<SyncBaseline, 'tasks' | 'favoriteCollections' | 'favoriteMeta' | 'agentConversations'>
  applyPayload: TaskDomainApplyPayload
  outboundDelta: SyncDeltaFile | null
  uploadedTasks: number
  downloadedTasks: number
  uploadedImages: number
  downloadedImages: number
  hasEntityChanges: boolean
  activeRemoteImages: Record<string, SyncImageMeta>
  cloudBlobsToDelete: string[]
}

export interface SettingsDomainReconcileResult {
  baselinePatch: Pick<SyncBaseline, 'profiles' | 'customProviders' | 'settingsPrefs'>
  mergedSettings: AppSettings | null
  settingsUpdated: boolean
  outboundDelta: SyncDeltaFile | null
}

function hasAnyEntityRecord<T>(map: Record<string, SyncEntityRecord<T>> | undefined): boolean {
  return Boolean(map && Object.keys(map).length > 0)
}

function sanitizeRemoteProfilesMap(
  raw: Record<string, SyncEntityRecord<ApiProfile>> | undefined,
): Record<string, SyncEntityRecord<ApiProfile>> {
  if (!raw) return {}
  const out: Record<string, SyncEntityRecord<ApiProfile>> = {}
  for (const [id, rec] of Object.entries(raw)) {
    out[id] = rec.value ? { ...rec, value: stripProfileDefaultFlag(rec.value) } : rec
  }
  return out
}

function applyProfileOrder(profiles: ApiProfile[], order: string[] | undefined): ApiProfile[] {
  if (!order?.length) return profiles
  const rank = new Map(order.map((id, idx) => [id, idx]))
  return [...profiles].sort((a, b) => {
    const ra = rank.get(a.id)
    const rb = rank.get(b.id)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return 0
  })
}

export async function reconcileTaskDomainAndImages({
  storage,
  taskPull,
  localSync,
  activeVaultId,
  needFullBlobVerify,
  concurrency,
  signal,
  bumpHlc,
  knownRemoteBlobs,
  favoriteCollections,
  defaultFavoriteCollectionId,
  imageSourceUrls,
  selectedTaskIds,
  deletionChanges,
  onBlobConfirmed,
}: {
  storage: SyncStorage
  taskPull: RemoteDomainPull
  localSync: LocalSyncState
  activeVaultId: string | null
  needFullBlobVerify: boolean
  concurrency: number
  signal: AbortSignal
  bumpHlc: () => string
  knownRemoteBlobs: Set<string>
  favoriteCollections: FavoriteCollection[]
  defaultFavoriteCollectionId: string | null
  imageSourceUrls: Record<string, string>
  selectedTaskIds?: Set<string>
  deletionChanges?: { tasks: string[]; agentConversations: string[] }
  onBlobConfirmed?: (images: Record<string, SyncImageMeta>) => Promise<void>
}): Promise<TaskDomainReconcileResult> {
  const localSnapshot = useStore.getState()
  const storedTasks = (await getAllTasks())
    .filter((task) => !isTaskActive(task))
    .map(getPersistableTask)
  const storedConversations = getPersistableAgentConversations(
    normalizeAgentConversations(await getAllAgentConversations()).filter((conv) => !isEmptyAgentConversation(conv) && !conv.rounds.some((round) => round.status === 'running')),
  )
  const localTaskMap = Object.fromEntries(storedTasks.map((t) => [t.id, t]))
  if (selectedTaskIds && Array.from(selectedTaskIds).some((id) => !localTaskMap[id])) {
    throw new Error('选中的任务尚未保存或已被删除，请刷新后重试。')
  }
  const preDownloadTasksById = new Map(storedTasks.map((t) => [t.id, t]))
  const localFavMap = Object.fromEntries(favoriteCollections.map((c) => [c.id, c]))
  const localConvMap = Object.fromEntries(storedConversations.map((c) => [c.id, c]))
  const preDownloadConversationsById = new Map(storedConversations.map((c) => [c.id, c]))

  // 仅对显式删除标记生成墓碑，绝不从本地缺少记录反推删除
  const localTaskDiff = diffEntityMap(localTaskMap, localSync.baseline.tasks, bumpHlc, localSync.pendingDeletes.tasks)
  const localFavDiff = diffEntityMap(localFavMap, localSync.baseline.favoriteCollections, bumpHlc, localSync.pendingDeletes.favoriteCollections)
  const localFavMetaDiff = diffSingleton(
    { defaultFavoriteCollectionId },
    localSync.baseline.favoriteMeta,
    bumpHlc,
  )
  const localConvDiff = diffEntityMap(localConvMap, localSync.baseline.agentConversations, bumpHlc, localSync.pendingDeletes.agentConversations)

  const taskRes = resolveEntityMap(localTaskMap, localSync.baseline.tasks, localTaskDiff, taskPull.changes.tasks, { preferRemoteOnFirstSyncConflict: true })
  const favRes = resolveEntityMap(localFavMap, localSync.baseline.favoriteCollections, localFavDiff, taskPull.changes.favoriteCollections, { preferRemoteOnFirstSyncConflict: true })
  const favMetaRes = resolveSingleton(
    { defaultFavoriteCollectionId },
    localSync.baseline.favoriteMeta,
    localFavMetaDiff,
    taskPull.changes.favoriteMeta,
  )
  const convRes = resolveEntityMap(localConvMap, localSync.baseline.agentConversations, localConvDiff, taskPull.changes.agentConversations, { preferRemoteOnFirstSyncConflict: true })
  const favoriteMetaBaseline = (selectedTaskIds || deletionChanges) && favMetaRes.outbound ? localSync.baseline.favoriteMeta : favMetaRes.baseline

  if (selectedTaskIds) {
    const favoriteIds = new Set(storedTasks.filter((task) => selectedTaskIds.has(task.id))
      .flatMap((task) => task.favoriteCollectionIds ?? (task.isFavorite && defaultFavoriteCollectionId ? [defaultFavoriteCollectionId] : [])))
    // 未发布的本机变更保留原基线，后续完整同步仍会检测并上传。
    for (const [result, baseline, ids] of [
      [taskRes, localSync.baseline.tasks, selectedTaskIds],
      [favRes, localSync.baseline.favoriteCollections, favoriteIds],
      [convRes, localSync.baseline.agentConversations, new Set<string>()],
    ] as const) {
      for (const id of Object.keys(result.outbound)) {
        if (ids.has(id)) continue
        delete result.outbound[id]
        if (baseline[id]) result.baseline[id] = baseline[id]
        else delete result.baseline[id]
      }
    }
    if (favMetaRes.outbound) {
      favMetaRes.outbound = undefined
    }
  }

  if (deletionChanges) {
    for (const [result, baseline, ids] of [
      [taskRes, localSync.baseline.tasks, new Set(deletionChanges.tasks)],
      [favRes, localSync.baseline.favoriteCollections, new Set<string>()],
      [convRes, localSync.baseline.agentConversations, new Set(deletionChanges.agentConversations)],
    ] as const) {
      for (const [id, record] of Object.entries(result.outbound)) {
        if (record.deleted || ids.has(id)) continue
        delete result.outbound[id]
        if (baseline[id]) result.baseline[id] = baseline[id]
        else delete result.baseline[id]
      }
    }
    favMetaRes.outbound = undefined
  }

  const sanitizedTasksMap: Record<string, TaskRecord> = {}
  for (const [id, task] of Object.entries(taskRes.items)) {
    sanitizedTasksMap[id] = sanitizeIncomingTask(task)
  }
  const mergedTasksList = Object.values(sanitizedTasksMap).sort((a, b) => b.createdAt - a.createdAt)
  const deletedTaskIds = Object.keys(localTaskMap).filter((id) => !(id in sanitizedTasksMap))
  const deletedConversationIds = Object.keys(localConvMap).filter((id) => !(id in convRes.items))
  const tasksToPut = Array.from(taskRes.remoteUpdatedIds)
    .map((id) => sanitizedTasksMap[id])
    .filter((task): task is TaskRecord => Boolean(task))

  const mergedFavoriteCollections = Object.values(favRes.items).sort((a, b) => a.createdAt - b.createdAt)
  const mergedAgentConversations = normalizeAgentConversations(Object.values(convRes.items))
    .filter((conv) => !isEmptyAgentConversation(conv))
    .sort((a, b) => b.updatedAt - a.updatedAt)

  const remoteImagesMap: Record<string, SyncImageMeta> = {
    ...localSync.remoteImages,
    ...taskPull.changes.images,
  }
  const outboundReferencedImageIds = collectReferencedImageIds(
    Object.values(taskRes.outbound).map((r) => r.value).filter((v): v is TaskRecord => Boolean(v)),
    Object.values(convRes.outbound).map((r) => r.value).filter((v): v is AgentConversation => Boolean(v)),
  )
  const allMergedReferencedIds = collectReferencedImageIds(mergedTasksList, mergedAgentConversations)
  const allReferencedList = Array.from(new Set([...outboundReferencedImageIds, ...allMergedReferencedIds]))
  const localImageIds = isTauri
    ? await getExistingImageIds(allReferencedList)
    : new Set(await getAllImageIds())

  const imageSourceUrlsPatch: Record<string, string> = {}
  for (const id of allMergedReferencedIds) {
    const remoteSourceUrl = remoteImagesMap[id]?.sourceUrl
    if (isHttpUrl(remoteSourceUrl) && !imageSourceUrls[id]) {
      imageSourceUrlsPatch[id] = remoteSourceUrl
    }
  }

  const imagesToUploadMeta: Record<string, SyncImageMeta> = {}
  const uploadSourceIds = selectedTaskIds
    ? collectReferencedImageIds(mergedTasksList.filter((task) => selectedTaskIds.has(task.id)), [])
    : needFullBlobVerify && !deletionChanges ? allMergedReferencedIds : outboundReferencedImageIds
  const uploadCandidates = Array.from(uploadSourceIds).filter((id) => localImageIds.has(id))
  const missingOutboundImageIds = Array.from(outboundReferencedImageIds).filter(
    (id) => !localImageIds.has(id) && !remoteImagesMap[id],
  )
  if (missingOutboundImageIds.length) {
    throw new Error(`本机缺少待上传任务引用的图片文件（${missingOutboundImageIds[0].slice(0, 12)}），同步已中止。`)
  }

  let uploadedImages = 0
  if (uploadCandidates.length) {
    let uploadedDone = 0
    const pendingBlobs = new Map<string, Promise<void>>()
    updateDataProgress('上传图片', 0, uploadCandidates.length, 'image')
    await runWithConcurrency(uploadCandidates, concurrency, signal, async (imageId, workerSignal) => {
      const binary = await readLocalImageBytes(imageId)
      if (!binary) {
        if (!remoteImagesMap[imageId]) {
          throw new Error(`本机缺少待上传任务引用的图片文件（${imageId.slice(0, 12)}），同步已中止。`)
        }
        return
      }
      const blobHash = await sha256HexAsync(binary.bytes)
      const effectiveSourceUrl = imageSourceUrls[imageId]
        || imageSourceUrlsPatch[imageId]
        || remoteImagesMap[imageId]?.sourceUrl
      const meta: SyncImageMeta = {
        id: imageId,
        blobHash,
        mime: binary.mime,
        width: binary.width,
        height: binary.height,
        source: binary.source,
        createdAt: binary.createdAt,
        ...(isHttpUrl(effectiveSourceUrl) ? { sourceUrl: effectiveSourceUrl } : {}),
      }
      if (outboundReferencedImageIds.has(imageId) || !remoteImagesMap[imageId]) {
        imagesToUploadMeta[imageId] = meta
      }
      remoteImagesMap[imageId] = meta

      if (!knownRemoteBlobs.has(blobHash)) {
        let pending = pendingBlobs.get(blobHash)
        if (!pending) {
          pending = (async () => {
            const remoteKey = blobHashToRemoteKey(blobHash)
            const exists = await storage.head(remoteKey, workerSignal)
            if (!exists) {
              await storage.put(remoteKey, binary.bytes, binary.mime || 'application/octet-stream', workerSignal)
              uploadedImages++
            }
            knownRemoteBlobs.add(blobHash)
            await onBlobConfirmed?.(remoteImagesMap)
          })()
          pendingBlobs.set(blobHash, pending)
        }
        await pending
      }
      updateDataProgress('上传图片', ++uploadedDone, uploadCandidates.length, 'image')
    })
  }

  const missingImageMetas = Array.from(allMergedReferencedIds)
    .filter((id) => !localImageIds.has(id))
    .map((id) => remoteImagesMap[id])
    .filter((meta): meta is SyncImageMeta => Boolean(meta?.blobHash))

  let downloadedImages = 0
  const importedImageIds: string[] = []
  if (missingImageMetas.length) {
    let downloadDone = 0
    updateDataProgress('下载图片', 0, missingImageMetas.length, 'image')
    await runWithConcurrency(missingImageMetas, concurrency, signal, async (meta, workerSignal) => {
      const remoteKey = blobHashToRemoteKey(meta.blobHash)
      const bytes = await storage.get(remoteKey, workerSignal)
      if (!bytes) throw new Error(`云端缺少图片文件（${meta.blobHash.slice(0, 12)}），同步已中止。`)
      const actualHash = await sha256HexAsync(bytes)
      if (actualHash !== meta.blobHash) {
        throw new Error(`云端图片文件校验失败（${meta.blobHash.slice(0, 12)}），文件可能已损坏。`)
      }
      const dataUrl = payloadToDataUrl(meta.mime, bytes)
      await putImage({
        id: meta.id,
        dataUrl,
        createdAt: meta.createdAt,
        source: meta.source,
        width: meta.width,
        height: meta.height,
      })
      cacheImage(meta.id, dataUrl)
      if (isHttpUrl(meta.sourceUrl)) {
        imageSourceUrlsPatch[meta.id] = meta.sourceUrl
      }
      knownRemoteBlobs.add(meta.blobHash)
      importedImageIds.push(meta.id)
      downloadedImages++
      updateDataProgress('下载图片', ++downloadDone, missingImageMetas.length, 'image')
    })
  }

  const hasOutboundTasks = hasAnyEntityRecord(taskRes.outbound)
    || hasAnyEntityRecord(favRes.outbound)
    || Boolean(favMetaRes.outbound)
    || hasAnyEntityRecord(convRes.outbound)
    || Object.keys(imagesToUploadMeta).length > 0

  const outboundDelta: SyncDeltaFile | null = hasOutboundTasks
    ? {
      formatVersion: SYNC_FORMAT_VERSION,
      kind: 'delta',
      deviceId: localSync.deviceId,
      ...(activeVaultId ? { vaultId: activeVaultId } : {}),
      hlc: bumpHlc(),
      createdAt: Date.now(),
      changes: {
        tasks: taskRes.outbound,
        favoriteCollections: favRes.outbound,
        ...(favMetaRes.outbound ? { favoriteMeta: favMetaRes.outbound } : {}),
        agentConversations: convRes.outbound,
        images: imagesToUploadMeta,
      },
    }
    : null

  // 基线完整时清理未引用原图；已确认存在的孤立文件可在中断后继续处理。
  let cloudBlobsToDelete: string[] = []
  const hasOutboundRecordDeletion = Object.values(taskRes.outbound).some((rec) => rec.deleted)
    || Object.values(convRes.outbound).some((rec) => rec.deleted)
  if (Object.keys(localSync.remoteImages).length) {
    const allLiveBaselinePresent = Object.entries(taskRes.baseline).every(([id, entry]) => entry.deleted || id in sanitizedTasksMap)
      && Object.entries(convRes.baseline).every(([id, entry]) => entry.deleted || id in convRes.items)
    if (allLiveBaselinePresent) {
      const survivingBlobHashes = new Set<string>()
      for (const id of allMergedReferencedIds) {
        const hash = remoteImagesMap[id]?.blobHash?.toLowerCase()
        if (hash) survivingBlobHashes.add(hash)
      }
      const unreferencedHashes = new Set<string>()
      for (const meta of Object.values(localSync.remoteImages)) {
        const hash = meta?.blobHash?.toLowerCase()
        if (hash && BLOB_HASH_RE.test(hash) && !survivingBlobHashes.has(hash) && (hasOutboundRecordDeletion || knownRemoteBlobs.has(hash))) {
          unreferencedHashes.add(hash)
        }
      }
      cloudBlobsToDelete = Array.from(unreferencedHashes)
    }
  }

  const activeRemoteImages: Record<string, SyncImageMeta> = {}
  for (const id of allMergedReferencedIds) {
    if (remoteImagesMap[id]) activeRemoteImages[id] = remoteImagesMap[id]
  }

  return {
    baselinePatch: {
      tasks: taskRes.baseline,
      favoriteCollections: favRes.baseline,
      favoriteMeta: favoriteMetaBaseline,
      agentConversations: convRes.baseline,
    },
    applyPayload: {
      localSnapshot,
      tasks: mergedTasksList,
      tasksToPut,
      deletedTaskIds,
      preDownloadTasksById,
      favoriteCollections: mergedFavoriteCollections,
      defaultFavoriteCollectionId: favMetaRes.value.defaultFavoriteCollectionId,
      agentConversations: mergedAgentConversations,
      deletedConversationIds,
      preDownloadConversationsById,
      remoteUpdatedTaskIds: taskRes.remoteUpdatedIds,
      remoteUpdatedConversationIds: convRes.remoteUpdatedIds,
      imageSourceUrlsPatch,
      importedImageIds,
    },
    outboundDelta,
    uploadedTasks: Object.values(taskRes.outbound).filter((rec) => !rec.deleted).length,
    downloadedTasks: taskRes.remoteUpdatedIds.size,
    uploadedImages,
    downloadedImages,
    hasEntityChanges: taskRes.changed || favRes.changed || favMetaRes.changed || convRes.changed,
    activeRemoteImages,
    cloudBlobsToDelete,
  }
}

export async function applySyncedTaskDomain(payload: TaskDomainApplyPayload): Promise<void> {
  const current = useStore.getState()
  const taskMap = new Map(preserveSyncLocalChanges(payload.tasks, payload.localSnapshot.tasks, current.tasks).map((task) => [task.id, task]))
  for (const task of current.tasks) {
    if (isTaskActive(task)) taskMap.set(task.id, task)
  }
  const conversations = new Map(preserveSyncLocalChanges(payload.agentConversations, payload.localSnapshot.agentConversations, current.agentConversations).map((conv) => [conv.id, conv]))
  for (const conv of current.agentConversations) {
    if (conv.rounds.some((round) => round.status === 'running')) conversations.set(conv.id, conv)
  }
  const agentConversations = Array.from(conversations.values())
  const conversationIds = new Set(agentConversations.map((item) => item.id))
  await applyTaskDomainState({
    tasks: Array.from(taskMap.values()).sort((a, b) => b.createdAt - a.createdAt),
    tasksToPut: payload.tasksToPut.flatMap((task) => taskMap.has(task.id) ? [taskMap.get(task.id)!] : []),
    deletedTaskIds: payload.deletedTaskIds.filter((id) => !taskMap.has(id)),
    favoriteCollections: preserveSyncLocalChanges(payload.favoriteCollections, payload.localSnapshot.favoriteCollections, current.favoriteCollections),
    defaultFavoriteCollectionId: current.defaultFavoriteCollectionId === payload.localSnapshot.defaultFavoriteCollectionId ? payload.defaultFavoriteCollectionId : current.defaultFavoriteCollectionId,
    agentConversations,
    deletedConversationIds: payload.deletedConversationIds.filter((id) => !conversationIds.has(id)),
    preserveLocalChangesSince: current,
    hiddenTaskIdsToAdd: payload.remoteUpdatedTaskIds,
    hiddenConversationIdsToAdd: payload.remoteUpdatedConversationIds,
    imageSourceUrlsPatch: payload.imageSourceUrlsPatch,
    importedImageIds: payload.importedImageIds,
  })

  // 仅清理本次远端删除任务/会话释放、且本地不再被引用的图片
  if (payload.deletedTaskIds.length || payload.deletedConversationIds.length) {
    const releasedTasks = payload.deletedTaskIds
      .map((id) => payload.preDownloadTasksById.get(id))
      .filter((t): t is TaskRecord => Boolean(t))
    const releasedConvs = payload.deletedConversationIds
      .map((id) => payload.preDownloadConversationsById.get(id))
      .filter((c): c is AgentConversation => Boolean(c))
    const releasedImageIds = Array.from(collectReferencedImageIds(releasedTasks, releasedConvs))
    if (releasedImageIds.length) await deleteUnreferencedImageIds(releasedImageIds)
  }
}

export function reconcileSettingsDomain({
  rawSettings,
  settingsPull,
  localSync,
  activeVaultId,
  bumpHlc,
}: {
  rawSettings: AppSettings
  settingsPull: RemoteDomainPull
  localSync: LocalSyncState
  activeVaultId: string | null
  bumpHlc: () => string
}): SettingsDomainReconcileResult {
  const currentSettings = normalizeSettings(rawSettings)
  const presetConfig = getPresetConfig()
  const presetProfileIds = getPresetProfileIds()
  const deletionPrevented = isPresetConfigDeletionPrevented()

  const rawRemoteProfiles = sanitizeRemoteProfilesMap(settingsPull.changes.profiles)
  const remoteProfiles: Record<string, SyncEntityRecord<ApiProfile>> = {}
  for (const [id, rec] of Object.entries(rawRemoteProfiles)) {
    if (deletionPrevented && rec.deleted && presetProfileIds.has(id)) continue
    remoteProfiles[id] = rec
  }

  const rawRemoteProviders = settingsPull.changes.customProviders ?? {}
  const remoteProviders: Record<string, SyncEntityRecord<CustomProviderDefinition>> = {}
  for (const [id, rec] of Object.entries(rawRemoteProviders)) {
    if (rec.deleted && isPresetProviderDeletionPrevented(id, currentSettings.profiles)) continue
    remoteProviders[id] = rec
  }

  const hasRemoteProfiles = Object.values(remoteProfiles).some((rec) => !rec.deleted && rec.value)
  const isFirstSettingsSync = Object.keys(localSync.baseline.profiles).length === 0
  // 首次同步且云端已有配置时忽略本机默认空占位配置，直接以云端为准
  const skipDefaultEmptyLocalProfile = isFirstSettingsSync
    && hasRemoteProfiles
    && hasOnlyDefaultProfiles(currentSettings)
    && !currentSettings.profiles[0]?.isDefault
    && currentSettings.customProviders.length === 0

  const localProfiles = skipDefaultEmptyLocalProfile
    ? {}
    : Object.fromEntries(currentSettings.profiles.map((p) => [p.id, stripProfileDefaultFlag(p)]))
  const localProviders = Object.fromEntries(currentSettings.customProviders.map((p) => [p.id, p]))
  const localPrefs = extractSyncSettingsPreferences(currentSettings)

  const localProfileDiff = diffEntityMap(localProfiles, localSync.baseline.profiles, bumpHlc, localSync.pendingDeletes.profiles)
  const localProviderDiff = diffEntityMap(localProviders, localSync.baseline.customProviders, bumpHlc, localSync.pendingDeletes.customProviders)
  const localPrefsDiff = diffSingleton(localPrefs, localSync.baseline.settingsPrefs, bumpHlc)

  const profileRes = resolveEntityMap(localProfiles, localSync.baseline.profiles, localProfileDiff, remoteProfiles, { preferRemoteOnFirstSyncConflict: true })
  const providerRes = resolveEntityMap(localProviders, localSync.baseline.customProviders, localProviderDiff, remoteProviders, { preferRemoteOnFirstSyncConflict: true })
  const prefsRes = resolveSingleton(localPrefs, localSync.baseline.settingsPrefs, localPrefsDiff, settingsPull.changes.settingsPrefs)

  const nextProviders = Object.values(providerRes.items)
  const validProviderIds = new Set([...BUILT_IN_PROVIDER_IDS, ...nextProviders.map((p) => p.id)])
  const sanitizedProfilesMap: Record<string, ApiProfile> = {}
  for (const [id, profile] of Object.entries(profileRes.items)) {
    sanitizedProfilesMap[id] = validProviderIds.has(profile.provider)
      ? profile
      : { ...profile, provider: 'openai' }
  }
  validateIncomingSettingsSafety(Object.values(sanitizedProfilesMap), nextProviders)

  // 首次打开升级后的预置部署并同步时，同目标预置保留云端密钥与所选模型，同时保留本端最新预置参数
  let presetRefreshed = false
  if (isFirstSettingsSync && presetConfig?.profiles.length) {
    for (const preset of presetConfig.profiles) {
      const incoming = sanitizedProfilesMap[preset.id]
      if (!incoming || !isSamePresetTarget(preset, incoming)) continue
      const refreshed = {
        ...stripProfileDefaultFlag(preset),
        apiKey: incoming.apiKey,
        selectedModel: incoming.selectedModel ?? preset.selectedModel,
      }
      if (hashEntity(refreshed) !== hashEntity(incoming)) {
        sanitizedProfilesMap[preset.id] = refreshed
        presetRefreshed = true
      }
    }
  }

  const nextProfiles = applyProfileOrder(Object.values(sanitizedProfilesMap), prefsRes.value.profileOrder)
  const settingsUpdated = profileRes.changed || providerRes.changed || prefsRes.changed || presetRefreshed
  const mergedSettings = settingsUpdated
    ? normalizeSettings({
      ...currentSettings,
      ...prefsRes.value,
      customProviders: nextProviders,
      profiles: nextProfiles.length ? nextProfiles : currentSettings.profiles,
      ...pickSettingFields(currentSettings, LOCAL_ONLY_SETTING_KEYS),
    })
    : null

  const hasOutboundSettings = hasAnyEntityRecord(profileRes.outbound)
    || hasAnyEntityRecord(providerRes.outbound)
    || Boolean(prefsRes.outbound)

  const outboundDelta: SyncDeltaFile | null = hasOutboundSettings
    ? {
      formatVersion: SYNC_FORMAT_VERSION,
      kind: 'delta',
      deviceId: localSync.deviceId,
      ...(activeVaultId ? { vaultId: activeVaultId } : {}),
      hlc: bumpHlc(),
      createdAt: Date.now(),
      changes: {
        tasks: {},
        favoriteCollections: {},
        agentConversations: {},
        images: {},
        profiles: profileRes.outbound,
        customProviders: providerRes.outbound,
        ...(prefsRes.outbound ? { settingsPrefs: prefsRes.outbound } : {}),
      },
    }
    : null

  return {
    baselinePatch: {
      profiles: profileRes.baseline,
      customProviders: providerRes.baseline,
      settingsPrefs: prefsRes.baseline,
    },
    mergedSettings,
    settingsUpdated,
    outboundDelta,
  }
}

export function applySyncedSettingsAndCalibrateBaseline(
  mergedSettings: AppSettings,
  baseline: SyncBaseline,
  previousSettings: AppSettings,
): SyncBaseline {
  const currentSettings = normalizeSettings(useStore.getState().settings)
  const previous = normalizeSettings(previousSettings)
  const localChanges = Object.fromEntries(Object.entries(currentSettings).filter(([key, value]) => key !== 'profiles' && key !== 'customProviders'
    && hashEntity(value ?? null) !== hashEntity(previous[key as keyof AppSettings] ?? null)))
  const profiles = preserveSyncLocalChanges(mergedSettings.profiles, previous.profiles, currentSettings.profiles)
  const customProviders = preserveSyncLocalChanges(mergedSettings.customProviders, previous.customProviders, currentSettings.customProviders)
  syncPresetVisibility(
    Object.entries(baseline.profiles).map(([id, entry]) => [id, Boolean(entry.deleted)]),
    Object.entries(baseline.customProviders).map(([id, entry]) => [id, Boolean(entry.deleted)]),
  )
  useStore.getState().setSettings({ ...mergedSettings, ...localChanges, profiles, customProviders })
  const settled = normalizeSettings(useStore.getState().settings)

  const calibratedProfiles = { ...baseline.profiles }
  for (const profile of settled.profiles) {
    const existing = calibratedProfiles[profile.id]
    if (existing && hashEntity(previous.profiles.find((item) => item.id === profile.id) ?? null) === hashEntity(currentSettings.profiles.find((item) => item.id === profile.id) ?? null)) {
      calibratedProfiles[profile.id] = { hlc: existing.hlc, hash: hashEntity(stripProfileDefaultFlag(profile)) }
    }
  }
  const calibratedProviders = { ...baseline.customProviders }
  for (const provider of settled.customProviders) {
    const existing = calibratedProviders[provider.id]
    if (existing && hashEntity(previous.customProviders.find((item) => item.id === provider.id) ?? null) === hashEntity(currentSettings.customProviders.find((item) => item.id === provider.id) ?? null)) {
      calibratedProviders[provider.id] = { hlc: existing.hlc, hash: hashEntity(provider) }
    }
  }
  return {
    ...baseline,
    profiles: calibratedProfiles,
    customProviders: calibratedProviders,
    settingsPrefs: baseline.settingsPrefs && hashEntity(extractSyncSettingsPreferences(previous)) === hashEntity(extractSyncSettingsPreferences(currentSettings))
      ? { ...baseline.settingsPrefs, hash: hashEntity(extractSyncSettingsPreferences(settled)) }
      : baseline.settingsPrefs,
  }
}
