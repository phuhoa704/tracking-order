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

3. **Generate Prisma client, push schema, and seed Vietnam locations + demo data**
   ```bash
   pnpm db:generate
   pnpm db:push
   pnpm db:seed
   ```
   `.env` must set `JWT_SECRET` (the API does not start without it, nor, once Shopee credentials are set, with the `.env.example` value or a secret shorter than 32 characters). On an existing database, run `pnpm --filter @oms/database exec tsx prisma/check-unique-conflicts.ts` before `pnpm db:push` when the schema adds a unique key: it lists rows that would block it and changes nothing.
   For a real organization without demo data, seed an empty database with `SEED_DEMO=false SEED_OWNER_EMAIL=you@example.com SEED_OWNER_PASSWORD='<at least 12 characters>' pnpm db:seed` (PowerShell: `$env:SEED_DEMO='false'; $env:SEED_OWNER_EMAIL='you@example.com'; $env:SEED_OWNER_PASSWORD='<at least 12 characters>'; pnpm db:seed`): only locations, the organization, your owner account and a default warehouse.

4. **Run Frontend & Backend in dev mode**
   ```bash
   pnpm dev
   ```
   - **Web Dashboard:** http://localhost:3000 (Demo login: `admin@oms.vn` / `Admin123!`)
   - **NestJS API:** http://localhost:4000/api
   - **Swagger Docs:** http://localhost:4000/api/docs
