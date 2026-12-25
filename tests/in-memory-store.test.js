const test = require('node:test')
const assert = require('node:assert')
const InMemoryStore = require('../dist/InMemoryStore.js').default

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const makeStore = (timeFrameInMs = 100, prefix = 'test') =>
  new InMemoryStore({ prefix, timeFrameInMs })

test('allows up to maxHits within the configured window, then blocks', async () => {
  const store = makeStore(100)
  const maxHits = 3

  for (let i = 0; i < maxHits; i++) {
    assert.strictEqual(await store.shouldAllow('client-a', maxHits), true, `request ${i + 1} should be allowed`)
  }

  assert.strictEqual(await store.shouldAllow('client-a', maxHits), false, 'request beyond maxHits should be blocked')
  assert.strictEqual(await store.shouldAllow('client-a', maxHits), false, 'subsequent requests stay blocked within the window')
})

test('resets counters after the expiration window elapses', async () => {
  const store = makeStore(100)
  const maxHits = 2

  assert.strictEqual(await store.shouldAllow('client-a', maxHits), true)
  assert.strictEqual(await store.shouldAllow('client-a', maxHits), true)
  assert.strictEqual(await store.shouldAllow('client-a', maxHits), false)

  await sleep(150)

  assert.strictEqual(await store.shouldAllow('client-a', maxHits), true, 'client should be allowed again after the window expires')
  assert.strictEqual(await store.shouldAllow('client-a', maxHits), true)
  assert.strictEqual(await store.shouldAllow('client-a', maxHits), false)
})

test('supports multiple consecutive expiration windows (regression: counters never reset after first cleanup)', async () => {
  const store = makeStore(100)
  const maxHits = 2

  for (let cycle = 1; cycle <= 3; cycle++) {
    assert.strictEqual(await store.shouldAllow('client-a', maxHits), true, `cycle ${cycle}: first request allowed`)
    assert.strictEqual(await store.shouldAllow('client-a', maxHits), true, `cycle ${cycle}: second request allowed`)
    assert.strictEqual(await store.shouldAllow('client-a', maxHits), false, `cycle ${cycle}: third request blocked`)

    await sleep(150)
  }
})

test('blocked requests do not extend the active window', async () => {
  const store = makeStore(100)
  const maxHits = 1

  assert.strictEqual(await store.shouldAllow('client-a', maxHits), true)

  // Hammer the limiter while blocked; the window must stay anchored to the first request
  for (let i = 0; i < 5; i++) {
    assert.strictEqual(await store.shouldAllow('client-a', maxHits), false)
  }

  await sleep(150)

  assert.strictEqual(await store.shouldAllow('client-a', maxHits), true, 'window should have expired based on first request, not been extended by blocked requests')
})

test('multiple clients with different request timestamps have independent windows', async () => {
  const store = makeStore(100)
  const maxHits = 2

  // Client A starts its window at t0
  assert.strictEqual(await store.shouldAllow('client-a', maxHits), true)
  assert.strictEqual(await store.shouldAllow('client-a', maxHits), true)
  assert.strictEqual(await store.shouldAllow('client-a', maxHits), false)

  // Client B starts its window ~60ms later
  await sleep(60)
  assert.strictEqual(await store.shouldAllow('client-b', maxHits), true)
  assert.strictEqual(await store.shouldAllow('client-b', maxHits), true)
  assert.strictEqual(await store.shouldAllow('client-b', maxHits), false)

  // ~60ms after B's window started: A has expired, B has not
  await sleep(60)
  assert.strictEqual(await store.shouldAllow('client-a', maxHits), true, 'client A window should have expired independently')
  assert.strictEqual(await store.shouldAllow('client-b', maxHits), false, 'client B window should still be active')

  // After B's window also expires, B recovers
  await sleep(60)
  assert.strictEqual(await store.shouldAllow('client-b', maxHits), true, 'client B should recover after its own window expires')
})

test('expiration boundary: a fresh window starts once now >= expiresAt', async () => {
  const store = makeStore(80)
  const maxHits = 2

  assert.strictEqual(await store.shouldAllow('client-a', maxHits), true)
  assert.strictEqual(await store.shouldAllow('client-a', maxHits), true)
  assert.strictEqual(await store.shouldAllow('client-a', maxHits), false)

  // Just before the boundary the client is still blocked
  await sleep(40)
  assert.strictEqual(await store.shouldAllow('client-a', maxHits), false, 'still inside the window before it expires')

  // Past the boundary a new window starts and the count resets
  await sleep(80)
  assert.strictEqual(await store.shouldAllow('client-a', maxHits), true, 'new window starts after expiresAt')
  assert.strictEqual(await store.shouldAllow('client-a', maxHits), true)
  assert.strictEqual(await store.shouldAllow('client-a', maxHits), false)
})

test('never allows more than maxHits within a single window', async () => {
  const store = makeStore(100)
  const maxHits = 5

  let allowed = 0
  for (let i = 0; i < maxHits * 2; i++) {
    if (await store.shouldAllow('client-a', maxHits)) allowed++
  }

  assert.strictEqual(allowed, maxHits, 'exactly maxHits requests are allowed per window')
})

test('sweep removes expired entries so memory does not grow unbounded', async () => {
  const store = makeStore(50)

  // Create many one-time clients
  for (let i = 0; i < 100; i++) {
    assert.strictEqual(await store.shouldAllow(`one-time-${i}`, 10), true)
  }
  assert.strictEqual(store.dataStore.size, 100)

  // The sweep interval equals timeFrameInMs; after it fires, expired entries are deleted
  await sleep(150)

  assert.strictEqual(store.dataStore.size, 0, 'expired entries should be swept from the store')
})

test('clearAll resets the store', async () => {
  const store = makeStore(10000)
  const maxHits = 1

  assert.strictEqual(await store.shouldAllow('client-a', maxHits), true)
  assert.strictEqual(await store.shouldAllow('client-a', maxHits), false)

  await store.clearAll()

  assert.strictEqual(await store.shouldAllow('client-a', maxHits), true, 'client is allowed again after clearAll')
})