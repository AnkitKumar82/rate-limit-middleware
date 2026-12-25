const test = require('node:test')
const assert = require('node:assert')
const { createRateLimiter } = require('../dist/index.js')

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

test('middleware allows requests within the configured window and blocks beyond maxHits', async () => {
  const middleware = createRateLimiter({
    timeFrameInMs: 100,
    maxHits: 2,
    clientIdentifierHeader: 'x-client'
  })

  const first = await send(middleware, { 'x-client': 'client-a' })
  assert.strictEqual(first.nextCalled, true)
  assert.strictEqual(first.res.statusCode, undefined)

  const second = await send(middleware, { 'x-client': 'client-a' })
  assert.strictEqual(second.nextCalled, true)

  const blocked = await send(middleware, { 'x-client': 'client-a' })
  assert.strictEqual(blocked.nextCalled, false, 'next must not be called when blocked')
  assert.strictEqual(blocked.res.statusCode, 429)
  assert.strictEqual(blocked.res.body, 'Too Many Requests')
  assert.strictEqual(blocked.res.ended, true)
})

test('middleware allows requests again after the expiration window', async () => {
  const middleware = createRateLimiter({
    timeFrameInMs: 100,
    maxHits: 2,
    clientIdentifierHeader: 'x-client'
  })

  await send(middleware, { 'x-client': 'client-a' })
  await send(middleware, { 'x-client': 'client-a' })
  const blocked = await send(middleware, { 'x-client': 'client-a' })
  assert.strictEqual(blocked.res.statusCode, 429)

  await sleep(150)

  const recovered = await send(middleware, { 'x-client': 'client-a' })
  assert.strictEqual(recovered.nextCalled, true, 'client recovers after the window expires')
  assert.strictEqual(recovered.res.statusCode, undefined)
})

test('middleware supports multiple consecutive expiration windows', async () => {
  const middleware = createRateLimiter({
    timeFrameInMs: 100,
    maxHits: 1,
    clientIdentifierHeader: 'x-client'
  })

  for (let cycle = 1; cycle <= 3; cycle++) {
    const allowed = await send(middleware, { 'x-client': 'client-a' })
    assert.strictEqual(allowed.nextCalled, true, `cycle ${cycle}: request within window is allowed`)

    const blocked = await send(middleware, { 'x-client': 'client-a' })
    assert.strictEqual(blocked.res.statusCode, 429, `cycle ${cycle}: request beyond maxHits is blocked`)

    await sleep(150)
  }
})

test('middleware keeps independent counters for different clients', async () => {
  const middleware = createRateLimiter({
    timeFrameInMs: 100,
    maxHits: 2,
    clientIdentifierHeader: 'x-client'
  })

  await send(middleware, { 'x-client': 'client-a' })
  await send(middleware, { 'x-client': 'client-a' })
  const blockedA = await send(middleware, { 'x-client': 'client-a' })
  assert.strictEqual(blockedA.res.statusCode, 429)

  // Client B is unaffected by client A exhausting its quota
  const allowedB = await send(middleware, { 'x-client': 'client-b' })
  assert.strictEqual(allowedB.nextCalled, true, 'client B has its own counter')
})

test('middleware instances do not share state', async () => {
  const config = {
    timeFrameInMs: 100,
    maxHits: 1,
    clientIdentifierHeader: 'x-client'
  }
  const limiter1 = createRateLimiter(config)
  const limiter2 = createRateLimiter(config)

  await send(limiter1, { 'x-client': 'client-a' })
  const blocked = await send(limiter1, { 'x-client': 'client-a' })
  assert.strictEqual(blocked.res.statusCode, 429)

  const allowed = await send(limiter2, { 'x-client': 'client-a' })
  assert.strictEqual(allowed.nextCalled, true, 'second limiter instance has independent state')
})

test('middleware ignores spoofed x-forwarded-for and buckets by remote address when no identifier config is given', async () => {
  // Issue #4: with trust proxy disabled (the default), Express's request.ip is
  // the socket address and X-Forwarded-For must NOT create new identities.
  const middleware = createRateLimiter({
    timeFrameInMs: 100,
    maxHits: 1
  })

  const first = await send(middleware, { 'x-forwarded-for': '10.0.0.1' }, '127.0.0.1')
  assert.strictEqual(first.nextCalled, true)

  const blocked = await send(middleware, { 'x-forwarded-for': '10.0.0.1' }, '127.0.0.1')
  assert.strictEqual(blocked.res.statusCode, 429)

  // A spoofed forwarded-for value must NOT create a new identity: the same
  // remote address means the same bucket, so the request stays blocked.
  const spoofed = await send(middleware, { 'x-forwarded-for': '10.0.0.2' }, '127.0.0.1')
  assert.strictEqual(spoofed.nextCalled, false, 'spoofed forwarded-for value must not bypass the rate limit')
  assert.strictEqual(spoofed.res.statusCode, 429)

  // A genuinely different remote address is a different client.
  const otherIp = await send(middleware, {}, '10.0.0.9')
  assert.strictEqual(otherIp.nextCalled, true, 'a different remote address is a different client')
})

test('middleware uses custom statusCode and message when configured', async () => {
  const middleware = createRateLimiter({
    timeFrameInMs: 100,
    maxHits: 1,
    clientIdentifierHeader: 'x-client',
    statusCode: 429,
    message: 'Slow down'
  })

  await send(middleware, { 'x-client': 'client-a' })
  const blocked = await send(middleware, { 'x-client': 'client-a' })
  assert.strictEqual(blocked.res.statusCode, 429)
  assert.strictEqual(blocked.res.body, 'Slow down')
})