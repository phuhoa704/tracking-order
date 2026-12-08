# Project gotchas

Written only by the orchestrator, in the learning step when a task closes. Second hit → promote to `.claude/rules/<area>.md` and delete the row. Not hit for 10 tasks → delete. Cap: 40 rows.

| Topic | Keywords | Paths | Trap and fix | Hits | Last seen |
|---|---|---|---|---|---|
| Prisma CLI behaviour | db push, migrate status, data loss | packages/database/**, README.md | Prisma 6.19.3 `db push` in a terminal asks "Do you want to ignore the warning(s)?" and pushes with data loss on yes; `migrate status` on a db-push database with a local 0_init prints "Following migration have not yet been applied" (not "not managed"). Check CLI wording in node_modules/prisma/build/index.js before quoting it in docs or tests. | 1 | T-024 |
