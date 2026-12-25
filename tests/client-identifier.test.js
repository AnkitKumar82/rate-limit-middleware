const test = require('node:test')
const assert = require('node:assert')
const {
  createRateLimiter,
  validateClientIdentifierConfig,
  resolveClientIdentifier
} = require('../dist/index.js')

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
  return {
    statusCode: undefined,
    body: undefined,
    ended: false,
    status (code) {
      this.statusCode = code
      return this
    },
    send (body) {
      this.body = body
      return this
    },
    end () {
      this.ended = true
      return this
    }
  }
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
// Configuration validation (issue #3: valid extractor-without-header was rejected)
// ---------------------------------------------------------------------------

test('validateClientIdentifierConfig accepts all four valid combinations', () => {
  // Neither configured (IP fallback)
  assert.doesNotThrow(() => validateClientIdentifierConfig({}))
  assert.doesNotThrow(() => validateClientIdentifierConfig({
    clientIdentifierHeader: undefined,
    clientIdentifierExtracter: undefined
  }))

  // Header only
  assert.doesNotThrow(() => validateClientIdentifierConfig({
    clientIdentifierHeader: 'x-client'
  }))

  // Extractor only — this was the bug: a valid extractor without a header was rejected
  assert.doesNotThrow(() => validateClientIdentifierConfig({
    clientIdentifierExtracter: async (req) => 'client-1'
  }))

  // Both configured
  assert.doesNotThrow(() => validateClientIdentifierConfig({
    clientIdentifierHeader: 'x-client',
    clientIdentifierExtracter: async (req) => 'client-1'
  }))
})

test('validateClientIdentifierConfig rejects invalid values with a meaningful error', () => {
  const invalidConfigs = [
    { clientIdentifierHeader: '' },
    { clientIdentifierHeader: 123 },
    { clientIdentifierHeader: {} },
    { clientIdentifierExtracter: 'not-a-function' },
    { clientIdentifierExtracter: 42 },
    { clientIdentifierExtracter: {} },
    { clientIdentifierHeader: '', clientIdentifierExtracter: 'not-a-function' }
  ]

  for (const config of invalidConfigs) {
    assert.throws(
      () => validateClientIdentifierConfig(config),
      (err) => {
        assert.ok(err instanceof Error, 'invalid config must throw an Error')
        assert.strictEqual(err.name, 'RL::INVALID_CONFIG')
        assert.match(err.message, /Invalid config/, 'error message must be meaningful')
        return true
      },
      `expected config ${JSON.stringify(config)} to be rejected`
    )
  }
})

test('validateClientIdentifierConfig treats explicit null as "not provided"', () => {
  assert.doesNotThrow(() => validateClientIdentifierConfig({
    clientIdentifierHeader: null,
    clientIdentifierExtracter: null
  }))
})

// ---------------------------------------------------------------------------
// Identifier resolution precedence and fallback
// ---------------------------------------------------------------------------

test('resolveClientIdentifier uses the configured header when present', async () => {
  const config = { clientIdentifierHeader: 'x-client' }
  const req = makeRequest({ 'x-client': 'client-a' })
  const identifier = await resolveClientIdentifier(req, makeResponse(), () => {}, config)
  assert.strictEqual(identifier, 'client-a')
})

test('resolveClientIdentifier: extractor configured without header works (issue #3)', async () => {
  const config = {
    clientIdentifierExtracter: async (req) => 'extracted-client'
  }
  const req = makeRequest({}, '127.0.0.1')
  const identifier = await resolveClientIdentifier(req, makeResponse(), () => {}, config)
  assert.strictEqual(identifier, 'extracted-client')
})

test('resolveClientIdentifier: header takes precedence when both are configured', async () => {
  const config = {
    clientIdentifierHeader: 'x-client',
    clientIdentifierExtracter: async (req) => 'from-extractor'
  }
  const req = makeRequest({ 'x-client': 'from-header' })
  const identifier = await resolveClientIdentifier(req, makeResponse(), () => {}, config)
  assert.strictEqual(identifier, 'from-header', 'header must win over the extractor')
})

test('resolveClientIdentifier: missing header falls through to the extractor', async () => {
  const config = {
    clientIdentifierHeader: 'x-client',
    clientIdentifierExtracter: async (req) => 'from-extractor'
  }
  const req = makeRequest({}, '127.0.0.1')
  const identifier = await resolveClientIdentifier(req, makeResponse(), () => {}, config)
  assert.strictEqual(identifier, 'from-extractor')
})

test('resolveClientIdentifier: extractor returning an empty string falls back to IP', async () => {
  const config = {
    clientIdentifierExtracter: async (req) => ''
  }
  const req = makeRequest({}, '10.0.0.5')
  const identifier = await resolveClientIdentifier(req, makeResponse(), () => {}, config)
  assert.strictEqual(identifier, '10.0.0.5', 'empty extracted identifier must fall back to the remote address')
})

test('resolveClientIdentifier: extractor returning undefined or null falls back to IP', async () => {
  for (const value of [undefined, null]) {
    const config = {
      clientIdentifierExtracter: async (req) => value
    }
    const req = makeRequest({}, '10.0.0.6')
    const identifier = await resolveClientIdentifier(req, makeResponse(), () => {}, config)
    assert.strictEqual(identifier, '10.0.0.6', `extractor result ${String(value)} must fall back to the remote address`)
  }
})

test('resolveClientIdentifier: extractor throwing an exception does not reject and falls back to IP', async () => {
  const config = {
    clientIdentifierExtracter: async (req) => {
      throw new Error('extractor exploded')
    }
  }
  const req = makeRequest({}, '10.0.0.7')
  const identifier = await resolveClientIdentifier(req, makeResponse(), () => {}, config)
  assert.strictEqual(identifier, '10.0.0.7', 'a throwing extractor must fall back to the remote address')
})

test('resolveClientIdentifier: neither configured uses x-forwarded-for, then remote address', async () => {
  const config = {}

  const withForwarded = makeRequest({ 'x-forwarded-for': '203.0.113.9' }, '127.0.0.1')
  assert.strictEqual(
    await resolveClientIdentifier(withForwarded, makeResponse(), () => {}, config),
    '203.0.113.9'
  )

  const withoutForwarded = makeRequest({}, '192.0.2.44')
  assert.strictEqual(
    await resolveClientIdentifier(withoutForwarded, makeResponse(), () => {}, config),
    '192.0.2.44'
  )
})

// ---------------------------------------------------------------------------
// End-to-end behavior through createRateLimiter
// ---------------------------------------------------------------------------

test('createRateLimiter accepts extractor-without-header and buckets by extracted identifier', async () => {
  const middleware = createRateLimiter({
    timeFrameInMs: 10000,
    maxHits: 1,
    clientIdentifierExtracter: async (req) => req.header('x-client') || 'anonymous'
  })

  const first = await send(middleware, { 'x-client': 'client-a' })
  assert.strictEqual(first.nextCalled, true)

  const blocked = await send(middleware, { 'x-client': 'client-a' })
  assert.strictEqual(blocked.res.statusCode, 429, 'same extracted identifier shares a counter')

  const other = await send(middleware, { 'x-client': 'client-b' })
  assert.strictEqual(other.nextCalled, true, 'different extracted identifiers have independent counters')
})

test('createRateLimiter: extractor returning an empty string does not collapse clients into one bucket', async () => {
  const middleware = createRateLimiter({
    timeFrameInMs: 10000,
    maxHits: 1,
    clientIdentifierExtracter: async (req) => ''
  })

  // Each distinct remote address must get its own counter (previously all such
  // clients collapsed into a single empty-string-keyed bucket).
  const firstA = await send(middleware, {}, '10.1.0.1')
  assert.strictEqual(firstA.nextCalled, true)

  const blockedA = await send(middleware, {}, '10.1.0.1')
  assert.strictEqual(blockedA.res.statusCode, 429)

  const firstB = await send(middleware, {}, '10.1.0.2')
  assert.strictEqual(firstB.nextCalled, true, 'a different remote address is a different client')
})

test('createRateLimiter: throwing extractor does not crash the request pipeline', async () => {
  const middleware = createRateLimiter({
    timeFrameInMs: 10000,
    maxHits: 1,
    clientIdentifierExtracter: async (req) => {
      throw new Error('extractor exploded')
    }
  })

  const first = await send(middleware, {}, '10.2.0.1')
  assert.strictEqual(first.nextCalled, true, 'request proceeds despite the extractor throwing')

  const blocked = await send(middleware, {}, '10.2.0.1')
  assert.strictEqual(blocked.res.statusCode, 429, 'IP fallback bucketing still enforces the limit')

  const other = await send(middleware, {}, '10.2.0.2')
  assert.strictEqual(other.nextCalled, true, 'different remote addresses remain independent')
})

test('createRateLimiter: header precedence is observable end-to-end', async () => {
  const middleware = createRateLimiter({
    timeFrameInMs: 10000,
    maxHits: 1,
    clientIdentifierHeader: 'x-client',
    clientIdentifierExtracter: async (req) => 'extractor-identity'
  })

  // The header value determines the bucket, not the extractor.
  const first = await send(middleware, { 'x-client': 'client-a' })
  assert.strictEqual(first.nextCalled, true)

  const blocked = await send(middleware, { 'x-client': 'client-a' })
  assert.strictEqual(blocked.res.statusCode, 429)

  // A request without the header falls through to the extractor, which yields a
  // different identity — so it is not blocked by client-a's exhausted quota.
  const noHeader = await send(middleware, {})
  assert.strictEqual(noHeader.nextCalled, true, 'extractor identity is a separate bucket from the header identity')
})

test('createRateLimiter rejects garbage identifier configuration at construction', () => {
  assert.throws(
    () => createRateLimiter({ clientIdentifierExtracter: 'not-a-function' }),
    (err) => err.name === 'RL::INVALID_CONFIG'
  )
  assert.throws(
    () => createRateLimiter({ clientIdentifierHeader: '' }),
    (err) => err.name === 'RL::INVALID_CONFIG'
  )
  assert.throws(
    () => createRateLimiter({ clientIdentifierHeader: 123 }),
    (err) => err.name === 'RL::INVALID_CONFIG'
  )
})