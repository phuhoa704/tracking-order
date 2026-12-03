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
| web proxy | `apps/web/src/app/api/[...path]/route.ts` | Proxies browser `/api/*` to the NestJS API (`API_INTERNAL_URL`) |
| database | `packages/database` | Prisma schema and seed |
| shared | `packages/shared` | Types shared by api and web |
| framework | none | Frameworks are installed dependencies; nothing is vendored |

## Extension points
- New API area: a Nest module under `apps/api/src/<area>` registered in `app.module.ts`; several modules keep controller, service and DTOs in one `*.module.ts`.
- New marketplace or carrier: implement `channel-adapter.interface.ts` or `carrier-adapter.interface.ts` in `adapters/`.
- Background work: BullMQ queue + `@Processor` (see `channel-sync.processor.ts`).
- New screen: `app/(oms)/<route>/page.tsx` + view in `views/`, nav entry in `OmsShell.tsx` `NAV_ITEMS`, strings in `messages/en.json` and `vi.json`.
- Schema changes: `packages/database/prisma/schema.prisma`.

## Framework patches
None.

| File | Change | Why |
|---|---|---|

## Main data flow
Browser -> Next.js `/api/*` proxy -> NestJS (`/api`, JWT) -> Prisma -> Postgres. Marketplace and carrier webhooks (`/webhooks/*`) and sync jobs update orders, stock and shipments; sync work runs through BullMQ. Without marketplace credentials the adapters run in sandbox/mock mode (`.env.example`).

## Conventions
- API: REST under `/api`, one controller per resource; webhooks under `/webhooks/<provider>`.
- Errors:
- Authentication and authorization: JWT bearer; roles Owner, Manager, Order staff, Warehouse staff, Accountant (`apps/api/src/auth/auth.decorators.ts`); tenancy by Organization and Membership.
