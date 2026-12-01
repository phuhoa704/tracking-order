import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  CarrierCode,
  OrderStatus,
  ShipmentStatus,
  StockMovementType,
} from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { CryptoService } from '../channels/crypto.service';
import { ICarrierAdapter, NormalizedTrackingEvent } from './adapters/carrier-adapter.interface';
import { GhnAdapter } from './adapters/ghn.adapter';
import { GhtkAdapter } from './adapters/ghtk.adapter';
import { ViettelPostAdapter } from './adapters/vtp.adapter';

@Injectable()
export class ShippingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly ghnAdapter: GhnAdapter,
    private readonly ghtkAdapter: GhtkAdapter,
    private readonly vtpAdapter: ViettelPostAdapter,
  ) {}

  getAdapter(carrier: CarrierCode): ICarrierAdapter {
    if (carrier === CarrierCode.GHN) return this.ghnAdapter;
    if (carrier === CarrierCode.GHTK) return this.ghtkAdapter;
    if (carrier === CarrierCode.VTP) return this.vtpAdapter;
    throw new BadRequestException(`Unsupported carrier adapter: ${carrier}`);
  }

  async estimateFees(organizationId: string, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, organizationId },
      include: {
        warehouse: true,
        items: { include: { variant: true } },
      },
    });
    if (!order) throw new NotFoundException('Order not found');

    const totalWeight = order.items.reduce(
      (sum, it) => sum + (it.variant?.weightGrams ?? 250) * it.quantity,
      0,
    );

    const district = order.districtCode
      ? await this.prisma.vnLocation.findUnique({ where: { code: order.districtCode } })
      : null;

    const input = {
      fromProvinceCode: order.warehouse?.provinceCode,
      toProvinceCode: order.provinceCode,
      toDistrictGhnId: district?.ghnId,
      toProvinceName: order.provinceName,
      weightGrams: Math.max(200, totalWeight),
      codAmount: order.codAmount,
    };

    const [ghn, ghtk, vtp] = await Promise.all([
      this.ghnAdapter.estimateFee(input),
      this.ghtkAdapter.estimateFee(input),
      this.vtpAdapter.estimateFee(input),
    ]);

    return {
      orderId: order.id,
      orderCode: order.orderCode,
      weightGrams: input.weightGrams,
      quotes: [ghn, ghtk, vtp],
    };
  }

  async createBulkWaybills(
    organizationId: string,
    userEmail: string,
    carrier: CarrierCode,
    orderIds: string[],
  ) {
    if (!orderIds?.length) throw new BadRequestException('Select at least one order');

    const conn = await this.prisma.carrierConnection.findUnique({
      where: { organizationId_carrier: { organizationId, carrier } },
    });

    const adapter = this.getAdapter(carrier);
    const apiToken = conn?.apiTokenEnc ? this.crypto.decrypt(conn.apiTokenEnc) : undefined;
    const isSandbox = conn?.isSandbox ?? true;

    const results: { orderId: string; orderCode: string; trackingNumber?: string; error?: string }[] = [];

    for (const orderId of orderIds) {
      try {
        const order = await this.prisma.order.findFirst({
          where: { id: orderId, organizationId },
          include: { items: { include: { variant: true } } },
        });
        if (!order) {
          results.push({ orderId, orderCode: 'N/A', error: 'Order not found' });
          continue;
        }
        if (order.trackingNumber) {
          results.push({
            orderId: order.id,
            orderCode: order.orderCode,
            trackingNumber: order.trackingNumber,
            error: 'Already has tracking number',
          });
          continue;
        }

        const weightGrams = Math.max(
          200,
          order.items.reduce((s, it) => s + (it.variant?.weightGrams ?? 250) * it.quantity, 0),
        );

        const district = order.districtCode
          ? await this.prisma.vnLocation.findUnique({ where: { code: order.districtCode } })
          : null;

        const waybill = await adapter.createWaybill(
          {
            orderCode: order.orderCode,
            recipientName: order.recipientName,
            recipientPhone: order.recipientPhone,
            shippingAddress: order.shippingAddress,
            provinceName: order.provinceName,
            districtName: order.districtName,
            wardName: order.wardName,
            toDistrictGhnId: district?.ghnId,
            weightGrams,
            codAmount: order.codAmount,
            note: order.customerNote,
            items: order.items.map((it) => ({
              name: `${it.productName} (${it.variantName})`,
              quantity: it.quantity,
              price: it.unitPrice,
            })),
          },
          apiToken,
          conn?.shopId,
          isSandbox,
        );

        await this.prisma.$transaction(async (tx) => {
          // If order is still NEW, reserve stock before moving to READY_TO_SHIP
          if (order.status === OrderStatus.NEW) {
            for (const item of order.items) {
              const level = await tx.inventoryLevel.findUnique({
                where: { warehouseId_variantId: { warehouseId: order.warehouseId, variantId: item.variantId } },
              });
              const available = (level?.onHand ?? 0) - (level?.reserved ?? 0);
              if (available < item.quantity) {
                throw new BadRequestException(`Insufficient stock for SKU ${item.sku}`);
              }
              await tx.inventoryLevel.update({
                where: { warehouseId_variantId: { warehouseId: order.warehouseId, variantId: item.variantId } },
                data: { reserved: { increment: item.quantity } },
              });
              await tx.stockMovement.create({
                data: {
                  warehouseId: order.warehouseId,
                  variantId: item.variantId,
                  type: StockMovementType.RESERVE,
                  quantity: item.quantity,
                  referenceId: order.id,
                  note: `Reserved on waybill creation (${waybill.trackingNumber})`,
                },
              });
            }
          }

          await tx.shipment.create({
            data: {
              organizationId,
              orderId: order.id,
              carrier,
              trackingNumber: waybill.trackingNumber,
              status: ShipmentStatus.CREATED,
              shippingFee: waybill.shippingFee,
              codAmount: order.codAmount,
              weightGrams,
              serviceName: waybill.serviceName,
              rawResponse: waybill.rawResponse,
              events: {
                create: [
                  {
                    status: ShipmentStatus.CREATED,
                    description: `Tạo vận đơn ${carrier} (${waybill.trackingNumber})`,
                    location: 'Kho gửi hàng',
                  },
                ],
              },
            },
          });

          await tx.order.update({
            where: { id: order.id },
            data: {
              status: OrderStatus.READY_TO_SHIP,
              carrierCode: carrier,
              trackingNumber: waybill.trackingNumber,
              shippingFee: waybill.shippingFee,
              statusHistory: {
                create: {
                  fromState: order.status,
                  toState: OrderStatus.READY_TO_SHIP,
                  note: `Created ${carrier} waybill ${waybill.trackingNumber}`,
                  changedBy: userEmail,
                },
              },
            },
          });
        });

        results.push({
          orderId: order.id,
          orderCode: order.orderCode,
          trackingNumber: waybill.trackingNumber,
        });
      } catch (err: any) {
        results.push({ orderId, orderCode: orderId, error: err.message || 'Failed to create waybill' });
      }
    }

    return { carrier, count: results.filter((r) => !r.error).length, results };
  }

  async getPickingList(organizationId: string) {
    const orders = await this.prisma.order.findMany({
      where: {
        organizationId,
        status: { in: [OrderStatus.CONFIRMED, OrderStatus.PACKING, OrderStatus.READY_TO_SHIP] },
      },
      include: { items: true },
      orderBy: { createdAt: 'asc' },
    });

    const skuMap = new Map<
      string,
      { sku: string; productName: string; variantName: string; totalQuantity: number; orderCodes: string[] }
    >();

    for (const o of orders) {
      for (const it of o.items) {
        const existing = skuMap.get(it.sku);
        if (existing) {
          existing.totalQuantity += it.quantity;
          if (!existing.orderCodes.includes(o.orderCode)) existing.orderCodes.push(o.orderCode);
        } else {
          skuMap.set(it.sku, {
            sku: it.sku,
            productName: it.productName,
            variantName: it.variantName,
            totalQuantity: it.quantity,
            orderCodes: [o.orderCode],
          });
        }
      }
    }

    return {
      orderCount: orders.length,
      items: Array.from(skuMap.values()).sort((a, b) => b.totalQuantity - a.totalQuantity),
    };
  }

  async applyTrackingEvent(event: NormalizedTrackingEvent) {
    const shipment = await this.prisma.shipment.findUnique({
      where: {
        carrier_trackingNumber: {
          carrier: event.carrier,
          trackingNumber: event.trackingNumber,
        },
      },
      include: { order: { include: { items: true } } },
    });

    if (!shipment) {
      throw new NotFoundException(`Shipment ${event.carrier}/${event.trackingNumber} not found`);
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.shipment.update({
        where: { id: shipment.id },
        data: {
          status: event.status,
          events: {
            create: {
              status: event.status,
              description: event.description,
              location: event.location,
              occurredAt: event.occurredAt,
            },
          },
        },
      });

      const order = shipment.order;
      let targetOrderStatus: OrderStatus | null = null;

      if (
        (event.status === ShipmentStatus.PICKED || event.status === ShipmentStatus.IN_TRANSIT || event.status === ShipmentStatus.DELIVERING) &&
        order.status === OrderStatus.READY_TO_SHIP
      ) {
        targetOrderStatus = OrderStatus.SHIPPING;
        for (const item of order.items) {
          await tx.inventoryLevel.update({
            where: { warehouseId_variantId: { warehouseId: order.warehouseId, variantId: item.variantId } },
            data: { onHand: { decrement: item.quantity }, reserved: { decrement: item.quantity } },
          });
          await tx.stockMovement.create({
            data: {
              warehouseId: order.warehouseId,
              variantId: item.variantId,
              type: StockMovementType.DEDUCT,
              quantity: -item.quantity,
              referenceId: order.id,
              note: `Picked up by ${event.carrier} (${event.trackingNumber})`,
            },
          });
        }
      } else if (event.status === ShipmentStatus.DELIVERED && order.status !== OrderStatus.DELIVERED) {
        targetOrderStatus = OrderStatus.DELIVERED;
      } else if (event.status === ShipmentStatus.DELIVERY_FAILED) {
        targetOrderStatus = OrderStatus.DELIVERY_FAILED;
      } else if (event.status === ShipmentStatus.RETURNING) {
        targetOrderStatus = OrderStatus.RETURNING;
      } else if (event.status === ShipmentStatus.RETURNED && order.status !== OrderStatus.RETURNED) {
        targetOrderStatus = OrderStatus.RETURNED;
        for (const item of order.items) {
          await tx.inventoryLevel.update({
            where: { warehouseId_variantId: { warehouseId: order.warehouseId, variantId: item.variantId } },
            data: { onHand: { increment: item.quantity } },
          });
          await tx.stockMovement.create({
            data: {
              warehouseId: order.warehouseId,
              variantId: item.variantId,
              type: StockMovementType.RESTOCK,
              quantity: item.quantity,
              referenceId: order.id,
              note: `Restocked from ${event.carrier} return (${event.trackingNumber})`,
            },
          });
        }
        if (order.customerId) {
          const cust = await tx.customer.update({
            where: { id: order.customerId },
            data: { returnedOrders: { increment: 1 } },
          });
          if (cust.returnedOrders >= 2 && !cust.riskFlag) {
            await tx.customer.update({ where: { id: order.customerId }, data: { riskFlag: true } });
          }
        }
      }

      if (targetOrderStatus && targetOrderStatus !== order.status) {
        await tx.order.update({
          where: { id: order.id },
          data: {
            status: targetOrderStatus,
            statusHistory: {
              create: {
                fromState: order.status,
                toState: targetOrderStatus,
                note: `${event.carrier}: ${event.description}`,
                changedBy: `${event.carrier}_WEBHOOK`,
              },
            },
          },
        });
      }

      return tx.shipment.findUnique({
        where: { id: shipment.id },
        include: { events: { orderBy: { occurredAt: 'desc' } }, order: true },
      });
    });
  }
}
