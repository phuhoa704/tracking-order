# Project gotchas

Written only by the orchestrator, in the learning step when a task closes. Second hit → promote to `.claude/rules/<area>.md` and delete the row. Not hit for 10 tasks → delete. Cap: 40 rows.

| Topic | Keywords | Paths | Trap and fix | Hits | Last seen |
|---|---|---|---|---|---|
| Prisma CLI behaviour | db push, migrate status, data loss | packages/database/**, README.md | Prisma 6.19.3 `db push` in a terminal asks "Do you want to ignore the warning(s)?" and pushes with data loss on yes; `migrate status` on a db-push database with a local 0_init prints "Following migration have not yet been applied" (not "not managed"). Check CLI wording in node_modules/prisma/build/index.js before quoting it in docs or tests. | 1 | T-024 |
| API build root | nest start, dist/main, MODULE_NOT_FOUND, spec import outside src | apps/api/src/**/*.spec.ts, apps/api/tsconfig*.json | A spec under apps/api/src importing a file outside src (packages/database/prisma/seed) moved tsc's common root to the repo root when Nest built with tsconfig.json, so main.js landed in dist/apps/api/src and `nest start` failed. Nest builds must use tsconfig.build.json excluding `**/*spec.ts` with rootDir ./src (Nest scaffold; @nestjs/cli get-default-tsconfig-path.js). | 1 | T-033 |
