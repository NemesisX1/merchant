# AGENT.md — Merchant

Open-source commerce backend for Cloudflare + Moneroo. API-first, single Durable Object, zero config.

## Quick Commands

```bash
# Install dependencies (pnpm only — no npm/yarn)
pnpm install

# Start dev server (port 8787)
pnpm dev

# Typecheck
pnpm exec tsc --noEmit              # root (API)
cd admin && pnpm exec tsc --noEmit  # admin dashboard

# Initialize API keys (local)
pnpm exec tsx scripts/init.ts

# Seed demo data
pnpm exec tsx scripts/seed.ts http://localhost:8787 sk_your_admin_key

# Deploy to Cloudflare
pnpm exec wrangler deploy
```

## Package Manager

**pnpm is the only supported package manager.** All `package.json` files use `pnpm exec` in scripts. The root declares `"packageManager": "pnpm@9.15.0"`. Do not use `npm` or `yarn`.

## Project Structure

```
merchant/
├── src/                  # Hono API (Cloudflare Worker)
│   ├── index.ts          # Entry point — mounts all routes, OpenAPI doc, Scalar UI
│   ├── do.ts             # MerchantDO — single Durable Object with SQLite + WebSocket
│   ├── db.ts             # Thin query/run wrapper over DOStub RPC
│   ├── types.ts          # Env, DOStub, AuthContext, ApiError, helpers
│   ├── schemas.ts        # Zod + OpenAPI schemas (request/response validation)
│   ├── config/
│   │   └── rate-limits.ts
│   ├── lib/
│   │   └── webhooks.ts   # Outbound webhook dispatch (HMAC-SHA256 signed)
│   ├── middleware/
│   │   ├── auth.ts       # API key + OAuth 2.0 auth
│   │   └── rate-limit.ts # In-memory sliding window rate limiter
│   └── routes/
│       ├── catalog.ts      # Products & variants CRUD
│       ├── checkout.ts     # Carts → Moneroo checkout
│       ├── orders.ts       # Order management, refunds
│       ├── inventory.ts    # Stock levels, adjustments
│       ├── customers.ts    # Customer CRUD, addresses
│       ├── images.ts       # R2 image upload/delete
│       ├── setup.ts        # Store config (Moneroo keys)
│       ├── webhooks.ts     # Moneroo webhook receiver
│       ├── webhooks-outbound.ts  # Outbound webhook CRUD
│       ├── discounts.ts    # Discount codes (in-app only)
│       ├── oauth.ts        # OAuth 2.0 (PKCE + magic links)
│       └── ucp.ts          # Universal Commerce Protocol
├── admin/                # React SPA (Vite + Tailwind v4)
│   ├── src/
│   │   ├── App.tsx        # Hash-routed SPA
│   │   ├── pages/         # Orders, Customers, Inventory, Products, Webhooks, Login
│   │   ├── components/    # Layout, Modal, SlideOver, StatusBadge
│   │   └── lib/
│   │       ├── api.ts     # Typed API client
│   │       └── store.ts   # localStorage auth/theme state
│   └── wrangler.jsonc     # Deploy as Workers Sites
├── example/              # Vanilla JS storefront (Tailwind CDN)
├── scripts/              # init.ts, seed.ts, migrate-d1-to-do.ts
├── schema-d1.sql         # D1 export schema (historical reference)
├── schema-postgres.sql   # Postgres migration schema
└── wrangler.jsonc        # Worker config (DO binding, R2, cron)
```

## Architecture

### Single Durable Object

Everything lives in one `MerchantDO` instance using embedded SQLite. All route handlers make RPC calls to this DO via the `c.var.db` stub (types in `types.ts`).

```
Request → Hono middleware → route handler → stub.query()/run() → MerchantDO (SQLite)
                                                         ↓
                                               broadcast() → WebSocket clients
```

- `do.ts:340` — `MerchantDO extends DurableObject` — schema creation, SQL exec, WebSocket handling, cart cleanup
- `db.ts:8` — `getDb(stub)` wraps the DO stub into a `{ query, run }` interface
- Route handlers never import SQLite directly; they always go through `getDb(c.var.db)`

### Database Schema (SQLite in DO)

Tables: `api_keys`, `products`, `variants`, `inventory`, `inventory_logs`, `carts`, `cart_items`, `orders`, `order_items`, `refunds`, `discounts`, `discount_usage`, `customers`, `customer_addresses`, `events`, `webhooks`, `webhook_deliveries`, `oauth_clients`, `oauth_authorizations`, `oauth_tokens`, `config`, `ucp_checkout_sessions`

Schema is auto-created on first DO access via `ensureInitialized()` in `do.ts:350`.

### Auth

Two auth mechanisms, both in `middleware/auth.ts`:

1. **API keys** — `pk_*` (public, read-only) and `sk_*` (admin, full access). SHA-256 hashed, stored in `api_keys` table.
2. **OAuth 2.0** — PKCE flow with magic link auth. Tokens are 64-char hex strings, hashed for storage.

Auth middleware runs on `/v1/*` routes. OAuth tokens are detected by format (64 hex chars), then validated against `oauth_tokens` table.

### Routes

All routes use `@hono/zod-openapi` for typed request/response validation. Route files export Hono sub-apps mounted in `index.ts`:

| Route file | Mount path | Auth |
|---|---|---|
| `setup.ts` | `/v1/setup` | admin |
| `catalog.ts` | `/v1/products` | admin (write), public (read) |
| `inventory.ts` | `/v1/inventory` | admin |
| `checkout.ts` | `/v1/carts` | public |
| `orders.ts` | `/v1/orders` | admin |
| `customers.ts` | `/v1/customers` | admin |
| `webhooks.ts` | `/v1/webhooks` | none (Moneroo signature) |
| `webhooks-outbound.ts` | `/v1/webhooks` | admin |
| `images.ts` | `/v1/images` | admin |
| `discounts.ts` | `/v1/discounts` | admin |
| `oauth.ts` | `/oauth` | mixed |
| `ucp.ts` | `/ucp` | public |

### Moneroo Integration

- `src/routes/webhooks.ts` — Receives `payment.success`, creates order, deducts inventory
- `src/routes/checkout.ts` — Creates Moneroo payments from carts
- `src/routes/discounts.ts` — In-app discount codes (no external sync)
- Moneroo keys are stored in the `config` table (via `/v1/setup/moneroo`), NOT in env vars

### WebSocket (Real-time)

DO-native WebSocket. Clients connect to `/ws?topics=cart,order,inventory`. The DO maintains a `sessions` Map of connected WebSockets with topic subscriptions. Events are broadcast via `broadcast()` in `do.ts:425`.

### Cron

`wrangler.jsonc` triggers every 15 minutes. The `scheduled` handler in `index.ts:88` calls `cleanupExpiredCarts()` to expire old carts and release reserved inventory.

## Development

### Prerequisites

- Node.js 18+
- pnpm (enforced via `packageManager` field)
- Cloudflare account (for deploy)

### Local Dev

```bash
pnpm install
pnpm exec tsx scripts/init.ts     # Creates admin + public API keys
pnpm dev                           # Starts wrangler dev on :8787
```

### Admin Dashboard

```bash
cd admin
pnpm install
pnpm dev                           # Vite dev server on :5173
```

Connect with API URL (`http://localhost:8787`) and admin key (`sk_...`).

### Testing Changes

No test suite exists. Manual verification:

1. `pnpm exec tsc --noEmit` — must pass
2. `pnpm dev` — API starts without errors
3. Test endpoints with curl against `localhost:8787`
4. `cd admin && pnpm exec tsc --noEmit` — admin compiles

## Key Patterns

### Adding a new route

1. Create `src/routes/my-route.ts` exporting a Hono sub-app
2. Define Zod schemas in `src/schemas.ts` for request/response
3. Use `createRoute()` from `@hono/zod-openapi` for typed endpoints
4. Apply `authMiddleware` and/or `adminOnly` as needed
5. Mount in `src/index.ts`: `app.route('/v1/my-route', myRoute)`

### Database queries

```typescript
import { getDb } from '../db';

const db = getDb(c.var.db);
const rows = await db.query<MyType>('SELECT * FROM products WHERE id = ?', [id]);
const result = await db.run('INSERT INTO products (...) VALUES (...)', [params]);
// result.changes tells you how many rows were affected
```

### Error handling

```typescript
import { ApiError } from '../types';

throw ApiError.notFound('Product not found');
throw ApiError.invalidRequest('Invalid price', { field: 'price_cents' });
throw ApiError.insufficientInventory('TEE-BLK-M');
```

All `ApiError` instances are caught by the error handler in `index.ts:39` and returned as `{ error: { code, message, details? } }`.

### WebSocket broadcast

```typescript
// From any route handler or DO method:
c.var.db.broadcast({
  type: 'order.created',
  data: { order_id: id, ... },
  timestamp: new Date().toISOString(),
});
```

## Tech Stack

| Layer | Technology |
|---|---|
| Runtime | Cloudflare Workers |
| Framework | Hono + OpenAPIHono |
| Database | Durable Objects (embedded SQLite) |
| Real-time | WebSocket (DO native) |
| Object Storage | R2 (images) |
| Payments | Moneroo |
| Validation | Zod + @hono/zod-openapi |
| API Docs | OpenAPI 3.0 + Scalar UI |
| Admin | React 18, Vite 6, Tailwind v4, TanStack Query v5 |
| Language | TypeScript (strict, ES2022) |
| Package Manager | pnpm |

## Environment

No `.env` files. Secrets (Moneroo keys) are stored in the SQLite `config` table via the `/v1/setup/init` and `/v1/setup/moneroo` endpoints. The `wrangler.jsonc` defines bindings:

- `MERCHANT` — Durable Object namespace
- `IMAGES` — R2 bucket
- `IMAGES_URL` — Public URL for images
- `MONEROO_SECRET_KEY`, `MONEROO_WEBHOOK_SECRET` — Optional env overrides

## Deploy

```bash
# First deploy (auto-provisions DO + R2)
pnpm exec wrangler deploy

# Init keys against production
pnpm exec tsx scripts/init.ts --remote

# Set Moneroo keys
curl -X POST https://your-store.workers.dev/v1/setup/moneroo \
  -H "Authorization: Bearer sk_..." \
  -H "Content-Type: application/json" \
  -d '{"moneroo_secret_key":"sk_live_..."}'

# Admin dashboard
cd admin && pnpm exec wrangler deploy
```

## Common Issues

- **TypeScript errors after dep upgrade**: Run `pnpm exec tsc --noEmit` to check. Moneroo API changes may require type updates.
- **DO not initializing**: The schema auto-creates on first access. If stuck, delete the DO via `wrangler delete` and redeploy.
- **WebSocket not connecting**: Ensure the DO binding is configured in `wrangler.jsonc` and you're using `wss://` in production.
