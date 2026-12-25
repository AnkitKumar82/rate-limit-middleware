import {
  Store
} from './Types'

interface WindowEntry {
  count: number
  expiresAt: number
}

interface InMemoryStore {
  dataStore?: Map<string, WindowEntry>
  prefix: string
  timeFrameInMs: number
  sweepTimer?: ReturnType<typeof setInterval>
}

interface StoreConfig {
  prefix: string
  timeFrameInMs: number
}

class InMemoryStore implements Store {
  constructor (config: StoreConfig) {
    this.dataStore = new Map<string, WindowEntry>()
    this.prefix = config.prefix
    this.timeFrameInMs = config.timeFrameInMs

    this.shouldAllow = this.shouldAllow.bind(this)
    this.clearAll = this.clearAll.bind(this)
    this._getPrefixedKey = this._getPrefixedKey.bind(this)
    this._sweepExpiredEntries = this._sweepExpiredEntries.bind(this)

    this.sweepTimer = setInterval(this._sweepExpiredEntries, this.timeFrameInMs)
    const sweepTimerWithUnref = this.sweepTimer as unknown as { unref?: () => void }
    if ((sweepTimerWithUnref != null) && typeof sweepTimerWithUnref.unref === 'function') {
      sweepTimerWithUnref.unref()
    }
  }

  async shouldAllow (key: string, maxHits: number): Promise<boolean> {
    const prefixedKey = this._getPrefixedKey(key)
    const now = Date.now()
    const entry = this.dataStore?.get(prefixedKey)

    if (!entry || now >= entry.expiresAt) {
      this.dataStore?.set(prefixedKey, { count: 1, expiresAt: now + this.timeFrameInMs })
      return true
    }

    if (entry.count >= maxHits) return false

    this.dataStore?.set(prefixedKey, { count: entry.count + 1, expiresAt: entry.expiresAt })
    return true
  }

  _getPrefixedKey (key: string): string {
    const prefixedKey = `${this.prefix}::${key}`
    return prefixedKey
  }

  _sweepExpiredEntries () {
    const now = Date.now()
    for (const [prefixedKey, entry] of this.dataStore ?? []) {
      if (now >= entry.expiresAt) {
        this.dataStore?.delete(prefixedKey)
      }
    }
  }

  async clearAll () {
    this.dataStore?.clear()
  }
}

export default InMemoryStore
