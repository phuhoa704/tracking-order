# Architecture

Record only what is hard to see from the code. Hard-to-reverse decisions go to ADRs in `docs/adr/`.

## Stack
- pnpm + Turborepo monorepo, TypeScript 5.8, Node.
- API: NestJS 11 (Express), Prisma, PostgreSQL 16, BullMQ on Redis 7, Passport JWT, class-validator, Swagger. Postgres and Redis run in `docker-compose.yml`.
- Web: Next.js 15 App Router, React 19, Tailwind CSS 4 (`@theme` in `globals.css`), next-intl (en, vi), axios, lucide-react, Inter and JetBrains Mono.
- Shared: `@oms/shared` (types, zod), `@oms/database` (Prisma schema, client, seed).
- Tests: jest + ts-jest in apps/api. No linter configured.

## Modules

| Module | Directory | Responsibility |
|---|---|---|
| api | `apps/api/src` | NestJS app: auth, orders, products, warehouses, customers, channels, shipping, finance, notifications, locations, prisma |
| channels | `apps/api/src/channels` | Marketplace adapters (Shopee, TikTok, Lazada), sync queue processor, token encryption, webhooks |
| shipping | `apps/api/src/shipping` | Carrier adapters (GHN, GHTK, VTP), waybills, tracking webhooks |
| web | `apps/web/src` | `app/(oms)/*` pages wrap `views/*View.tsx`; `components`, `hooks` (data fetching), `lib/api.ts` |
| web proxy | `apps/web/src/app/api/[...path]/route.ts` | Proxies browser `/api/*` to the NestJS API (`API_INTERNAL_URL`); forwards only `authorization`, `content-type`, `accept` and `x-forwarded-for` |
| database | `packages/database` | Prisma schema and seed |
| shared | `packages/shared` | Types shared by api and web |
| framework | none | Frameworks are installed dependencies; nothing is vendored |

## Extension points
- New API area: a Nest module under `apps/api/src/<area>` registered in `app.module.ts`; several modules keep controller, service and DTOs in one `*.module.ts`.
- New marketplace or carrier: implement `channel-adapter.interface.ts` or `carrier-adapter.interface.ts` in `adapters/`.
- Background work: BullMQ queue + `@Processor` (see `channel-sync.processor.ts`). Recurring work: `Queue.upsertJobScheduler` at bootstrap in its own provider (see `shopee-token-refresh.service.ts`); the tick job may be handled by the service that queues the work (see `shopee-order-sync-scheduler.service.ts` and `ChannelSyncService.enqueueScheduledOrderSyncs`).
- New screen: `app/(oms)/<route>/page.tsx` + view in `views/`, nav entry in `OmsShell.tsx` `NAV_ITEMS`, strings in `messages/en.json` and `vi.json`.
- Schema changes: `packages/database/prisma/schema.prisma`, applied with `pnpm db:push` (no `prisma/migrations` yet; a baselined first migration is its own task before a production database exists). Before adding a unique key, run `pnpm --filter @oms/database exec tsx prisma/check-unique-conflicts.ts` (read-only; extend its queries for the new key); rows it lists are never deleted or reset without the user.

## Framework patches
None.

| File | Change | Why |
|---|---|---|

## Main data flow
Browser -> Next.js `/api/*` proxy -> NestJS (`/api`, JWT) -> Prisma -> Postgres. Marketplace and carrier webhooks (`/webhooks/*`) and sync jobs update orders, stock and shipments; sync work runs through BullMQ. Without marketplace credentials the adapters run in sandbox/mock mode (`.env.example`).

## Marketplace live mode
- Shopee: `SHOPEE_ENV` (test | live) picks the Open Platform host; Partner ID/Key come only from the deployment .env; shop access/refresh tokens are stored encrypted (`crypto.service.ts`, AES-256-GCM). Live mode requires a real `ENCRYPTION_KEY`.
- Shopee client: `ShopeeClient` (`apps/api/src/channels/adapters/shopee-client.ts`, a plain class built by `ShopeeAdapter`) signs every request and calls the host chosen by `SHOPEE_ENV` (`SHOPEE_API_HOST` overrides it); later Shopee calls (orders, listings, stock) go through its `shopRequest`. An invalid `SHOPEE_ENV` stops the API at start.
- OAuth: the API issues the authorize URL with a one-time state kept in Redis (bound to organization and user); Shopee redirects to the web page `/channels/callback/shopee`, which posts code, shop id and state to the API. Endpoints in `apps/api/src/channels/shopee-oauth.controller.ts`; state keys `oauth:shopee:state:<state>` live on the BullMQ Redis connection (`queue.client`), TTL 10 minutes, read and deleted at once with GETDEL.
- Tokens: `ShopeeTokenRefreshService` (`apps/api/src/channels/shopee-token-refresh.service.ts`) registers the BullMQ job scheduler `shopee-token-refresh` (every 30 min) at bootstrap; a Shopee refusal marks the connection EXPIRED, a temporary failure (no status, 429, 5xx) retries next run.
- Order sync schedule: `ShopeeOrderSyncSchedulerService` (`apps/api/src/channels/shopee-order-sync-scheduler.service.ts`) registers the job scheduler `shopee-order-sync` (every 10 min) at bootstrap; its tick job `schedule-shopee-order-sync` runs `ChannelSyncService.enqueueScheduledOrderSyncs`, which calls `enqueueOrderSync` per live CONNECTED Shopee shop. Every `sync-orders` job uses jobId = its SyncJobLog id and the BullMQ deduplication id `sync-orders-<connectionId>` (atomic in Redis, held while the job waits, retries or runs); a duplicate answer deletes the new log and returns the pending one.
- Shopee order fetch: `adapters/shopee-orders.ts` (plain functions over `ShopeeClient.shopRequest`): `get_order_list` by `update_time` in windows of at most 15 days with cursor paging, then `get_order_detail` in batches of 50, normalized to `NormalizedExternalOrder`; all-or-nothing (any Shopee error propagates, no partial list). `IChannelAdapter.fetchRecentOrders(accessToken, shopId, isSandbox, since?)` takes an optional `since`; adapters without a time filter ignore it.
- Sync window: `ChannelSyncService.executeOrderSync` passes `since = max(lastSyncedAt − ORDER_SYNC_OVERLAP_MS (10 min), run start − ORDER_SYNC_MAX_LOOKBACK_MS (15 days))` (15 days back without `lastSyncedAt`), computed only from `ChannelConnection.lastSyncedAt` and the clock, never from a request or job payload; `lastSyncedAt` is set to the run's start time, and only when no order was held back for unmapped SKUs.
- Listing import queuing: every `import-listings` job uses jobId = its SyncJobLog id and the BullMQ deduplication id `import-listings-<connectionId>`, as `sync-orders`; a missing warehouse throws `UnrecoverableError` (no retry).
- Stock push: `adapters/shopee-stock.ts` (plain functions over `ShopeeClient.shopRequest`) sends `update_stock` once per Shopee item, items in sequence (path and fields unverified, kept in that file only). A `push-inventory` job for a shop uses jobId = its SyncJobLog id and the BullMQ deduplication id `push-inventory-<connectionId>`, as `sync-orders`; the connection-less broadcast (stock adjustment in `products.module.ts`, retry of a log without a shop) has no deduplication id and reaches only CONNECTED sandbox shops. `IChannelAdapter.pushInventory` may return `failed` listings (SKU and reason); only accepted listings get `lastPushedStock`/`lastPushedAt`.
- Listing import: `adapters/shopee-listings.ts` (plain functions over `ShopeeClient.shopRequest`: `get_item_list` per item status, `get_item_base_info` in batches of 50, `get_model_list` per item; all-or-nothing) feeds `ListingImportService` (`listing-import.service.ts`), which the IMPORT_LISTINGS job (`import-listings`, queued by `POST /channels/:id/import-listings`, handled by `ChannelSyncProcessor`) runs to create products, variants, stock and mappings or only map existing master SKUs.
- Ingest (`ingestNormalizedOrder`): an existing order is matched on `organizationId` + `channel` + `externalOrderId` (unique key in the database; a P2002 on the new-order write re-runs the ingest once as an existing order); a listing matches an item SKU trimmed and ignoring case, only when its variant is in the order's organization; every item's variant is resolved before any write; the last marketplace status is the `toState` of the latest `OrderStatusHistory` row with note `Synced from <CHANNEL>` and no `changedBy`.
- Order stock: `apps/api/src/orders/order-stock.ts` is the one place for order stock moves; an order's stock phase comes from its StockMovement rows with `referenceId` = order id (any ADJUSTMENT → untracked, a first-sync import; else RESTOCK, DEDUCT, RESERVE minus RELEASE), never from its status. PATCH /orders/:id/status and `ingestNormalizedOrder` call `moveOrderStock` inside their transaction after locking the order row (`SELECT … FOR UPDATE`); moves use the order's own `warehouseId`. `shipping.service.ts` `createBulkWaybills` and `applyTrackingEvent` call `moveOrderStock` the same way: `lockOrder` first, then the order re-read with its items inside the same transaction, then stock, status and history; the carrier HTTP call (`adapter.createWaybill`) stays outside the transaction. `lockOrder(tx, orderId, organizationId)` locks by order id and organization id; on New → Confirmed and on a waybill from New (the only moves that can refuse) `moveOrderStock` first reads each distinct variant's `InventoryLevel` with `SELECT … FOR UPDATE` in ascending variant id order and checks availability on those locked rows (same-variant lines summed); all level writes also go in ascending variant id order, so concurrent transactions lock levels in one order. Order codes come from `apps/api/src/orders/order-code.ts` `createWithOrderCode`, which draws a code per attempt and retries a clash on the unique (organizationId, orderCode) key in a new transaction (5 attempts, then 409); `OrdersController.create` and `ingestNormalizedOrder` wrap their create transaction in it.
- Orders arrive by scheduled polling per live shop (docs/adr/001-marketplace-polling-first.md); webhooks are a fast path through the same idempotent ingest.
- Job errors: catch paths of channel jobs store and log `safeErrorText(err)` (`channel-sync.service.ts`): Prisma and other unexpected errors only by name and code, because Prisma messages quote query arguments (buyer data). They rethrow `safeJobError(err)` (an `UnrecoverableError` unchanged, else a new Error with the safe text) so BullMQ's failedReason and stack in Redis hold no buyer data; Shopee values that reach a log line or an error go through `adapters/shopee-values.ts` (`oneLine` flattens control characters), and `ShopeeApiError` stores its code and message on one line; `sync-orders`, `push-inventory`, `import-listings` and `process-webhook` jobs use removeOnComplete true and removeOnFail 20.
- Webhooks: the API is created with `rawBody: true`; signatures are checked on `req.rawBody`; events are routed by channel + shop id only.
- Marketplace API details are unverified until checked against the official docs; tests mock HTTP.

## Conventions
- API: REST under `/api`, one controller per resource; webhooks under `/webhooks/<provider>`.
- Errors: Nest HTTP exceptions; 400 for a bad request or a resource not in the caller's organization, 401 for a missing JWT or a bad webhook signature, 403 for a role that may not perform the action.
- Authentication and authorization: JWT bearer (secret from `resolveJwtSecret` in `apps/api/src/auth/jwt.strategy.ts`: no default, the API refuses to start without a usable JWT_SECRET); channel answers select their fields and never return token columns; roles Owner, Manager, Order staff, Warehouse staff, Accountant (`apps/api/src/auth/auth.decorators.ts`); tenancy by Organization and Membership; role checks use `@Roles(...)` with `RolesGuard` (`apps/api/src/auth/roles.guard.ts`) placed after `JwtAuthGuard`, which reads the role from Membership on each request, not from the JWT claim; sign-in throttle: `LoginThrottleService` (`apps/api/src/auth/login-throttle.ts`) is called by `POST /auth/login` before the password check; its counters (`auth:login:ip:<address>`, `auth:login:email:<sha256 of the normalized email>`) live on the BullMQ Redis connection (`@InjectQueue(CHANNEL_SYNC_QUEUE)` and `await queue.client`, the queue exported by `ChannelsModule`), and sign-in fails while Redis is down; the client address is Express `req.ip` with `trust proxy` set in `main.ts` from `API_TRUST_PROXY` (default `loopback`), so `X-Forwarded-For` is trusted only from the web proxy; the web proxy forwards the rightmost entry of the incoming `x-forwarded-for`; every query filters by the caller's organizationId, including logs of shared tables such as WebhookEvent (matched through the organization's ChannelConnections).
