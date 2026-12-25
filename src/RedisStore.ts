import { createClient } from 'redis'
import {
  Store,
  RedisConnectionConfig
} from './Types'

/**
 * Atomically checks the rate limit and increments the current bin.
 *
 * KEYS[1..N] are the bin keys, ordered from the current bin (KEYS[1]) to the oldest bin.
 * ARGV[1] is the max hits limit, ARGV[2] is the bin TTL in milliseconds.
 *
 * Returns 1 if the request is allowed, 0 if the limit is exceeded.
 *
 * Redis executes Lua scripts atomically, so concurrent requests are serialized
 * and cannot exceed the configured limit. The current bin key always ends up
 * with a millisecond TTL: keys created by this script get PEXPIRE on first
 * increment, and any pre-existing key without a TTL (e.g. a legacy key written
 * by an older non-atomic SET + EXPIRE path) is repaired so it can never
 * persist indefinitely.
 */
const SHOULD_ALLOW_LUA_SCRIPT = `
local total = 0
for i = 1, #KEYS do
  local v = redis.call('GET', KEYS[i])
  if v then
    total = total + tonumber(v)
  end
end
if total >= tonumber(ARGV[1]) then
  return 0
end
local newCount = redis.call('INCR', KEYS[1])
if newCount == 1 or redis.call('PTTL', KEYS[1]) < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 1
`

interface RedisStore {
  client: any
  prefix: string
  ttlInMS: number
  binCount: number
  binSizeInMS: number
}

interface StoreConfig {
  ttlInMS: number
  connectionConfig: RedisConnectionConfig
  prefix: string
}

class RedisStore implements Store {
  constructor (storeConfig: StoreConfig) {
    const { connectionConfig } = storeConfig

    let url = `redis://${connectionConfig.host}:${connectionConfig.port}`
    if (typeof connectionConfig.password === 'string' && connectionConfig.password !== null && connectionConfig.password) {
      url = `rediss://${connectionConfig.user}:${connectionConfig.password}@${connectionConfig.host}:${connectionConfig.port}`
    }

    this.client = createClient({ url })
    this.prefix = storeConfig.prefix
    this.ttlInMS = storeConfig.ttlInMS
    this.binCount = 100
    this.binSizeInMS = Math.ceil(storeConfig.ttlInMS / this.binCount)

    this.shouldAllow = this.shouldAllow.bind(this)
    this._getPrefixedKey = this._getPrefixedKey.bind(this)
    this._getPrefixedBinKey = this._getPrefixedBinKey.bind(this)

    this.client.on('error', (error: any) => {
      console.log('Error Redis connection', error)
      process.exit(1)
    })
    this.client.connect()

    process.on('beforeExit', async () => {
      try {
        await this.client.quit()
      } catch (error) {
        // ignore teardown errors; the client is already closed
      }
    })
  }

  _getPrefixedBinKey(key: string, binId: number) {
    return `${this.prefix}::${key}::${binId}`
  }

  async shouldAllow(key: string, maxHits: number): Promise<boolean> {
    const now = Date.now()
    const currentBinId = Math.floor(now / this.binSizeInMS)
    const oldestBinId = currentBinId - this.binCount + 1

    // Current bin key first, so it is passed as KEYS[1] to the Lua script
    const prefixedBinKeys = []
    for (let i = currentBinId; i >= oldestBinId; i--) {
      prefixedBinKeys.push(this._getPrefixedBinKey(key, i))
    }

    // Read-check-increment happens atomically inside Redis:
    // concurrent requests are serialized and cannot exceed maxHits
    const result = await this.client.eval(SHOULD_ALLOW_LUA_SCRIPT, {
      keys: prefixedBinKeys,
      arguments: [String(maxHits), String(Math.max(1, Math.floor(this.ttlInMS)))]
    })

    return result === 1
  }

  _getPrefixedKey (key: string): string {
    const prefixedKey = `${this.prefix}::${key}`
    return prefixedKey
  }
}

export default RedisStore
