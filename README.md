# VietOMS — Vietnam Omnichannel Order Management System

Monorepo built with **Next.js 15** (App Router), **NestJS 11**, **Prisma + PostgreSQL**, and **Redis** for managing Vietnam omnichannel orders (Shopee, TikTok Shop, Facebook, Zalo, Manual/POS), inventory reservation, and 3PL shipping (GHN, GHTK, Viettel Post).

## Quick Start

1. **Start PostgreSQL & Redis**
   ```bash
   docker compose up -d
   ```

2. **Install dependencies**
   ```bash
   pnpm install
   ```

3. **Generate Prisma client, apply migrations, and seed Vietnam locations + demo data**
   ```bash
   pnpm db:generate
   pnpm db:deploy
   pnpm db:seed
   ```
   `.env` must set `JWT_SECRET` (the API does not start without it, nor, with `NODE_ENV=production` or once Shopee or TikTok Shop credentials are set, with the `.env.example` value or a secret shorter than 32 characters).

   **TikTok Shop.** Set `TIKTOK_APP_KEY` and `TIKTOK_APP_SECRET` together (the API does not start with only one of them) and `TIKTOK_SERVICE_ID` (the app's Service ID, not the app key), all from the app's page in Partner Center (App & Service). Set the app's redirect URL in Partner Center to `<web URL>/channels/callback/tiktok`; it is not an `.env` value. With the app key and secret set, `ENCRYPTION_KEY` must be your own secret (not the `.env.example` value), or the API does not start. Without the app key and secret, every TikTok shop stays in sandbox mode. Register `<web origin>/api/webhooks/tiktok` as the webhook URL in Partner Center (App & Service > your app > Basic Information > Developing; https, a domain name, no port; https://partner.tiktokshop.com/docv2/page/650512b42f024f02be19755f). TikTok signs each webhook with the app key and secret; without them TikTok webhooks are accepted only while `NODE_ENV` is not `production`, and refused with 401 in production.

   **Shopee host override.** With `SHOPEE_API_HOST` set to a host other than `partner.shopeemobile.com` or `partner.test-stable.shopeemobile.com`, Connect Shopee shop and Reconnect refuse to open Shopee's authorization link and show a message.

   **Existing database.** A database created earlier with `pnpm db:push` has no migration history. Mark it as being at the first migration once:
   ```bash
   pnpm db:diff       # continue only when it prints "No difference detected."
   pnpm db:baseline   # once
   pnpm db:status     # prints "Database schema is up to date!"
   ```
   The baseline only records `0_init` as applied in the `_prisma_migrations` table; it changes no table and no data. Read the text `pnpm db:diff` prints, not its exit code. When `pnpm db:diff` lists differences, first bring the database to the schema with `pnpm --filter @oms/database exec prisma db push`, run `pnpm db:diff` again, and baseline only once it prints "No difference detected.". If `prisma db push` warns "There might be data loss when applying the changes" and asks "Do you want to ignore the warning(s)?", answer no (it prints "Push cancelled." and changes nothing): resolve the differences it lists first, then run `pnpm db:diff` again. Never answer yes to that question on a database with data: the push then runs and the data is lost. Never use `--force-reset`, `--accept-data-loss` or `prisma migrate reset` on a database with data.

   **Schema changes.** When a change adds a unique key, first run the unique-key check `pnpm --filter @oms/database exec tsx prisma/check-unique-conflicts.ts`: it lists rows that would block it and changes nothing. Then create the migration on the dev database with `pnpm --filter @oms/database exec prisma migrate dev --name <change>` (answer no if it offers to reset the database), commit `packages/database/prisma/migrations`, and update every other database with `pnpm db:deploy`.
   **Pulling a schema change.** When an update adds a folder under `packages/database/prisma/migrations` (for example `20261210090000_channel_auto_push_stock`, the Auto push stock switch), stop `pnpm dev`, run `pnpm db:generate` and `pnpm db:deploy`, check that `pnpm db:status` prints "Database schema is up to date!", then start `pnpm dev` again. `pnpm db:deploy` applies only the migrations the database does not have yet, in order; this one adds a column that is off for every shop and changes no existing row. A database made with the former `pnpm db:push` is baselined first (Existing database, above).
   For a real organization without demo data, seed an empty database with `SEED_DEMO=false SEED_OWNER_EMAIL=you@example.com SEED_OWNER_PASSWORD='<at least 12 characters>' pnpm db:seed` (PowerShell: `$env:SEED_DEMO='false'; $env:SEED_OWNER_EMAIL='you@example.com'; $env:SEED_OWNER_PASSWORD='<at least 12 characters>'; pnpm db:seed`): only locations, the organization, your owner account and a default warehouse.

4. **Run Frontend & Backend in dev mode**
   ```bash
   pnpm dev
   ```
   - **Web Dashboard:** http://localhost:3000 (Demo login: `admin@oms.vn` / `Admin123!`)
   - **NestJS API:** http://localhost:4000/api
   - **Swagger Docs:** http://localhost:4000/api/docs

## Production deploy

Production deploys must set `NODE_ENV=production` for the API. The API refuses a `JWT_SECRET` shorter than 32 characters, or the `.env.example` value, only when `NODE_ENV` is `production` or Shopee or TikTok Shop credentials are set; without `NODE_ENV=production` a short secret is accepted.

With `NODE_ENV=production`, Shopee, TikTok Shop and Lazada webhooks are refused (401) while that marketplace's secret is unset (`SHOPEE_PARTNER_KEY`; `TIKTOK_APP_KEY` and `TIKTOK_APP_SECRET`; `LAZADA_APP_SECRET`), and a verified webhook of a live Shopee shop only queues that shop's order sync.

## Carrier webhooks

GHN, GHTK and Viettel Post report tracking events to `POST /api/webhooks/ghn`, `/api/webhooks/ghtk` and `/api/webhooks/vtp`. Every call must carry the secret webhook token of a connection of that same carrier; a call without a valid token answers 401 `Invalid webhook token` and changes nothing. A connection without a webhook URL accepts no call (use Simulate tracking on /fulfillment for demos).

1. An Owner or Manager opens /fulfillment and, on the carrier's card, clicks **Make webhook URL** (**Replace webhook URL** once one exists) and confirms. The card shows the full URL once, with **Copy**. Without the web, `POST /api/shipping/carriers/:id/webhook-secret` answers `webhookPath`, e.g. `/webhooks/ghn?token=<43 characters>`.
2. The URL to register is the web's public origin + `/api` + `webhookPath`: `<web origin>/api/webhooks/<ghn|ghtk|vtp>?token=…`. The card on /fulfillment shows it already put together.
3. Register that URL in the carrier's portal. The URL is shown once: OMS stores only a hash of the token and cannot show it again.

Making the URL again replaces the token: the old URL stops working at once, and the new URL must be registered again in that carrier's portal. The token travels in the URL, so it can land in the access logs of proxies in front of OMS; if the URL leaked, make it again and register the new one. How each carrier portal registers a webhook URL is unverified and not described here.
