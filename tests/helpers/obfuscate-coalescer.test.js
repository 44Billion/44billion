import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createObfuscateCoalescer,
  isEligibleObfuscateRequest,
  MAX_OBFUSCATE_COALESCE_OPERATIONS
} from '#helpers/window-message/browser/obfuscate-coalescer.js'
import { classifyVaultRequest } from '#services/vault-request-queue.js'

const PUBKEY = 'a'.repeat(64)
const APP = { napp: 'zillion', name: 'Zillion' }
const UNLOCKED = { isDefaultUser: false, isReadOnly: false, isLocked: false }

test('isEligibleObfuscateRequest restricts batching to standard root obfuscate calls', () => {
  assert.equal(isEligibleObfuscateRequest({ method: 'obfuscate', params: ['dm:1', '1006', ''] }), true)
  assert.equal(isEligibleObfuscateRequest({ method: 'obfuscate', params: ['dm:1', 1006, '.id'] }), true)
  assert.equal(isEligibleObfuscateRequest({ method: 'sign_event', params: [{ kind: 1 }] }), false)
  assert.equal(isEligibleObfuscateRequest({ method: 'obfuscate', withSharedKey: 'b'.repeat(64), params: ['dm:1', '1006', ''] }), false)
  assert.equal(isEligibleObfuscateRequest({ method: 'obfuscate', ns: ['nip44'], params: ['dm:1', '1006', ''] }), false)
  assert.equal(isEligibleObfuscateRequest({ method: 'obfuscate', params: ['dm:1', 'not-a-kind', ''] }), false)
  assert.equal(isEligibleObfuscateRequest({ method: 'obfuscate', params: [123, '1006', ''] }), false)
})

test('isolated single obfuscate call preserves the single-request path', async () => {
  const vaultCalls = []
  let singleCalls = 0
  const coalescer = createObfuscateCoalescer({
    windowMs: 5,
    askVault: async msg => { vaultCalls.push(msg); return { payload: [] } }
  })

  const res = await coalescer.enqueue({
    pubkey: PUBKEY,
    app: APP,
    params: ['dm:peer1', '1006', ''],
    accountFlags: UNLOCKED,
    singleFallback: async () => { singleCalls++; return { payload: 'single-out' } }
  })

  assert.deepEqual(res, { payload: 'single-out' })
  assert.equal(singleCalls, 1)
  assert.equal(vaultCalls.length, 0)
  coalescer.dispose()
})

test('concurrent obfuscate calls coalesce into NIP07_BATCH obfuscateMany with dedupe and 64-op cap', async () => {
  const vaultCalls = []
  const coalescer = createObfuscateCoalescer({
    windowMs: 10,
    askVault: async msg => {
      vaultCalls.push(msg)
      assert.equal(msg.code, 'NIP07_BATCH')
      assert.equal(msg.payload.method, 'obfuscateMany')
      assert.equal(msg.payload.pubkey, PUBKEY)
      return {
        payload: msg.payload.operations.map(([v, k, s]) => `obf:${k}:${s}:${v}`)
      }
    }
  })

  // 70 distinct operations + 2 exact duplicates -> 2 batches (64 + 6)
  const promises = []
  for (let i = 0; i < 70; i++) {
    promises.push(coalescer.enqueue({
      pubkey: PUBKEY,
      app: APP,
      params: [`dm:peer-${i}`, '1006', ''],
      accountFlags: UNLOCKED,
      singleFallback: async () => { throw new Error('unexpected single fallback') }
    }))
  }
  // Duplicates of peer-0 and peer-1 should share the first batch slot
  promises.push(coalescer.enqueue({
    pubkey: PUBKEY,
    app: APP,
    params: ['dm:peer-0', 1006, ''],
    accountFlags: UNLOCKED,
    singleFallback: async () => { throw new Error('unexpected single fallback') }
  }))

  const results = await Promise.all(promises)
  assert.equal(vaultCalls.length, 2)
  assert.equal(vaultCalls[0].payload.operations.length, MAX_OBFUSCATE_COALESCE_OPERATIONS)
  assert.equal(vaultCalls[1].payload.operations.length, 7)
  assert.deepEqual(results[0], { payload: 'obf:1006::dm:peer-0' })
  assert.deepEqual(results[69], { payload: 'obf:1006::dm:peer-69' })
  assert.deepEqual(results[70], { payload: 'obf:1006::dm:peer-0' })
  coalescer.dispose()
})

test('obfuscate coalescer falls back to individual calls on UNSUPPORTED_METHOD and enforces signer guard', async () => {
  const singleParams = []
  const coalescer = createObfuscateCoalescer({
    windowMs: 5,
    askVault: async () => ({ error: Object.assign(new Error('UNSUPPORTED_METHOD'), { code: 'UNSUPPORTED_METHOD' }) })
  })

  assert.throws(() => coalescer.enqueue({
    pubkey: PUBKEY,
    app: APP,
    params: ['dm:locked', '1006', ''],
    accountFlags: { isDefaultUser: false, isReadOnly: false, isLocked: true },
    singleFallback: async () => ({ payload: 'never' })
  }), { code: 'VAULT_LOCKED' })

  const [a, b] = await Promise.all([
    coalescer.enqueue({
      pubkey: PUBKEY,
      app: APP,
      params: ['dm:a', '1006', ''],
      accountFlags: UNLOCKED,
      singleFallback: async () => { singleParams.push('dm:a'); return { payload: 'fb:a' } }
    }),
    coalescer.enqueue({
      pubkey: PUBKEY,
      app: APP,
      params: ['dm:b', '1006', ''],
      accountFlags: UNLOCKED,
      singleFallback: async () => { singleParams.push('dm:b'); return { payload: 'fb:b' } }
    })
  ])

  assert.deepEqual(a, { payload: 'fb:a' })
  assert.deepEqual(b, { payload: 'fb:b' })
  assert.deepEqual(singleParams.sort(), ['dm:a', 'dm:b'])
  coalescer.dispose()
})

test('classifyVaultRequest prioritizes NIP07_BATCH obfuscateMany for kind 1006', () => {
  assert.deepEqual(classifyVaultRequest({
    code: 'NIP07_BATCH',
    payload: { method: 'obfuscateMany', operations: [['dm:1', '1006', '']] }
  }), { priority: true, chunk: false, archive: false })
  assert.deepEqual(classifyVaultRequest({
    code: 'NIP07_BATCH',
    payload: { method: 'obfuscateMany', operations: [['x', '1', '']] }
  }), { priority: false, chunk: false, archive: false })
})
