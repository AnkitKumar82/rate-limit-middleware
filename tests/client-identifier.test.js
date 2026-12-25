const test = require('node:test')
const assert = require('node:assert')
const { createRateLimiter, validateClientIdentifierConfig } = require('../dist/index.js')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const tick = () => new Promise((resolve) => setImmediate(resolve))

function makeRequest (headers = {}, remoteAddress = '127.0.0.1') {
  const normalized = {}
  for (const [name, value] of Object.entries(headers)) {
    normalized[name.toLowerCase()] = value
  }
  return {
    headers: normalized,
    header (name) {
      return normalized[String(name).toLowerCase()]
    },
    socket: { remoteAddress }
  }
}

function makeResponse () {
  const res = {
    statusCode: undefined,
    body: undefined,
    ended: false,
    status (code) {
      res.statusCode = code
      return res
    },
    send (body) {
      res.body = body
      return res
    },
    end () {
      res.ended = true
      return res
    }
  }
  return res
}

async function send (middleware, headers, remoteAddress) {
  const req = makeRequest(headers, remoteAddress)
  const res = makeResponse()
  let nextCalled = false
  await middleware(req, res, () => { nextCalled = true })
  await tick() // middleware defers next() via process.nextTick
  return { res, nextCalled }
}

// ---------------------------------------------------------------------------
// Issue #3: custom client identifier validation
// ---------------------------------------------------------------------------

test('header configured without extractor: per-header buckets are enforced', async () => {
  const middleware = createRateLimiter({
    timeFrameInMs: 100,
    maxHits: 1,
    clientIdentifierHeader: 'x-client'
  })

  const allowed = await send(middleware, { 'x-client': 'client-a' })
  assert.strictEqual(allowed.nextCalled, true)

  const blocked = await send(middleware, { 'x-client': 'client-a' })
  assert.strictEqual(blocked.res.statusCode, 429)

  const allowedB = await send(middleware, { 'x-client': 'client-b' })
  assert.strictEqual(allowedB.nextCalled, true, 'a different header value is a different client')
})

test('extractor configured without header: works (regression guard for issue #3)', async () => {
  // Before the fix, this configuration was incorrectly rejected with
  // RL::INVALID_CONFIG even though it is a valid combination.
  const middleware = createRateLimiter({
    timeFrameInMs: 100,
    maxHits: 1,
    clientIdentifierExtracter: async (request) => request.headers['x-user']
  })

  const allowed = await send(middleware, { 'x-user': 'user-a' })
  assert.strictEqual(allowed.nextCalled, true, 'extractor-only configuration must be accepted')

  const blocked = await send(middleware, { 'x-user': 'user-a' })
  assert.strictEqual(blocked.res.statusCode, 429)

  const allowedB = await send(middleware, { 'x-user': 'user-b' })
  assert.strictEqual(allowedB.nextCalled, true, 'extractor results produce independent buckets')
})

test('both configured: header takes precedence over the extractor', async () => {
  let extractorCalls = 0
  const middleware = createRateLimiter({
    timeFrameInMs: 100,
    maxHits: 1,
    clientIdentifierHeader: 'x-client',
    clientIdentifierExtracter: async (request) => {
      extractorCalls += 1
      return request.headers['x-user']
    }
  })

  const allowed = await send(middleware, { 'x-client': 'client-a', 'x-user': 'user-a' })
  assert.strictEqual(allowed.nextCalled, true)

  const blocked = await send(middleware, { 'x-client': 'client-a', 'x-user': 'user-a' })
  assert.strictEqual(blocked.res.statusCode, 429, 'header value defines the bucket')

  // The extractor value must not create a separate bucket: a request with a
  // different extractor value but the same header value is still blocked.
  const blockedDifferentUser = await send(middleware, { 'x-client': 'client-a', 'x-user': 'user-z' })
  assert.strictEqual(blockedDifferentUser.res.statusCode, 429, 'header wins even when extractor would yield a different identifier')

  assert.strictEqual(extractorCalls, 0, 'extractor is not consulted when a valid header value is present')
})

test('neither configured: IP-based identifier is used and spoofed forwarding headers cannot bypass it', async () => {
  // Issue #4: with no identifier config, the identifier is Express's request.ip.
  // With trust proxy disabled (default) it is the socket address, so spoofed
  // X-Forwarded-For values must NOT create new identities.
  const middleware = createRateLimiter({
    timeFrameInMs: 100,
    maxHits: 1
  })

  const first = await send(middleware, { 'x-forwarded-for': '10.0.0.1' }, '127.0.0.1')
  assert.strictEqual(first.nextCalled, true)

  const blocked = await send(middleware, { 'x-forwarded-for': '10.0.0.1' }, '127.0.0.1')
  assert.strictEqual(blocked.res.statusCode, 429)

  // A spoofed forwarded-for value must not create a new identity: same remote
  // address means the same bucket, so the request stays blocked.
  const spoofed = await send(middleware, { 'x-forwarded-for': '10.0.0.2' }, '127.0.0.1')
  assert.strictEqual(spoofed.nextCalled, false, 'spoofed forwarded-for value must not bypass the rate limit')
  assert.strictEqual(spoofed.res.statusCode, 429)

  // A genuinely different remote address is a different client.
  const otherIp = await send(middleware, {}, '10.0.0.9')
  assert.strictEqual(otherIp.nextCalled, true, 'a different remote address is a different client')
})

test('extractor returning an empty string falls back to the IP identifier', async () => {
  const middleware = createRateLimiter({
    timeFrameInMs: 100,
    maxHits: 1,
    clientIdentifierExtracter: async () => ''
  })

  const first = await send(middleware, { 'x-forwarded-for': '10.0.0.1' }, '127.0.0.1')
  assert.strictEqual(first.nextCalled, true, 'empty extractor output must not crash or share an empty bucket')

  const blocked = await send(middleware, { 'x-forwarded-for': '10.0.0.1' }, '127.0.0.1')
  assert.strictEqual(blocked.res.statusCode, 429, 'same IP is rate limited via the fallback identifier')

  // Issue #4: the fallback identifier is the socket address, not the
  // spoofable X-Forwarded-For header. A different remote address gets its own
  // bucket; a spoofed header from the same address does not.
  const otherIp = await send(middleware, {}, '10.0.0.9')
  assert.strictEqual(otherIp.nextCalled, true, 'a different remote address gets its own bucket')

  const spoofed = await send(middleware, { 'x-forwarded-for': '10.0.0.2' }, '127.0.0.1')
  assert.strictEqual(spoofed.nextCalled, false, 'spoofed forwarded-for value must not bypass the rate limit')
})

test('extractor returning undefined or null falls back to the IP identifier', async () => {
  for (const invalidValue of [undefined, null]) {
    const middleware = createRateLimiter({
      timeFrameInMs: 100,
      maxHits: 1,
      clientIdentifierExtracter: async () => invalidValue
    })

    const first = await send(middleware, { 'x-forwarded-for': '10.0.0.1' }, '127.0.0.1')
    assert.strictEqual(first.nextCalled, true, `extractor returning ${String(invalidValue)} must fall back to the IP identifier`)

    const blocked = await send(middleware, { 'x-forwarded-for': '10.0.0.1' }, '127.0.0.1')
    assert.strictEqual(blocked.res.statusCode, 429)

    // Issue #4: the fallback identifier is the socket address, so a different
    // remote address gets its own bucket while spoofed headers do not.
    const otherIp = await send(middleware, {}, '10.0.0.9')
    assert.strictEqual(otherIp.nextCalled, true, 'a different remote address gets its own bucket')

    const spoofed = await send(middleware, { 'x-forwarded-for': '10.0.0.2' }, '127.0.0.1')
    assert.strictEqual(spoofed.nextCalled, false, 'spoofed forwarded-for value must not bypass the rate limit')
  }
})

test('extractor throwing an exception does not crash the application', async () => {
  const middleware = createRateLimiter({
    timeFrameInMs: 100,
    maxHits: 1,
    clientIdentifierExtracter: async () => {
      throw new Error('extractor exploded')
    }
  })

  const first = await send(middleware, { 'x-forwarded-for': '10.0.0.1' }, '127.0.0.1')
  assert.strictEqual(first.nextCalled, true, 'request is still processed via the IP fallback when the extractor throws')

  const blocked = await send(middleware, { 'x-forwarded-for': '10.0.0.1' }, '127.0.0.1')
  assert.strictEqual(blocked.res.statusCode, 429)

  // Issue #4: the fallback identifier is the socket address, so a different
  // remote address gets its own bucket while spoofed headers do not.
  const otherIp = await send(middleware, {}, '10.0.0.9')
  assert.strictEqual(otherIp.nextCalled, true, 'a different remote address gets its own bucket')

  const spoofed = await send(middleware, { 'x-forwarded-for': '10.0.0.2' }, '127.0.0.1')
  assert.strictEqual(spoofed.nextCalled, false, 'spoofed forwarded-for value must not bypass the rate limit')
})

test('invalid identifier configurations throw RL::INVALID_CONFIG', () => {
  // Non-string header
  assert.throws(
    () => createRateLimiter({ clientIdentifierHeader: 123 }),
    (err) => err.name === 'RL::INVALID_CONFIG'
  )

  // Empty-string header
  assert.throws(
    () => createRateLimiter({ clientIdentifierHeader: '' }),
    (err) => err.name === 'RL::INVALID_CONFIG'
  )

  // Non-function extractor
  assert.throws(
    () => createRateLimiter({ clientIdentifierExtracter: 'not-a-function' }),
    (err) => err.name === 'RL::INVALID_CONFIG'
  )

  // Explicit null values are invalid when provided
  assert.throws(
    () => createRateLimiter({ clientIdentifierHeader: null }),
    (err) => err.name === 'RL::INVALID_CONFIG'
  )
  assert.throws(
    () => createRateLimiter({ clientIdentifierExtracter: null }),
    (err) => err.name === 'RL::INVALID_CONFIG'
  )
})

test('validateClientIdentifierConfig accepts all valid combinations and rejects invalid ones', () => {
  // Valid combinations must not throw
  assert.doesNotThrow(() => validateClientIdentifierConfig({}))
  assert.doesNotThrow(() => validateClientIdentifierConfig({ clientIdentifierHeader: 'x-client' }))
  assert.doesNotThrow(() => validateClientIdentifierConfig({ clientIdentifierExtracter: async () => 'id' }))
  assert.doesNotThrow(() => validateClientIdentifierConfig({
    clientIdentifierHeader: 'x-client',
    clientIdentifierExtracter: async () => 'id'
  }))

  // Invalid combinations must throw RL::INVALID_CONFIG
  const invalidConfigs = [
    { clientIdentifierHeader: 123 },
    { clientIdentifierHeader: '' },
    { clientIdentifierHeader: null },
    { clientIdentifierExtracter: 'not-a-function' },
    { clientIdentifierExtracter: null },
    { clientIdentifierExtracter: {} }
  ]
  for (const config of invalidConfigs) {
    assert.throws(
      () => validateClientIdentifierConfig(config),
      (err) => err.name === 'RL::INVALID_CONFIG',
      `expected RL::INVALID_CONFIG for ${JSON.stringify(config)}`
    )
  }
})

test('whitespace-only header value falls through to the extractor / IP identifier', async () => {
  const middleware = createRateLimiter({
    timeFrameInMs: 100,
    maxHits: 1,
    clientIdentifierHeader: 'x-client',
    clientIdentifierExtracter: async (request) => request.headers['x-user']
  })

  // Whitespace-only header value is invalid; the extractor value is used instead.
  const first = await send(middleware, { 'x-client': '   ', 'x-user': 'user-a' })
  assert.strictEqual(first.nextCalled, true)

  const blocked = await send(middleware, { 'x-client': '   ', 'x-user': 'user-a' })
  assert.strictEqual(blocked.res.statusCode, 429, 'extractor identifier is used when the header value is whitespace-only')

  // A request with a valid header value uses the header bucket instead.
  const headerClient = await send(middleware, { 'x-client': 'client-a', 'x-user': 'user-a' })
  assert.strictEqual(headerClient.nextCalled, true, 'valid header value creates its own bucket')
})

test('extractor-only configuration recovers after the window expires', async () => {
  const middleware = createRateLimiter({
    timeFrameInMs: 100,
    maxHits: 1,
    clientIdentifierExtracter: async (request) => request.headers['x-user']
  })

  const allowed = await send(middleware, { 'x-user': 'user-a' })
  assert.strictEqual(allowed.nextCalled, true)

  const blocked = await send(middleware, { 'x-user': 'user-a' })
  assert.strictEqual(blocked.res.statusCode, 429)

  await sleep(150)

  const recovered = await send(middleware, { 'x-user': 'user-a' })
  assert.strictEqual(recovered.nextCalled, true, 'client recovers after the window expires')
})