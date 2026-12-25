const test = require('node:test')
const assert = require('node:assert')
const { spawn } = require('node:child_process')
const path = require('node:path')
const RedisStore = require('../dist/RedisStore.js').default

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const REDIS_HOST = process.env.REDIS_HOST || '127.0.0.1'
const REDIS_PORT = process.env.REDIS_PORT || '6379'

let prefixSeq = 0
const makeStore = (timeFrameInMs = 2000) => {
  prefixSeq += 1
  return new RedisStore({
    prefix: `rl-issue2-test-${prefixSeq}-${Date.now()}`,
    ttlInMS: timeFrameInMs,
    connectionConfig: { host: REDIS_HOST, port: REDIS_PORT }
  })
}

const closeStore = async (store) => {
  try {
    await store.client.destroy()
  } catch (error) {
    // ignore teardown errors; the client is already closed
  }
}

test('sequential requests are limited to maxHits and recover after the window', async () => {
  const store = makeStore(2000)
  const maxHits = 5

  try {
    for (let i = 0; i < maxHits; i++) {
      assert.strictEqual(await store.shouldAllow('client-a', maxHits), true, `request ${i + 1} should be allowed`)
    }

    for (let i = 0; i < 3; i++) {
      assert.strictEqual(await store.shouldAllow('client-a', maxHits), false, `request beyond maxHits should be blocked`)
    }

    // After the window elapses the client is allowed again
    await sleep(2000 + 250)
    assert.strictEqual(await store.shouldAllow('client-a', maxHits), true, 'client recovers after the window expires')
  } finally {
    await closeStore(store)
  }
})

test('100 concurrent requests with a limit of 10 allow exactly 10', async () => {
  const store = makeStore(5000)
  const maxHits = 10

  try {
    const results = await Promise.all(
      Array.from({ length: 100 }, () => store.shouldAllow('client-a', maxHits))
    )
    const allowed = results.filter(Boolean).length
    assert.strictEqual(allowed, maxHits, 'exactly maxHits concurrent requests are allowed')
  } finally {
    await closeStore(store)
  }
})

test('multiple clients making concurrent requests each get their own maxHits', async () => {
  const store = makeStore(5000)
  const maxHits = 10
  const clientCount = 5
  const requestsPerClient = 50

  try {
    const perClient = await Promise.all(
      Array.from({ length: clientCount }, (_, clientIndex) =>
        Promise.all(
          Array.from({ length: requestsPerClient }, () => store.shouldAllow(`client-${clientIndex}`, maxHits))
        )
      )
    )

    perClient.forEach((results, clientIndex) => {
      const allowed = results.filter(Boolean).length
      assert.strictEqual(allowed, maxHits, `client-${clientIndex} is allowed exactly maxHits requests`)
    })
  } finally {
    await closeStore(store)
  }
})

test('multiple application instances sharing Redis enforce one combined limit', async () => {
  const prefix = `rl-issue2-shared-${Date.now()}`
  const connectionConfig = { host: REDIS_HOST, port: REDIS_PORT }
  const storeA = new RedisStore({ prefix, ttlInMS: 5000, connectionConfig })
  const storeB = new RedisStore({ prefix, ttlInMS: 5000, connectionConfig })
  const maxHits = 10

  try {
    const results = await Promise.all([
      ...Array.from({ length: 50 }, () => storeA.shouldAllow('client-a', maxHits)),
      ...Array.from({ length: 50 }, () => storeB.shouldAllow('client-a', maxHits))
    ])
    const allowed = results.filter(Boolean).length
    assert.strictEqual(allowed, maxHits, 'two instances sharing Redis allow exactly maxHits combined')
  } finally {
    await Promise.all([closeStore(storeA), closeStore(storeB)])
  }
})

test('window boundaries: blocked at the limit, allowed again after the window, repeatedly', async () => {
  const store = makeStore(1000)
  const maxHits = 2

  try {
    for (let cycle = 1; cycle <= 3; cycle++) {
      assert.strictEqual(await store.shouldAllow('client-a', maxHits), true, `cycle ${cycle}: first request allowed`)
      assert.strictEqual(await store.shouldAllow('client-a', maxHits), true, `cycle ${cycle}: second request allowed`)
      assert.strictEqual(await store.shouldAllow('client-a', maxHits), false, `cycle ${cycle}: third request blocked`)

      await sleep(1000 + 250)
    }
  } finally {
    await closeStore(store)
  }
})

test('blocked requests do not extend the active window', async () => {
  const store = makeStore(1000)
  const maxHits = 1

  try {
    assert.strictEqual(await store.shouldAllow('client-a', maxHits), true)

    // Hammer the limiter while blocked; the window must stay anchored to the first request
    for (let i = 0; i < 5; i++) {
      assert.strictEqual(await store.shouldAllow('client-a', maxHits), false)
    }

    await sleep(1000 + 250)
    assert.strictEqual(await store.shouldAllow('client-a', maxHits), true, 'window should have expired based on the first request, not been extended by blocked requests')
  } finally {
    await closeStore(store)
  }
})

test('Redis operation failures surface as errors instead of silently allowing requests', async () => {
  const redisStorePath = path.join(__dirname, '..', 'dist', 'RedisStore.js')

  // Run in a child process: the store's error handler calls process.exit(1) on
  // connection errors, which would otherwise kill the test runner process.
  const childScript = `
    const RedisStore = require(${JSON.stringify(redisStorePath)}).default
    const store = new RedisStore({
      prefix: 'rl-issue2-fail',
      ttlInMS: 1000,
      connectionConfig: { host: '127.0.0.1', port: '1' }
    })
    store.shouldAllow('client-a', 10).then(
      (allowed) => { console.log('RESOLVED:' + allowed); process.exit(2) },
      (error) => { console.log('REJECTED:' + (error && error.message)); process.exit(0) }
    )
    setTimeout(() => { console.log('TIMEOUT'); process.exit(3) }, 15000)
  `

  const { exitCode, stdout } = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', childScript], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', () => {})

    const guard = setTimeout(() => {
      child.kill()
      reject(new Error('failure-mode child process did not exit within 30s'))
    }, 30000)

    child.on('error', reject)
    child.on('exit', (code) => {
      clearTimeout(guard)
      resolve({ exitCode: code, stdout: out })
    })
  })

  // Acceptable failure surfacing: the promise rejects (exit 0) or the store's
  // error handler terminates the process (exit 1). What must NOT happen is a
  // silent resolution (exit 2) or a hang (exit 3 / guard timeout).
  assert.ok(
    exitCode === 0 || exitCode === 1,
    `Redis failure must surface as an error, got exit code ${exitCode} with output: ${stdout.trim()}`
  )
  assert.ok(!stdout.includes('RESOLVED:true'), 'a failed Redis must never silently allow requests')
})