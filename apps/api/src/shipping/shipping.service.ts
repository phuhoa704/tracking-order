import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { CarrierCode, OrderStatus, ShipmentStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { ChannelSyncService } from '../channels/channel-sync.service';
import { CryptoService } from '../channels/crypto.service';
import { lockOrder, moveOrderStock, OrderStockStep } from '../orders/order-stock';
import { ICarrierAdapter, NormalizedTrackingEvent } from './adapters/carrier-adapter.interface';
import { GhnAdapter } from './adapters/ghn.adapter';
import { GhtkAdapter } from './adapters/ghtk.adapter';
import { ViettelPostAdapter } from './adapters/vtp.adapter';
import { hashWebhookSecret, isWebhookSecret } from './carrier-webhook-secret';

const WAYBILL_STATUSES = new Set<OrderStatus>([OrderStatus.NEW, OrderStatus.CONFIRMED, OrderStatus.PACKING]);

// Prisma messages quote query arguments such as the recipient phone and address, and a carrier error may quote
// a token or the carrier's answer, so only OMS's own refusals reach the waybill result.
export function waybillErrorText(err: unknown): string {
  return err instanceof HttpException ? err.message : 'Failed to create waybill';
}

export function waybillFailureName(err: unknown): string {
  if (!(err instanceof Error)) return 'UnknownError';
  const name = err.name || 'Error';
  if (name.startsWith('PrismaClient')) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && code !== '') return `${name} ${code}`;
  }
  return name;
}

@Injectable()
export class ShippingService {
  private readonly logger = new Logger(ShippingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly ghnAdapter: GhnAdapter,
    private readonly ghtkAdapter: GhtkAdapter,
    private readonly vtpAdapter: ViettelPostAdapter,
    private readonly channelSync: ChannelSyncService,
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
    const movedVariantIds: string[] = [];

    for (const orderId of orderIds) {
      let orderCode = 'N/A';
      try {
        const order = await this.prisma.order.findFirst({
          where: { id: orderId, organizationId },
          include: { items: { include: { variant: true } } },
        });
        if (!order) {
          results.push({ orderId, orderCode: 'N/A', error: 'Order not found' });
          continue;
        }
        orderCode = order.orderCode;
        if (order.trackingNumber) {
          results.push({
            orderId: order.id,
            orderCode: order.orderCode,
            trackingNumber: order.trackingNumber,
            error: 'Already has tracking number',
          });
          continue;
        }
        if (!WAYBILL_STATUSES.has(order.status)) {
          results.push({
            orderId: order.id,
            orderCode: order.orderCode,
            error: `Order status ${order.status} cannot get a waybill`,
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

        const moved = await this.prisma.$transaction(async (tx) => {
          await lockOrder(tx, orderId, organizationId);
          const locked = await tx.order.findFirst({
            where: { id: orderId, organizationId },
            include: { items: true },
          });
          if (!locked) throw new NotFoundException('Order not found');
          if (locked.trackingNumber) throw new BadRequestException('Already has tracking number');
          if (!WAYBILL_STATUSES.has(locked.status)) {
            throw new BadRequestException(`Order status ${locked.status} cannot get a waybill`);
          }

          const steps = await moveOrderStock(tx, locked, OrderStatus.READY_TO_SHIP, {
            refuseShortage: locked.status === OrderStatus.NEW,
          });

          await tx.shipment.create({
            data: {
              organizationId,
              orderId: locked.id,
              carrier,
              trackingNumber: waybill.trackingNumber,
              status: ShipmentStatus.CREATED,
              shippingFee: waybill.shippingFee,
              codAmount: locked.codAmount,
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
            where: { id: locked.id },
            data: {
              status: OrderStatus.READY_TO_SHIP,
              carrierCode: carrier,
              trackingNumber: waybill.trackingNumber,
              shippingFee: waybill.shippingFee,
              statusHistory: {
                create: {
                  fromState: locked.status,
                  toState: OrderStatus.READY_TO_SHIP,
                  note: `Created ${carrier} waybill ${waybill.trackingNumber}`,
                  changedBy: userEmail,
                },
              },
            },
          });

          return steps.length ? locked.items.map((i) => i.variantId) : [];
        });
        movedVariantIds.push(...moved);

        results.push({
          orderId: order.id,
          orderCode: order.orderCode,
          trackingNumber: waybill.trackingNumber,
        });
      } catch (err: unknown) {
        if (!(err instanceof HttpException)) {
          this.logger.warn(`Waybill for ${orderCode} failed: ${waybillFailureName(err)}`);
        }
        results.push({ orderId, orderCode, error: waybillErrorText(err) });
      }
    }

    if (movedVariantIds.length > 0) {
      await this.channelSync.scheduleAutomaticStockPush(organizationId, movedVariantIds);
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

  async authenticateWebhook(carrier: CarrierCode, token: unknown): Promise<string> {
    if (!isWebhookSecret(token)) throw new UnauthorizedException('Invalid webhook token');
    const connection = await this.prisma.carrierConnection.findUnique({
      where: { webhookSecretHash: hashWebhookSecret(token) },
      select: { carrier: true, organizationId: true },
    });
    if (!connection || connection.carrier !== carrier) {
      throw new UnauthorizedException('Invalid webhook token');
    }
    return connection.organizationId;
  }

  async applyTrackingEvent(event: NormalizedTrackingEvent, organizationId: string) {
    const shipment = await this.prisma.shipment.findUnique({
      where: {
        carrier_trackingNumber: {
          carrier: event.carrier,
          trackingNumber: event.trackingNumber,
        },
        organizationId,
      },
    });

    if (!shipment) {
      throw new NotFoundException(`Shipment ${event.carrier}/${event.trackingNumber} not found`);
    }

    const { shipment: updated, movedVariantIds } = await this.prisma.$transaction(async (tx) => {
      await lockOrder(tx, shipment.orderId, shipment.organizationId);
      const order = await tx.order.findFirst({
        where: { id: shipment.orderId, organizationId: shipment.organizationId },
        include: { items: true },
      });
      if (!order) throw new NotFoundException('Order not found');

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

      let targetOrderStatus: OrderStatus | null = null;
      if (
        (event.status === ShipmentStatus.PICKED || event.status === ShipmentStatus.IN_TRANSIT || event.status === ShipmentStatus.DELIVERING) &&
        order.status === OrderStatus.READY_TO_SHIP
      ) {
        targetOrderStatus = OrderStatus.SHIPPING;
      } else if (event.status === ShipmentStatus.DELIVERED && order.status !== OrderStatus.DELIVERED) {
        targetOrderStatus = OrderStatus.DELIVERED;
      } else if (event.status === ShipmentStatus.DELIVERY_FAILED) {
        targetOrderStatus = OrderStatus.DELIVERY_FAILED;
      } else if (event.status === ShipmentStatus.RETURNING) {
        targetOrderStatus = OrderStatus.RETURNING;
      } else if (event.status === ShipmentStatus.RETURNED && order.status !== OrderStatus.RETURNED) {
        targetOrderStatus = OrderStatus.RETURNED;
      }

      let steps: OrderStockStep[] = [];
      if (targetOrderStatus && targetOrderStatus !== order.status) {
        steps = await moveOrderStock(tx, order, targetOrderStatus, { refuseShortage: false });

        if (targetOrderStatus === OrderStatus.RETURNED && order.customerId) {
          const cust = await tx.customer.update({
            where: { id: order.customerId },
            data: { returnedOrders: { increment: 1 } },
          });
          if (cust.returnedOrders >= 2 && !cust.riskFlag) {
            await tx.customer.update({ where: { id: order.customerId }, data: { riskFlag: true } });
          }
        }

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

      return {
        shipment: await tx.shipment.findUnique({
          where: { id: shipment.id },
          include: { events: { orderBy: { occurredAt: 'desc' } }, order: true },
        }),
        movedVariantIds: steps.length ? order.items.map((i) => i.variantId) : [],
      };
    });

    if (movedVariantIds.length > 0) {
      await this.channelSync.scheduleAutomaticStockPush(shipment.organizationId, movedVariantIds);
    }
    return updated;
  }
}
