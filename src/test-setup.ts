import { vi } from 'vitest'

// Node's structuredClone cannot clone jsdom's Blob implementation. Preserve
// immutable Blob bytes while cloning record containers for fake-indexeddb.
const originalClone = globalThis.structuredClone
function cloneForIDB<T>(value: T): T {
  if (value instanceof Blob) return value.slice(0, value.size, value.type) as T
  if (Array.isArray(value)) return value.map(cloneForIDB) as T
  if (value && Object.getPrototypeOf(value) === Object.prototype) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneForIDB(item)])) as T
  return originalClone(value)
}
vi.stubGlobal('structuredClone', cloneForIDB)
