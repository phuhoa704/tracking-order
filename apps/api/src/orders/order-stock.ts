import { BadRequestException } from '@nestjs/common';
import { OrderStatus, Prisma, StockMovementType } from '@oms/database';

export type OrderStockPhase = 'NONE' | 'RESERVED' | 'DEDUCTED' | 'RESTOCKED' | 'UNTRACKED';

export type OrderStockStep = 'RESERVE' | 'DEDUCT_RESERVED' | 'DEDUCT_ON_HAND' | 'RELEASE' | 'RESTOCK';

export interface StockOrder {
  id: string;
  orderCode: string;
  warehouseId: string;
  items: { variantId: string; sku: string; quantity: number }[];
}

export const UNTRACKED_STOCK_NOTE = "Stock not moved: imported by the shop's first sync";

const HELD_STATUSES = new Set<OrderStatus>([OrderStatus.CONFIRMED, OrderStatus.PACKING, OrderStatus.READY_TO_SHIP]);

const OUT_STATUSES = new Set<OrderStatus>([
  OrderStatus.SHIPPING,
  OrderStatus.DELIVERED,
  OrderStatus.DELIVERY_FAILED,
  OrderStatus.RETURNING,
]);

export async function lockOrder(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`;
}

export function orderStockPhase(movements: { type: StockMovementType; quantity: number }[]): OrderStockPhase {
  if (movements.some((m) => m.type === StockMovementType.ADJUSTMENT)) return 'UNTRACKED';
  if (movements.some((m) => m.type === StockMovementType.RESTOCK)) return 'RESTOCKED';
  if (movements.some((m) => m.type === StockMovementType.DEDUCT)) return 'DEDUCTED';
  const sum = (type: StockMovementType) =>
    movements.filter((m) => m.type === type).reduce((s, m) => s + m.quantity, 0);
  return sum(StockMovementType.RESERVE) > sum(StockMovementType.RELEASE) ? 'RESERVED' : 'NONE';
}

export function plannedStockMoves(phase: OrderStockPhase, toStatus: OrderStatus): OrderStockStep[] {
  if (phase === 'NONE') {
    if (HELD_STATUSES.has(toStatus)) return ['RESERVE'];
    if (OUT_STATUSES.has(toStatus)) return ['DEDUCT_ON_HAND'];
    return [];
  }
  if (phase === 'RESERVED') {
    if (OUT_STATUSES.has(toStatus)) return ['DEDUCT_RESERVED'];
    if (toStatus === OrderStatus.CANCELLED) return ['RELEASE'];
    if (toStatus === OrderStatus.RETURNED) return ['DEDUCT_RESERVED', 'RESTOCK'];
    return [];
  }
  if (phase === 'DEDUCTED' && toStatus === OrderStatus.RETURNED) return ['RESTOCK'];
  return [];
}

interface StepEffect {
  type: StockMovementType;
  onHand: number;
  reserved: number;
  movement: number;
  note: string;
}

function stepEffect(step: OrderStockStep, quantity: number, orderCode: string): StepEffect {
  switch (step) {
    case 'RESERVE':
      return { type: StockMovementType.RESERVE, onHand: 0, reserved: quantity, movement: quantity, note: `Reserved for ${orderCode}` };
    case 'DEDUCT_RESERVED':
      return { type: StockMovementType.DEDUCT, onHand: -quantity, reserved: -quantity, movement: -quantity, note: `Shipped ${orderCode}` };
    case 'DEDUCT_ON_HAND':
      return { type: StockMovementType.DEDUCT, onHand: -quantity, reserved: 0, movement: -quantity, note: `Shipped ${orderCode}` };
    case 'RELEASE':
      return {
        type: StockMovementType.RELEASE,
        onHand: 0,
        reserved: -quantity,
        movement: quantity,
        note: `Released on cancel ${orderCode}`,
      };
    case 'RESTOCK':
      return {
        type: StockMovementType.RESTOCK,
        onHand: quantity,
        reserved: 0,
        movement: quantity,
        note: `Restocked returned order ${orderCode}`,
      };
  }
}

export async function moveOrderStock(
  tx: Prisma.TransactionClient,
  order: StockOrder,
  toStatus: OrderStatus,
  options: { refuseShortage: boolean },
): Promise<OrderStockStep[]> {
  const movements = await tx.stockMovement.findMany({
    where: { referenceId: order.id },
    select: { type: true, quantity: true },
  });
  const steps = plannedStockMoves(orderStockPhase(movements), toStatus);
  if (steps.length === 0) return steps;

  for (const item of order.items) {
    const key = { warehouseId_variantId: { warehouseId: order.warehouseId, variantId: item.variantId } };
    if (options.refuseShortage && steps.includes('RESERVE')) {
      const level = await tx.inventoryLevel.findUnique({ where: key });
      const available = (level?.onHand ?? 0) - (level?.reserved ?? 0);
      if (available < item.quantity) {
        throw new BadRequestException(
          `Insufficient available stock for SKU ${item.sku} (available: ${available}, requested: ${item.quantity})`,
        );
      }
    }

    for (const step of steps) {
      const effect = stepEffect(step, item.quantity, order.orderCode);
      // A marketplace order may sell a variant this warehouse has never stocked: start its level at 0.
      await tx.inventoryLevel.upsert({
        where: key,
        create: { warehouseId: order.warehouseId, variantId: item.variantId, onHand: effect.onHand, reserved: effect.reserved },
        update: {
          ...(effect.onHand !== 0 ? { onHand: { increment: effect.onHand } } : {}),
          ...(effect.reserved !== 0 ? { reserved: { increment: effect.reserved } } : {}),
        },
      });
      await tx.stockMovement.create({
        data: {
          warehouseId: order.warehouseId,
          variantId: item.variantId,
          type: effect.type,
          quantity: effect.movement,
          referenceId: order.id,
          note: effect.note,
        },
      });
    }
  }
  return steps;
}

export async function markStockUntracked(tx: Prisma.TransactionClient, order: StockOrder): Promise<void> {
  for (const item of order.items) {
    await tx.stockMovement.create({
      data: {
        warehouseId: order.warehouseId,
        variantId: item.variantId,
        type: StockMovementType.ADJUSTMENT,
        quantity: 0,
        referenceId: order.id,
        note: UNTRACKED_STOCK_NOTE,
      },
    });
  }
}
