# Data setup

Agreed business behavior of the feature. Overwrite on change. No tasks, no history.

## Goal
Start a real organization from a seed without demo data, while development keeps the demo seed.

## Rules and decisions
- `pnpm db:seed` seeds demo data by default; `SEED_DEMO=false` seeds a clean setup with only the VN locations, the organization, the owner with an OWNER membership and the default warehouse WH-HCM-01 (resolved S-01 Q9).
- SEED_DEMO is read trimmed and case-insensitive: unset, empty or `true` means demo data, `false` means clean; any other value stops the seed with exit code 1 and "SEED_DEMO must be true or false" before any database write, so a typo never seeds demo data into a real database.
- SEED_DEMO is set on the seed's command line (bash `SEED_DEMO=false pnpm db:seed`, PowerShell `$env:SEED_DEMO='false'; pnpm db:seed`), not in the app's .env.
- Demo data: the second warehouse WH-HN-01, products and variants with stock, customers, sample orders, sandbox Shopee, TikTok Shop and Lazada connections with listings, and sandbox GHN, GHTK and VTP carrier connections. Clean mode writes none of them.
- The seed only upserts and never deletes: rerunning it creates no duplicates, and clean mode on a database that already holds demo data leaves that data. A clean start needs an empty database.
- Clean mode creates the same organization and owner records as the demo seed (sign-in admin@oms.vn); the owner renames the organization and changes the password in /profile, and the clean run prints that reminder.
- Clean mode creates no carrier connection: fulfillment treats a missing carrier connection as sandbox, and the owner connects carriers from /fulfillment.

## Acceptance criteria
| ID | Criterion | Task |
|---|---|---|
| AC-61 | When the seed runs with SEED_DEMO=false then it upserts every VN location, the organization (slug saigon-commerce), the user admin@oms.vn with an OWNER membership and exactly one warehouse (code WH-HCM-01, isDefault true), writes nothing to products, variants, inventory levels, stock movements, customers, orders, channel connections, channel listings or carrier connections, creates no warehouse WH-HN-01, and its last console line names the sign-in and asks to change the password in Profile | T-010 |
| AC-62 | When SEED_DEMO is unset, empty or `true` (any case, surrounding spaces ignored) then the seed writes the same demo data as before: both warehouses, the demo products with stock, customers, the two sample orders, the sandbox Shopee, TikTok Shop and Lazada connections with their listings, and the sandbox GHN, GHTK and VTP carrier connections | T-010 |
| AC-63 | When SEED_DEMO is any other value (for example `0`, `no`, `flase`) then the seed prints "SEED_DEMO must be true or false", exits with code 1 and has made no database write | T-010 |
| AC-64 | When the clean seed runs on a database that already holds its records or the demo data then every write is an upsert on the existing unique keys, so no duplicate is created, and nothing is deleted in either mode | T-010 |
| AC-67 | When reading .env.example then a commented SEED_DEMO entry says `true` (default) seeds demo data and `false` seeds only locations, organization, owner and default warehouse, gives the bash and PowerShell commands, and says the seed never deletes data, so a clean start needs an empty database | T-010 |

## API and data
- No API or schema change. Seed: `packages/database/prisma/seed.ts`, run by `pnpm db:seed`; env SEED_DEMO (true | false, default true), read only by the seed.
