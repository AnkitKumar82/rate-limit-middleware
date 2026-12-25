const test = require('node:test')
const assert = require('node:assert')
const express = require('express')
const { createRateLimiter } = require('../dist/index.js')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function withServer (middleware, fn) {
  const app = express()
  app.get('/', middleware, (request, response) => {
    response.status(200).json({ ok: true })
  })

  const server = app.listen(0)
  try {
    await new Promise((resolve) => server.once('listening', resolve))
    const { port } = server.address()
    await fn(`http://127.0.0.1:${port}/`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('end-to-end: express app blocks with 429 within the window and recovers after expiration', async () => {
  const middleware = createRateLimiter({
    timeFrameInMs: 100,
    maxHits: 2,
    clientIdentifierHeader: 'x-client'
  })

  await withServer(middleware, async (url) => {
    const first = await fetch(url, { headers: { 'x-client': 'client-a' } })
    assert.strictEqual(first.status, 200)

    const second = await fetch(url, { headers: { 'x-client': 'client-a' } })
    assert.strictEqual(second.status, 200)

    const blocked = await fetch(url, { headers: { 'x-client': 'client-a' } })
    assert.strictEqual(blocked.status, 429)
    assert.strictEqual(await blocked.text(), 'Too Many Requests')

    await sleep(150)

    const recovered = await fetch(url, { headers: { 'x-client': 'client-a' } })
    assert.strictEqual(recovered.status, 200, 'client recovers after the window expires')

    // And the new window enforces the limit again
    await fetch(url, { headers: { 'x-client': 'client-a' } })
    const blockedAgain = await fetch(url, { headers: { 'x-client': 'client-a' } })
    assert.strictEqual(blockedAgain.status, 429)
  })
})

test('end-to-end: different clients maintain independent counters', async () => {
  const middleware = createRateLimiter({
    timeFrameInMs: 100,
    maxHits: 1,
    clientIdentifierHeader: 'x-client'
  })

  await withServer(middleware, async (url) => {
    const allowedA = await fetch(url, { headers: { 'x-client': 'client-a' } })
    assert.strictEqual(allowedA.status, 200)

    const blockedA = await fetch(url, { headers: { 'x-client': 'client-a' } })
    assert.strictEqual(blockedA.status, 429)

    const allowedB = await fetch(url, { headers: { 'x-client': 'client-b' } })
    assert.strictEqual(allowedB.status, 200, 'client B is not affected by client A')
  })
})