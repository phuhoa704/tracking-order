import { PrismaClient } from '@prisma/client';

// Read-only: lists rows that would block the unique keys on ChannelConnection (channel, shopId)
// and Order (organizationId, channel, externalOrderId). Exits 1 when any group exists.

interface ConnectionGroup {
  channel: string;
  shopId: string;
  count: bigint;
  ids: string[];
  organizationIds: string[];
  createdAts: Date[];
}

interface OrderGroup {
  organizationId: string;
  channel: string;
  externalOrderId: string;
  count: bigint;
  ids: string[];
  orderCodes: string[];
  createdAts: Date[];
}

const prisma = new PrismaClient();

function dates(values: Date[]): string {
  return values.map((value) => value.toISOString()).join(', ');
}

async function main(): Promise<number> {
  const connections = await prisma.$queryRaw<ConnectionGroup[]>`
    SELECT "channel"::text AS "channel", "shopId", count(*) AS "count",
      array_agg("id" ORDER BY "createdAt") AS "ids",
      array_agg("organizationId" ORDER BY "createdAt") AS "organizationIds",
      array_agg("createdAt" ORDER BY "createdAt") AS "createdAts"
    FROM "ChannelConnection"
    GROUP BY "channel", "shopId"
    HAVING count(*) > 1
    ORDER BY "channel", "shopId"`;

  const orders = await prisma.$queryRaw<OrderGroup[]>`
    SELECT "organizationId", "channel"::text AS "channel", "externalOrderId", count(*) AS "count",
      array_agg("id" ORDER BY "createdAt") AS "ids",
      array_agg("orderCode" ORDER BY "createdAt") AS "orderCodes",
      array_agg("createdAt" ORDER BY "createdAt") AS "createdAts"
    FROM "Order"
    WHERE "externalOrderId" IS NOT NULL
    GROUP BY "organizationId", "channel", "externalOrderId"
    HAVING count(*) > 1
    ORDER BY "organizationId", "channel", "externalOrderId"`;

  console.log(`ChannelConnection (channel, shopId): ${connections.length} conflict group(s)`);
  for (const group of connections) {
    console.log(`  ${group.channel} shop ${group.shopId}: ${group.count} rows`);
    console.log(`    ids: ${group.ids.join(', ')}`);
    console.log(`    organizationIds: ${group.organizationIds.join(', ')}`);
    console.log(`    createdAt: ${dates(group.createdAts)}`);
  }

  console.log(`Order (organizationId, channel, externalOrderId): ${orders.length} conflict group(s)`);
  for (const group of orders) {
    console.log(`  ${group.organizationId} ${group.channel} ${group.externalOrderId}: ${group.count} rows`);
    console.log(`    ids: ${group.ids.join(', ')}`);
    console.log(`    orderCodes: ${group.orderCodes.join(', ')}`);
    console.log(`    createdAt: ${dates(group.createdAts)}`);
  }

  return connections.length + orders.length > 0 ? 1 : 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    const code = (err as { errorCode?: unknown; code?: unknown } | null)?.errorCode ?? (err as { code?: unknown } | null)?.code;
    const name = err instanceof Error ? err.name : 'Unknown error';
    console.error(`Check failed: ${name}${typeof code === 'string' ? ` ${code}` : ''}`);
    process.exitCode = 2;
  })
  .finally(() => prisma.$disconnect());
