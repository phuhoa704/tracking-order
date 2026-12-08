import { ConflictException } from '@nestjs/common';
import { Prisma } from '@oms/database';

export const ORDER_CODE_ATTEMPTS = 5;
export const ORDER_CODE_CLASH_MESSAGE = 'Could not assign a unique order code. Try again.';

export function newOrderCode(now: Date = new Date()): string {
  const datePart = now.toISOString().slice(0, 10).replace(/-/g, '');
  return `OMS-${datePart}-${Math.floor(1000 + Math.random() * 9000)}`;
}

// PostgreSQL reports the unique fields as an array; a constraint name (Order_organizationId_orderCode_key) may come as a string.
export function isOrderCodeClash(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') return false;
  const target = err.meta?.target;
  if (Array.isArray(target)) return target.includes('orderCode');
  return typeof target === 'string' && target.includes('orderCode');
}

// Each attempt must be a whole new transaction: PostgreSQL aborts a transaction after a unique violation.
export async function createWithOrderCode<T>(create: (orderCode: string) => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= ORDER_CODE_ATTEMPTS; attempt++) {
    try {
      return await create(newOrderCode());
    } catch (err) {
      if (!isOrderCodeClash(err)) throw err;
    }
  }
  throw new ConflictException(ORDER_CODE_CLASH_MESSAGE);
}
