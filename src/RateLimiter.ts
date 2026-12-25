import { Request, Response, NextFunction } from 'express'
import {
  CreateRateLimiterInput,
  CreateRateLimiterOutput,
  Store
} from './Types'
import {
  DEFAULT_CONFIG,
  ERRORS,
  STORE_ENUM
} from './Constants'
import InMemoryStore from './InMemoryStore'
import RedisStore from './RedisStore'
import CustomError from './Helpers/CustomError'

export function createRateLimiter (customConfig: CreateRateLimiterInput): CreateRateLimiterOutput {
  const config = { ...DEFAULT_CONFIG, ...customConfig }
  validateClientIdentifierConfig(config)

  let memoryStore: Store

  switch (config.store) {
    case STORE_ENUM.IN_MEMORY: {
      const inMemoryStoreConfig = {
        prefix: config.prefix,
        timeFrameInMs: config.timeFrameInMs
      }
      memoryStore = new InMemoryStore(inMemoryStoreConfig)

      break
    }

    case STORE_ENUM.REDIS: {
      if (config.redisConnectionConfig === undefined) {
        throw new CustomError(ERRORS.INVALID_MEMORY_STORE)
      }

      const redisStoreConfig = {
        connectionConfig: config.redisConnectionConfig,
        prefix: config.prefix,
        ttlInMS: config.timeFrameInMs
      }

      memoryStore = new RedisStore(redisStoreConfig)
      break
    }

    default: throw new CustomError(ERRORS.INVALID_MEMORY_STORE)
  }

  return async (request: Request, response: Response, next: NextFunction): Promise<any> => {
    const {
      maxHits,
      statusCode,
      message
    } = config

    const clientIdentifier = await _resolveClientIdentifier(config, request, response, next)

    const shouldAllow = await memoryStore.shouldAllow(clientIdentifier, maxHits)
    if (!shouldAllow) {
      response.status(statusCode)
      return response.send(message).end()
    } else {
      process.nextTick(next)
    }
  }
}

/**
 * Validates the custom client identifier configuration.
 *
 * Each option is validated independently:
 * - `clientIdentifierHeader`, if provided, must be a non-empty string
 * - `clientIdentifierExtracter`, if provided, must be a function
 * - Neither option is required; when both are omitted the client IP address is used
 *
 * When both options are configured, the header takes precedence over the extractor.
 */
export function validateClientIdentifierConfig (config: CreateRateLimiterInput): void {
  const { clientIdentifierHeader, clientIdentifierExtracter } = config

  if (clientIdentifierHeader !== undefined &&
    (typeof clientIdentifierHeader !== 'string' || clientIdentifierHeader === '')) {
    throw new CustomError(ERRORS.INVALID_CONFIG)
  }

  if (clientIdentifierExtracter !== undefined && typeof clientIdentifierExtracter !== 'function') {
    throw new CustomError(ERRORS.INVALID_CONFIG)
  }
}

/**
 * Resolves the client identifier for a request.
 *
 * Precedence: identifier header -> custom extractor -> IP address.
 * Invalid identifiers (empty, whitespace-only, non-string) and exceptions thrown
 * by the extractor fall back to the IP-based identifier instead of crashing
 * the request pipeline.
 */
async function _resolveClientIdentifier (config: CreateRateLimiterInput, request: Request, response: Response, next: NextFunction): Promise<string> {
  const { clientIdentifierHeader, clientIdentifierExtracter } = config

  if (typeof clientIdentifierHeader === 'string' && clientIdentifierHeader !== '') {
    const headerValue = request.header(clientIdentifierHeader)
    if (typeof headerValue === 'string' && headerValue.trim() !== '') {
      return headerValue
    }
  }

  if (typeof clientIdentifierExtracter === 'function') {
    try {
      const extractedIdentifier = await clientIdentifierExtracter(request, response, next)
      if (typeof extractedIdentifier === 'string' && extractedIdentifier.trim() !== '') {
        return extractedIdentifier
      }
    } catch (e) {
      // Extractor failures must not crash the application; fall back to the IP identifier
    }
  }

  // Use Express's request.ip, which respects the app's `trust proxy` setting:
  // with trust proxy disabled (default) it returns the socket address and ignores
  // spoofable X-Forwarded-For headers; with trust proxy enabled it parses XFF per
  // Express's rules.
  const ipIdentifier = request.ip || request.socket?.remoteAddress || ''
  return typeof ipIdentifier === 'string' && ipIdentifier.trim() !== '' ? ipIdentifier : ''
}