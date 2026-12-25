# Rate Limit Middleware
Rate Limiting Middleware for Express

## Installation
```shell
$ npm install --save @k_ankit/rate-limiter
```

## Config
| Field                     | Type       | Default           | Description                                                                                 |
| :------------------------ | :--------- | :---------------- | :------------------------------------------------------------------------------------------ |
| timeFrameInMs             | `Number`   | 10000             | Time window in milliseconds                                                                 |
| maxHits                   | `Number`   | 10                | Maximum number of requests allowed within the time window                                   |
| clientIdentifierHeader    | `String`   |                   | Identifier Header for the client                                                            |
| clientIdentifierExtracter | `Function` |                   | Extract custom identifiers for clients                                                      |
| message                   | `String`   | Too Many Requests | Response body if limit is exceeded                                                          |
| statusCode                | `Number`   | 429               | Status Code if limit is exceeded                                                            |
| prefix                    | `String`   |                   | Prefix to append to the Client Identifier                                                   |
| store                     | `String`   | IN_MEMORY         | Store to be used to store the data, Allowed: 'IN_MEMORY', 'REDIS'                           |
| redisConnectionConfig     | `Object`   |                   | Store Client Config to be used to store the data, Must be provided if `REDIS` store is used |

Note: If `clientIdentifierHeader` and `clientIdentifierExtracter` are not provided Ip address is used as client identifier

Note: When both `clientIdentifierHeader` and `clientIdentifierExtracter` are configured, the header takes precedence. Identifiers that are empty, whitespace-only, or non-string, and exceptions thrown by the extractor, fall back to the Ip based identifier.

## Proxy Configuration (Client Identification)

When no `clientIdentifierHeader` or `clientIdentifierExtracter` is configured, the client identifier is Express's `request.ip`. This value respects Express's [`trust proxy`](https://expressjs.com/en/guide/behind-proxies.html) setting, so spoofed `X-Forwarded-For` headers cannot be used to bypass rate limits unless you explicitly trust a proxy.

### Directly exposed deployments (no proxy)

Leave `trust proxy` unset (the default). Express then derives `request.ip` from the socket address and ignores any `X-Forwarded-For` header sent by clients, so spoofed forwarding headers cannot create new rate-limit identities.

### Behind a trusted proxy (nginx, ALB, etc.)

Configure Express to trust the proxy so that `request.ip` is derived from the `X-Forwarded-For` header correctly:

```typescript
import Express from 'express'

const app = Express()

// Trust the first hop (your proxy)
app.set('trust proxy', 1)
```

You can also pass a function or a list of trusted IP addresses/subnets, as documented in the [Express trust proxy guide](https://expressjs.com/en/guide/behind-proxies.html).

> **Warning:** Do not enable `trust proxy` unless your application is actually behind a trusted proxy. Trusting `X-Forwarded-For` on a directly exposed deployment re-enables the rate-limit bypass through spoofed headers.

> **Breaking change:** Previously, the middleware read the raw `X-Forwarded-For` header unconditionally. Deployments behind a proxy that relied on that behavior must now configure `trust proxy` (e.g., `app.set('trust proxy', 1)`) to identify clients by their original IP.

IPv4 and IPv6 client addresses are handled consistently: the identifier is Express's `request.ip`, which is the socket address for direct connections and is derived from `X-Forwarded-For` according to the `trust proxy` setting when a trusted proxy is configured. Note that Express 4 does not rewrite IPv4-mapped IPv6 addresses (e.g., `::ffff:10.0.0.1` stays distinct from `10.0.0.1`), so each address form forms its own stable bucket.

## Usage

### Basic Example

The below code uses `IN_MEMORY` store.

```typescript
import { createRateLimiter } from '@k_ankit/rate-limiter'
import Express from 'express'

const config = {
  timeFrameInMs: 10000,
  maxHits: 10,
  clientIdentifierHeader: 'x-token'
}

const rateLimiter = await createRateLimiter(config)

const TestRouter = new Express.Router()
TestRouter.get('/test', rateLimiter)
```

The below code uses `REDIS` store.

```typescript
import { createRateLimiter } from '@k_ankit/rate-limiter'
import Express from 'express'

const config = {
  timeFrameInMs: 10000,
  maxHits: 10,
  clientIdentifierHeader: 'x-token',
  store: 'REDIS',
  redisConnectionConfig: {
    host: 'sample.redis.server',
    port: '6379',
    user: 'your_user_here',
    password: 'your_password_here'
  }
}

const rateLimiter = await createRateLimiter(config)

const TestRouter = new Express.Router()
TestRouter.get('/test', rateLimiter)
```