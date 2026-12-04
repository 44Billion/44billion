import {
  NOSTRDB_REMOVAL_AUDIT_BY_AT,
  NOSTRDB_REMOVAL_AUDIT_MAX_BYTES,
  NOSTRDB_REMOVAL_AUDIT_MAX_ENTRIES,
  NOSTRDB_REMOVAL_AUDIT_STATE_KEY,
  NOSTRDB_REMOVAL_AUDIT_STATE_STORE,
  NOSTRDB_REMOVAL_AUDIT_STORE,
  NOSTRDB_REMOVAL_AUDIT_TTL_MS
} from '#constants/storage-schema.js'
import { run } from '#services/idb/browser/index.js'

const DAY_MS = 24 * 60 * 60 * 1000
const encoder = new TextEncoder()

export const REMOVAL_AUDIT_SOURCES = Object.freeze([
  'app-remove',
  'replaceable-merge',
  'personal-copy-crdt',
  'deletion-request',
  'deletion-request-prune',
  'expiration',
  'hearsay-prune',
  'chunk-purge',
  'chunk-invalid',
  'unclaimed-app-data',
  'app-data-cleanup',
  'cache-eviction'
])

const SOURCE_SET = new Set(REMOVAL_AUDIT_SOURCES)
const TARGET_TYPES = new Set(['e', 'a'])

function normalizedString (value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : ''
}

function normalizeTargets (stored, targets) {
  const eventId = stored?.event?.id
  const normalized = Array.isArray(targets)
    ? targets
      .filter(target => Array.isArray(target) && target.length === 2)
      .map(([type, value]) => [type, normalizedString(value, 2048)])
      .filter(([type, value]) => TARGET_TYPES.has(type) && value)
    : []
  if (normalized.length) return normalized
  return eventId ? [['e', eventId]] : []
}

function recordBytes (record) {
  return encoder.encode(JSON.stringify(record)).byteLength
}

async function readState (db, tx) {
  const stored = await run('get', [NOSTRDB_REMOVAL_AUDIT_STATE_KEY], NOSTRDB_REMOVAL_AUDIT_STATE_STORE, null, { db, tx })
    .then(value => value.result)
  if (
    stored &&
    Number.isSafeInteger(stored.count) && stored.count >= 0 &&
    Number.isSafeInteger(stored.bytes) && stored.bytes >= 0 &&
    Number.isSafeInteger(stored.nextId) && stored.nextId > 0 &&
    Number.isFinite(stored.lastPrunedAt)
  ) return stored

  const records = await run('getAll', [], NOSTRDB_REMOVAL_AUDIT_STORE, null, { db, tx }).then(value => value.result)
  return {
    key: NOSTRDB_REMOVAL_AUDIT_STATE_KEY,
    count: records.length,
    bytes: records.reduce((sum, record) => sum + (Number(record.byteSize) || recordBytes(record)), 0),
    nextId: records.reduce((max, record) => Math.max(max, Number(record.id) || 0), 0) + 1,
    lastPrunedAt: 0
  }
}

function overAuditLimit (state) {
  return state.count > NOSTRDB_REMOVAL_AUDIT_MAX_ENTRIES || state.bytes > NOSTRDB_REMOVAL_AUDIT_MAX_BYTES
}

function pruneAuditByAt (tx, state, { range = null, shouldDelete = () => true } = {}) {
  const store = tx.objectStore(NOSTRDB_REMOVAL_AUDIT_STORE)
  const index = store.index(NOSTRDB_REMOVAL_AUDIT_BY_AT)
  return new Promise((resolve, reject) => {
    const req = index.openCursor(range)
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      try {
        const cursor = req.result
        if (!cursor || !shouldDelete()) { resolve(); return }
        const record = cursor.value
        const delReq = store.delete(cursor.primaryKey)
        delReq.onerror = () => reject(delReq.error)
        delReq.onsuccess = () => {
          try {
            state.count = Math.max(0, state.count - 1)
            state.bytes = Math.max(0, state.bytes - (Number(record.byteSize) || recordBytes(record)))
            if (!shouldDelete()) { resolve(); return }
            cursor.continue()
          } catch (error) {
            reject(error)
          }
        }
      } catch (error) {
        reject(error)
      }
    }
  })
}

// Runs inside the transaction that deleted the event. Any storage error must
// abort that transaction, keeping deletion and forensic provenance atomic.
export async function recordRemovalAudit ({
  db,
  tx,
  stored,
  appId = 'system',
  source,
  targets,
  now = Date.now()
}) {
  if (!SOURCE_SET.has(source)) throw new TypeError(`Invalid removal audit source: ${source}`)
  const targetList = normalizeTargets(stored, targets)
  if (!targetList.length || !stored?.event?.id) return

  const state = await readState(db, tx)
  if (now - state.lastPrunedAt >= DAY_MS) {
    await pruneAuditByAt(tx, state, {
      range: globalThis.IDBKeyRange.upperBound([
        now - NOSTRDB_REMOVAL_AUDIT_TTL_MS,
        Number.MAX_SAFE_INTEGER
      ])
    })
    state.lastPrunedAt = now
  }

  const records = targetList.map(([targetType, target]) => {
    const record = {
      id: state.nextId++,
      at: now,
      appId: normalizedString(appId, 512) || 'system',
      operation: 'delete-event',
      source,
      targetType,
      target,
      eventId: stored.event.id,
      resultCode: 'deleted',
      byteSize: 0
    }
    record.byteSize = recordBytes(record)
    const nextSize = recordBytes(record)
    if (nextSize !== record.byteSize) record.byteSize = nextSize
    return record
  })

  const addedBytes = records.reduce((sum, record) => sum + record.byteSize, 0)
  if (
    records.length > NOSTRDB_REMOVAL_AUDIT_MAX_ENTRIES ||
    addedBytes > NOSTRDB_REMOVAL_AUDIT_MAX_BYTES
  ) throw new Error('REMOVAL_AUDIT_LIMIT_EXCEEDED')

  for (const record of records) await run('put', [record], NOSTRDB_REMOVAL_AUDIT_STORE, null, { db, tx })
  state.count += records.length
  state.bytes += addedBytes

  if (overAuditLimit(state)) {
    await pruneAuditByAt(tx, state, { shouldDelete: () => overAuditLimit(state) })
  }

  await run('put', [{ ...state, key: NOSTRDB_REMOVAL_AUDIT_STATE_KEY }], NOSTRDB_REMOVAL_AUDIT_STATE_STORE, null, { db, tx })
}
