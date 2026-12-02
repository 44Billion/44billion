import { guardSignerRequest } from './signer-guard.js'
import { NIP07_BATCH_CODE } from './nostrdb.js'

export const MAX_OBFUSCATE_COALESCE_OPERATIONS = 64
export const MAX_OBFUSCATE_COALESCE_BYTES = 256 * 1024
export const DEFAULT_OBFUSCATE_COALESCE_WINDOW_MS = 4

const textEncoder = new TextEncoder()

function parseKind (raw) {
  if (typeof raw !== 'number' && !(typeof raw === 'string' && /^\d+$/.test(raw))) return null
  const kind = Number(raw)
  return Number.isSafeInteger(kind) && kind >= 0 && kind <= 0xffffffff ? kind : null
}

function operationBytes (value, scope) {
  return textEncoder.encode(value).byteLength + textEncoder.encode(scope).byteLength
}

export function isEligibleObfuscateRequest ({
  ns = [''],
  withSharedKey = null,
  method,
  params = [],
  context = ''
} = {}) {
  if (method !== 'obfuscate') return false
  if (withSharedKey || context) return false
  if (!Array.isArray(ns) || ns.length !== 1 || ns[0] !== '') return false
  if (!Array.isArray(params) || params.length !== 3) return false
  const [value, rawKind, scope] = params
  if (typeof value !== 'string' || typeof scope !== 'string') return false
  if (parseKind(rawKind) === null) return false
  return operationBytes(value, scope) <= MAX_OBFUSCATE_COALESCE_BYTES
}

async function runLimited (values, limit, fn) {
  const results = new Array(values.length)
  let index = 0
  const workers = Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (index < values.length) {
      const current = index++
      results[current] = await fn(values[current], current)
    }
  })
  await Promise.all(workers)
  return results
}

// Transparently coalesces bursts of app `window.nostr.obfuscate` calls from the
// same account/app into launcher-only `NIP07_BATCH / obfuscateMany` requests.
// Isolated single calls still take the regular single-request path.
export function createObfuscateCoalescer ({
  askVault,
  windowMs = DEFAULT_OBFUSCATE_COALESCE_WINDOW_MS,
  timeoutMs = 120000,
  setTimer = setTimeout,
  clearTimer = clearTimeout
} = {}) {
  const buckets = new Map()
  let disposed = false

  function flushBucket (bucketKey, bucket) {
    if (buckets.get(bucketKey) === bucket) buckets.delete(bucketKey)
    if (bucket.timer !== null) {
      clearTimer(bucket.timer)
      bucket.timer = null
    }
    const entries = [...bucket.uniqueOps.values()]
    if (!entries.length) return

    // Isolated single call: preserve exact single-request path.
    if (entries.length === 1 && entries[0].waiters.length === 1) {
      const waiter = entries[0].waiters[0]
      Promise.resolve()
        .then(() => waiter.singleFallback())
        .then(msg => waiter.resolve(msg), err => waiter.resolve({ error: err }))
      return
    }

    const operations = entries.map(entry => entry.op)
    const resolveFallback = async () => {
      const outcomes = await runLimited(entries, 4, async entry => {
        try {
          return await entry.waiters[0].singleFallback()
        } catch (error) {
          return { error }
        }
      })
      for (let i = 0; i < entries.length; i++) {
        for (const waiter of entries[i].waiters) waiter.resolve(outcomes[i])
      }
    }

    Promise.resolve()
      .then(() => askVault({
        code: NIP07_BATCH_CODE,
        payload: {
          pubkey: bucket.pubkey,
          method: 'obfuscateMany',
          operations
        }
      }, { timeout: timeoutMs }))
      .then(async response => {
        if (response?.error?.code === 'UNSUPPORTED_METHOD') {
          await resolveFallback()
          return
        }
        if (response?.error) {
          for (const entry of entries) {
            for (const waiter of entry.waiters) waiter.resolve({ error: response.error })
          }
          return
        }
        const results = response?.payload
        if (!Array.isArray(results) || results.length !== entries.length || results.some(v => typeof v !== 'string')) {
          const invalid = new Error('OBFUSCATE_BATCH_INVALID_RESULT')
          for (const entry of entries) {
            for (const waiter of entry.waiters) waiter.resolve({ error: invalid })
          }
          return
        }
        for (let i = 0; i < entries.length; i++) {
          const msg = { payload: results[i] }
          for (const waiter of entries[i].waiters) waiter.resolve(msg)
        }
      })
      .catch(async error => {
        if (error?.code === 'UNSUPPORTED_METHOD') {
          await resolveFallback()
          return
        }
        for (const entry of entries) {
          for (const waiter of entry.waiters) waiter.resolve({ error })
        }
      })
  }

  function enqueue ({
    pubkey,
    app,
    params,
    accountFlags,
    onSignerRequestAttention,
    singleFallback
  }) {
    guardSignerRequest({
      method: 'obfuscate',
      params,
      account: accountFlags,
      onAttention: onSignerRequestAttention
    })
    if (disposed) return Promise.resolve().then(() => singleFallback())

    const [value, rawKind, scope] = params
    const kind = parseKind(rawKind)
    const bytes = operationBytes(value, scope)
    const bucketKey = JSON.stringify([pubkey, app?.napp || ''])
    const opKey = JSON.stringify([kind, scope, value])

    let bucket = buckets.get(bucketKey)
    if (bucket && !bucket.uniqueOps.has(opKey)) {
      const wouldExceedCount = bucket.uniqueOps.size + 1 > MAX_OBFUSCATE_COALESCE_OPERATIONS
      const wouldExceedBytes = bucket.totalBytes + bytes > MAX_OBFUSCATE_COALESCE_BYTES
      if (wouldExceedCount || wouldExceedBytes) {
        flushBucket(bucketKey, bucket)
        bucket = null
      }
    }

    if (!bucket) {
      bucket = {
        pubkey,
        timer: null,
        uniqueOps: new Map(),
        totalBytes: 0
      }
      buckets.set(bucketKey, bucket)
    }

    return new Promise(resolve => {
      let entry = bucket.uniqueOps.get(opKey)
      if (!entry) {
        entry = { op: [value, String(kind), scope], bytes, waiters: [] }
        bucket.uniqueOps.set(opKey, entry)
        bucket.totalBytes += bytes
      }
      entry.waiters.push({ resolve, singleFallback })

      if (
        bucket.uniqueOps.size >= MAX_OBFUSCATE_COALESCE_OPERATIONS ||
        bucket.totalBytes >= MAX_OBFUSCATE_COALESCE_BYTES
      ) {
        flushBucket(bucketKey, bucket)
        return
      }
      if (bucket.timer === null) {
        bucket.timer = setTimer(() => flushBucket(bucketKey, bucket), windowMs)
      }
    })
  }

  function dispose () {
    disposed = true
    for (const [key, bucket] of [...buckets.entries()]) {
      buckets.delete(key)
      if (bucket.timer !== null) {
        clearTimer(bucket.timer)
        bucket.timer = null
      }
      const err = new Error('App bridge disposed')
      for (const entry of bucket.uniqueOps.values()) {
        for (const waiter of entry.waiters) waiter.resolve({ error: err })
      }
    }
  }

  return { enqueue, dispose }
}
