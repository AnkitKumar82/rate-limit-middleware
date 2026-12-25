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

    const clientIdentifier = await resolveClientIdentifier(request, response, next, config)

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
 * - `clientIdentifierHeader`: when provided (not `undefined`/`null`), it must be a non-empty string
 * - `clientIdentifierExtracter`: when provided (not `undefined`/`null`), it must be a function
 *
 * All of the following are valid: neither option provided (IP fallback), header only,
 * extractor only, and both provided (header takes precedence).
 */
export function validateClientIdentifierConfig (config: CreateRateLimiterInput): void {
  const { clientIdentifierHeader, clientIdentifierExtracter } = config

  if (clientIdentifierHeader !== undefined && clientIdentifierHeader !== null) {
    if (typeof clientIdentifierHeader !== 'string' || clientIdentifierHeader === '') {
      throw new CustomError({
        ...ERRORS.INVALID_CONFIG,
        message: 'Invalid config: clientIdentifierHeader must be a non-empty string'
      })
    }
  }

  if (clientIdentifierExtracter !== undefined && clientIdentifierExtracter !== null) {
    if (typeof clientIdentifierExtracter !== 'function') {
      throw new CustomError({
        ...ERRORS.INVALID_CONFIG,
        message: 'Invalid config: clientIdentifierExtracter must be a function'
      })
    }
  }
}

/**
 * Resolves the client identifier for a request.
 *
 * Precedence:
 * 1. `clientIdentifierHeader` (when configured and the header value is a non-empty string)
 * 2. `clientIdentifierExtracter` (when configured and it resolves to a non-empty string;
 *    exceptions thrown by the extractor are caught and do not crash the application)
 * 3. Fallback: `x-forwarded-for` header, then `socket.remoteAddress`, then `''`
 */
export async function resolveClientIdentifier (
  request: Request,
  response: Response,
  next: NextFunction,
  config: CreateRateLimiterInput
): Promise<string> {
  const { clientIdentifierHeader, clientIdentifierExtracter } = config

  if (typeof clientIdentifierHeader === 'string' && clientIdentifierHeader !== '') {
    const headerValue = request.header(clientIdentifierHeader)
    // Express can return string[] for repeated headers; treat non-strings as invalid
    if (typeof headerValue === 'string' && headerValue !== '') {
      return headerValue
    }
  }

  if (typeof clientIdentifierExtracter === 'function') {
    try {
      const extracted = await clientIdentifierExtracter(request, response, next)
      if (typeof extracted === 'string' && extracted !== '') {
        return extracted
      }
    } catch {
      // Extractor failures must not crash the application; fall back to IP-based identification
    }
  }

  const xForwardedFor = typeof request.headers['x-forwarded-for'] === 'string' ? request.headers['x-forwarded-for'] : ''
  return xForwardedFor || request.socket.remoteAddress || ''
}
