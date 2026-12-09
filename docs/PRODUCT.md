# Product

VietOMS: an omnichannel order management system for Vietnamese online sellers. It collects orders from marketplaces (Shopee, TikTok Shop, Lazada) and manual channels, tracks stock across warehouses, ships through local carriers (GHN, GHTK, VTP) and reconciles COD cash. Staff work in a web back office (English and Vietnamese).

## Features

One row per feature; Summary ≤ 300 characters: what it does, main screens, main APIs. The planner reads this table first and opens a spec only when relevant.

| Feature | Summary | Spec | Status |
|---|---|---|---|
| Sign-in and accounts | JWT login, register, profile, password and organization settings; roles Owner, Manager, Order staff, Warehouse staff, Accountant. Screens: login, /profile. API: /auth/*. (api auth module, LoginView, ProfileView) | none | done |
| Dashboard and analytics | KPI cards and analytics of orders and revenue. Screen: /dashboard. API: GET /orders/summary, GET /finance/analytics. (KpiCards, AnalyticsView) | none | done |
| Order management | List, filter, view and create orders from any channel; move them through the status flow (New to Delivered/Returned/Cancelled) with history. Screen: /orders. API: /orders. (orders module, OrdersView, CreateOrderModal) | none | done |
| Marketplace channels | Shops of Shopee/TikTok/Lazada (encrypted tokens), SKU mapping, order sync and stock push via BullMQ jobs, webhooks, sync logs and retry; sandbox/mock mode when credentials are blank. Screen: /channels. API: /channels, /webhooks/*. (channels module) | docs/specs/marketplace-sync.md | done |
| Inventory and warehouses | Products, variants, per-warehouse stock levels, stock adjustment; warehouse list and route preview. Screen: /inventory. API: /products, /warehouses. (products, warehouses modules, InventoryView) | none | done |
| Fulfillment and shipping | Connect carriers GHN/GHTK/VTP, shipping estimate, waybills, shipments, picking list, tracking events via carrier webhooks. Screen: /fulfillment. API: /shipping, /webhooks/ghn,ghtk,vtp. (shipping module, FulfillmentView) | none | done |
| COD reconciliation | Import carrier COD statements, match them to orders, settle, export MISA CSV for accounting. Screen: /cod. API: /finance/reconciliations, /finance/export/misa-csv. (finance module, CodReconciliationView) | none | done |
| Customers | Customer list. Screen: /customers. API: GET /customers. (customers module, CustomersView) | none | done |
| Operations and notifications | Operations screen for sync and notification activity; ZNS message sending and log. Screen: /operations. API: /notifications. (notifications module, OperationsView) | none | done |
| Vietnam address data | Province, district and ward lookup for order addresses. API: /locations/*. (locations module, useVnLocations) | none | done |
| Localization | UI in English and Vietnamese via next-intl with a language switcher. (apps/web/messages, LanguageSwitcher) | none | done |
| Live Shopee connection | Connect a real Shopee shop (test or live env) by OAuth, refresh tokens, pull real orders every 10 min (15-day first window), import listings as products and mappings, push stock by hand. Screen: /channels, /channels/callback/shopee. API: /channels/shopee/*. | docs/specs/marketplace-sync.md | done |
| Channel permissions | Only Owner and Manager connect or disconnect shops, map SKUs, import listings and push stock; other roles view /channels and run Sync orders. API: /channels (403 for other roles). | docs/specs/marketplace-sync.md | done |
| Clean production data setup | Seed without demo data (SEED_DEMO=false pnpm db:seed): only locations, organization, owner and a default warehouse; Simulate webhook hidden on live shops. | docs/specs/data-setup.md | done |
| Live TikTok Shop connection | Connect a real TikTok Shop by OAuth, pull orders, push stock, verify webhooks (API details unverified). Screen: /channels. | none | planned |
| Shopee push webhooks | Receive Shopee order push on a stable public URL as a fast path next to polling; replace the sandbox defaults for missing fields in normalizeWebhookPayload with the real push format. API: /webhooks/shopee. | none | planned |
| Live Lazada connection | Connect a real Lazada shop, orders and stock. Screen: /channels. | none | planned |
| Carrier webhook authentication | Carrier tracking webhooks POST /webhooks/ghn, /ghtk, /vtp accept only calls carrying the carrier connection's OMS-made secret (?token=); Owner and Manager make or replace each carrier's webhook URL on /fulfillment; carrier answers never carry tokens. API: /shipping/carriers/*, /webhooks/*. | docs/specs/carrier-webhooks.md | in progress |
| Automatic stock push | Push stock to every mapped marketplace listing when stock changes. | none | planned |
| Sign-in hardening | Rate limiting and lockout on sign-in against password guessing (gap found by the S-01 security review); JWT_SECRET: a minimum length when Shopee credentials are set, and the trimmed value checked against the deny-list. API: POST /auth/login. | docs/specs/sign-in.md | done |
| Dependency security upgrades | Upgrade the packages flagged by pnpm audit in S-01 (5 high: postcss via next, deepmerge-ts, zod, effect) and confirm typecheck and tests still pass. | none | done |
| Order stock concurrency | Serialize every order stock move: shipping.service.ts takes lockOrder and moveOrderStock; the New to Confirmed shortage check locks the stock level; lockOrder filters by organization; a clashing random orderCode is retried. | none | done |
| Channel sync operations | Sync logs per job type (GET /channels/logs keeps the latest 30 of each; /channels filters by type); scheduled order syncs spread over the first 5 minutes of the 10-minute tick; token refresh failures that are not Shopee answers (e.g. decrypt) show on the shop card. Screen: /channels. | docs/specs/marketplace-sync.md | done |
| Channel log and input hygiene | No line breaks from Shopee values in log lines; scheduler start-up logs name only the error; Shopee webhook fields coerced; import never refreshes a listing of another organization's variant; Import listings hidden on DISCONNECTED cards; seed prints no Prisma error text. | docs/specs/marketplace-sync.md | done |
| Database migrations | A baselined first Prisma migration from the current schema; production databases are created and changed by prisma migrate deploy instead of db push; existing databases are marked as already at the baseline. (packages/database/prisma/migrations) | docs/specs/data-setup.md | done |
| Channel data hygiene | GET /channels never shows another organization's product name via a stale cross-org listing (pre-S-01 T-013 data); Shopee poll status lookup reads own keys only; job error logs on one line; seed never prints err.message; webhooks with no id still deduplicated; waybill errors name the orderCode. | docs/specs/marketplace-sync.md | in progress |
| Sign-in hardening follow-ups | A Redis command timeout so a hanging Redis cannot hang sign-in; requests with no client IP (req.ip undefined) do not share one bucket; no timing difference between known and unknown emails; JWT_SECRET minimum length also when NODE_ENV=production, not only with Shopee keys. API: POST /auth/login. | docs/specs/sign-in.md | in progress |
