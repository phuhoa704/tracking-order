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

4. **Run Frontend & Backend in dev mode**
   ```bash
   pnpm dev
   ```
   - **Web Dashboard:** http://localhost:3000 (Demo login: `admin@oms.vn` / `Admin123!`)
   - **NestJS API:** http://localhost:4000/api
   - **Swagger Docs:** http://localhost:4000/api/docs
