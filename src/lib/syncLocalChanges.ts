import { hashEntity } from './syncModel'

/** 网络传输期间的本机编辑优先保留，仍以已发布快照作为下次同步的基线。 */
export function preserveSyncLocalChanges<T extends { id: string }>(incoming: T[], previous: T[], current: T[]) {
  const items = new Map(incoming.map((item) => [item.id, item]))
  const before = new Map(previous.map((item) => [item.id, item]))
  const after = new Set(current.map((item) => item.id))
  for (const item of previous) {
    if (!after.has(item.id)) items.delete(item.id)
  }
  for (const item of current) {
    const original = before.get(item.id)
    if (!original || hashEntity(original) !== hashEntity(item)) items.set(item.id, item)
  }
  return Array.from(items.values())
}
