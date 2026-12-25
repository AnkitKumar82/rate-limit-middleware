const test = require('node:test')
const assert = require('node:assert')
const express = require('express')
const { createRateLimiter } = require('../dist/index.js')

// ---------------------------------------------------------------------------
// Issue #4: rate-limit bypass through spoofed forwarding headers.
//
// These tests exercise the middleware inside real Express apps so that
// Express's own `trust proxy` semantics drive the client identifier
// (request.ip). Expected results are based on documented Express behavior:
//   - trust proxy disabled (default): request.ip is the socket address and
//     X-Forwarded-For is ignored entirely.
//   - trust proxy = N: request.ip is derived from X-Forwarded-For by trusting
//     N hops from the socket side (the entry adjacent to the trusted peer).
// ---------------------------------------------------------------------------

function makeApp (limiterConfig, trustProxy) {
  const app = express()
  if (trustProxy !== undefined) {
    app.set('trust proxy', trustProxy)
  }
  app.get('/', createRateLimiter(limiterConfig), (request, response) => {
    response.status(200).json({ ok: true })
  })
  return app
}

async function withServer (app, fn) {
  const server = app.listen(0)
  try {
    await new Promise((resolve) => server.once('listening', resolve))
    const { port } = server.address()
    await fn(`http://127.0.0.1:${port}/`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

const statusOf = async (url, headers) => {
  const response = await fetch(url, { headers })
  return response.status
}

test('issue #4: request without forwarding headers is bucketed by client IP', async () => {
  const app = makeApp({ timeFrameInMs: 5000, maxHits: 1 })

  await withServer(app, async (url) => {
    const first = await statusOf(url)
    assert.strictEqual(first, 200, 'first request from this IP is allowed')

    const second = await statusOf(url)
    assert.strictEqual(second, 429, 'second request from the same IP is blocked')
  })
})

test('issue #4: spoofed X-Forwarded-For cannot bypass rate limits when trust proxy is disabled (untrusted proxy)', async () => {
  // Default Express behavior: trust proxy is disabled, so X-Forwarded-For is
  // ignored and every request is identified by the socket address.
  const app = makeApp({ timeFrameInMs: 5000, maxHits: 1 })

  await withServer(app, async (url) => {
    const first = await statusOf(url, { 'x-forwarded-for': '10.0.0.1' })
    assert.strictEqual(first, 200)

    // Repeating the same spoofed value does not create a new identity.
    const repeat = await statusOf(url, { 'x-forwarded-for': '10.0.0.1' })
    assert.strictEqual(repeat, 429)

    // Different spoofed values must NOT create new identities either: this is
    // the bypass described in issue #4 and it must stay blocked.
    const spoof1 = await statusOf(url, { 'x-forwarded-for': '10.0.0.2' })
    assert.strictEqual(spoof1, 429, 'spoofed forwarded-for value must not bypass the rate limit')

    const spoof2 = await statusOf(url, { 'x-forwarded-for': '10.0.0.3' })
    assert.strictEqual(spoof2, 429, 'spoofed forwarded-for value must not bypass the rate limit')

    const spoofMulti = await statusOf(url, { 'x-forwarded-for': '10.0.0.1, 10.0.0.2, 10.0.0.3' })
    assert.strictEqual(spoofMulti, 429, 'multiple spoofed forwarded-for values must not bypass the rate limit')

    // Even a request without any forwarding header shares the same bucket.
    const noHeader = await statusOf(url)
    assert.strictEqual(noHeader, 429)
  })
})

test('issue #4: request behind a trusted proxy (trust proxy = 1) is identified by X-Forwarded-For', async () => {
  const app = makeApp({ timeFrameInMs: 5000, maxHits: 1 }, 1)

  await withServer(app, async (url) => {
    // With trust proxy = 1, Express derives request.ip from the XFF header.
    const first = await statusOf(url, { 'x-forwarded-for': '10.0.0.1' })
    assert.strictEqual(first, 200)

    const repeat = await statusOf(url, { 'x-forwarded-for': '10.0.0.1' })
    assert.strictEqual(repeat, 429, 'same forwarded-for identity is rate limited')

    // A different forwarded-for identity gets its own bucket.
    const other = await statusOf(url, { 'x-forwarded-for': '10.0.0.2' })
    assert.strictEqual(other, 200, 'a different forwarded-for identity has its own bucket')

    const otherRepeat = await statusOf(url, { 'x-forwarded-for': '10.0.0.2' })
    assert.strictEqual(otherRepeat, 429)
  })
})

test('issue #4: multiple forwarded IP values follow Express trust proxy semantics', async () => {
  // trust proxy = 1: the socket peer is the trusted proxy, so the client
  // identity is the entry adjacent to it (the right-most XFF value).
  const appOne = makeApp({ timeFrameInMs: 5000, maxHits: 1 }, 1)
  await withServer(appOne, async (url) => {
    const first = await statusOf(url, { 'x-forwarded-for': '10.0.0.1, 10.0.0.2' })
    assert.strictEqual(first, 200)

    const repeat = await statusOf(url, { 'x-forwarded-for': '10.0.0.1, 10.0.0.2' })
    assert.strictEqual(repeat, 429, 'same multi-value forwarded-for identity is rate limited')

    // The multi-value identity "10.0.0.1, 10.0.0.2" resolves to 10.0.0.2 and
    // must share the bucket of a request whose XFF is exactly "10.0.0.2".
    const sameIdentity = await statusOf(url, { 'x-forwarded-for': '10.0.0.2' })
    assert.strictEqual(sameIdentity, 429, 'multi-value XFF resolves to the same identity as the right-most value')

    // The left-most value (10.0.0.1) is a different identity with its own bucket.
    const leftMost = await statusOf(url, { 'x-forwarded-for': '10.0.0.1' })
    assert.strictEqual(leftMost, 200, 'the left-most XFF value is a different identity')
  })

  // trust proxy = 2: two hops from the socket side are trusted, so the client
  // identity is the left-most of the two XFF values.
  const appTwo = makeApp({ timeFrameInMs: 5000, maxHits: 1 }, 2)
  await withServer(appTwo, async (url) => {
    const first = await statusOf(url, { 'x-forwarded-for': '10.0.0.1, 10.0.0.2' })
    assert.strictEqual(first, 200)

    const repeat = await statusOf(url, { 'x-forwarded-for': '10.0.0.1, 10.0.0.2' })
    assert.strictEqual(repeat, 429, 'same multi-value forwarded-for identity is rate limited')

    // With two trusted hops the identity is 10.0.0.1, sharing the bucket of a
    // request whose XFF is exactly "10.0.0.1".
    const sameIdentity = await statusOf(url, { 'x-forwarded-for': '10.0.0.1' })
    assert.strictEqual(sameIdentity, 429, 'with trust proxy = 2 the multi-value XFF resolves to the left-most value')
  })

  // trust proxy disabled: multiple forwarded values are ignored entirely and
  // share the socket-address bucket.
  const appNone = makeApp({ timeFrameInMs: 5000, maxHits: 1 })
  await withServer(appNone, async (url) => {
    const first = await statusOf(url, { 'x-forwarded-for': '10.0.0.1, 10.0.0.2' })
    assert.strictEqual(first, 200)

    const repeat = await statusOf(url, { 'x-forwarded-for': '10.0.0.1, 10.0.0.2' })
    assert.strictEqual(repeat, 429)

    // The multi-value header shares the bucket of a header-less request.
    const noHeader = await statusOf(url)
    assert.strictEqual(noHeader, 429, 'forwarding headers are ignored when trust proxy is disabled')
  })
})

test('issue #4: IPv4 and IPv6 clients are handled consistently', async () => {
  // A dual-stack server: IPv4 and IPv6 clients each get stable, independent
  // buckets, and neither family can bypass the limit.
  const app = makeApp({ timeFrameInMs: 5000, maxHits: 1 })
  const server = app.listen(0)
  try {
    await new Promise((resolve) => server.once('listening', resolve))
    const { port } = server.address()

    const ipv4Url = `http://127.0.0.1:${port}/`
    const ipv6Url = `http://[::1]:${port}/`

    // IPv4 client: limited per address.
    assert.strictEqual(await statusOf(ipv4Url), 200)
    assert.strictEqual(await statusOf(ipv4Url), 429)

    // IPv6 client: limited per address, independently of the IPv4 client.
    assert.strictEqual(await statusOf(ipv6Url), 200, 'IPv6 client has its own bucket')
    assert.strictEqual(await statusOf(ipv6Url), 429, 'IPv6 client is rate limited consistently')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }

  // Behind a trusted proxy, IPv6 forwarded-for identities are honored too.
  const trustedApp = makeApp({ timeFrameInMs: 5000, maxHits: 1 }, 1)
  await withServer(trustedApp, async (url) => {
    const first = await statusOf(url, { 'x-forwarded-for': '2001:db8::1' })
    assert.strictEqual(first, 200)

    const repeat = await statusOf(url, { 'x-forwarded-for': '2001:db8::1' })
    assert.strictEqual(repeat, 429, 'same IPv6 forwarded-for identity is rate limited')

    const other = await statusOf(url, { 'x-forwarded-for': '2001:db8::2' })
    assert.strictEqual(other, 200, 'a different IPv6 forwarded-for identity has its own bucket')
  })
})