import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  CarrierCode,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  ReconciliationMatchStatus,
  ReconciliationStatus,
} from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';

export interface ReconciliationRowInput {
  trackingNumber: string;
  actualCod: number;
  shippingFee: number;
  note?: string;
}

@Injectable()
export class FinanceService {
  constructor(private readonly prisma: PrismaService) {}

  async listReconciliations(organizationId: string) {
    return this.prisma.codReconciliation.findMany({
      where: { organizationId },
      include: {
        items: {
          include: {
            order: { select: { id: true, orderCode: true, recipientName: true, status: true, paymentStatus: true } },
          },
          orderBy: { matchStatus: 'asc' },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 25,
    });
  }

  async importReconciliation(
    organizationId: string,
    carrier: CarrierCode,
    rows: ReconciliationRowInput[],
    fileName?: string,
  ) {
    if (!rows.length) {
      throw new BadRequestException('At least one tracking row is required for reconciliation');
    }

    const trackingNumbers = rows.map((r) => r.trackingNumber.trim()).filter(Boolean);
    const matchedOrders = await this.prisma.order.findMany({
      where: {
        organizationId,
        trackingNumber: { in: trackingNumbers },
      },
    });
    const orderByTracking = new Map(matchedOrders.map((o) => [o.trackingNumber!, o]));

    let totalExpectedCod = 0;
    let totalActualCod = 0;
    let totalShippingFee = 0;
    let matchedCount = 0;
    let discrepancyCount = 0;

    const itemCreates = rows.map((row) => {
      const tracking = row.trackingNumber.trim();
      const order = orderByTracking.get(tracking);
      const expectedCod = order ? order.codAmount : 0;
      const actualCod = Math.round(Number(row.actualCod || 0));
      const shippingFee = Math.round(Number(row.shippingFee || 0));
      const discrepancy = actualCod - expectedCod;

      let matchStatus: ReconciliationMatchStatus = ReconciliationMatchStatus.UNMATCHED;
      if (order) {
        if (discrepancy === 0) {
          matchStatus = ReconciliationMatchStatus.MATCHED;
          matchedCount++;
        } else {
          matchStatus = ReconciliationMatchStatus.DISCREPANCY;
          discrepancyCount++;
        }
      } else {
        discrepancyCount++;
      }

      totalExpectedCod += expectedCod;
      totalActualCod += actualCod;
      totalShippingFee += shippingFee;

      return {
        orderId: order?.id ?? null,
        trackingNumber: tracking,
        expectedCod,
        actualCod,
        shippingFee,
        discrepancy,
        matchStatus,
        note: row.note || (order ? undefined : 'Tracking number not found in OMS'),
      };
    });

    const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const referenceCode = `COD-${carrier}-${datePart}-${Math.floor(100 + Math.random() * 900)}`;

    return this.prisma.codReconciliation.create({
      data: {
        organizationId,
        carrier,
        referenceCode,
        fileName: fileName || `${referenceCode}.csv`,
        status: ReconciliationStatus.DRAFT,
        totalExpectedCod,
        totalActualCod,
        totalShippingFee,
        totalDiscrepancy: totalActualCod - totalExpectedCod,
        matchedCount,
        discrepancyCount,
        items: { create: itemCreates },
      },
      include: {
        items: {
          include: {
            order: { select: { id: true, orderCode: true, recipientName: true, status: true, paymentStatus: true } },
          },
        },
      },
    });
  }

  async generateSampleReconciliation(organizationId: string, carrier: CarrierCode) {
    const orders = await this.prisma.order.findMany({
      where: {
        organizationId,
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.COD_PENDING,
        trackingNumber: { not: null },
      },
      take: 10,
      orderBy: { createdAt: 'desc' },
    });

    if (!orders.length) {
      throw new BadRequestException(
        'No pending COD orders with tracking numbers found. Create a waybill in Fulfillment first.',
      );
    }

    const rows: ReconciliationRowInput[] = orders.map((o, idx) => ({
      trackingNumber: o.trackingNumber!,
      // Introduce a small 5,000 VND discrepancy on the last row if >1 order so discrepancy UI is demonstrated
      actualCod: idx === orders.length - 1 && orders.length > 1 ? Math.max(0, o.codAmount - 5000) : o.codAmount,
      shippingFee: o.shippingFee || 25000,
      note: idx === orders.length - 1 && orders.length > 1 ? 'Carrier deducted extra surcharge' : undefined,
    }));

    return this.importReconciliation(organizationId, carrier, rows, `sample-${carrier.toLowerCase()}-settlement.csv`);
  }

  async settleReconciliation(organizationId: string, reconciliationId: string) {
    const batch = await this.prisma.codReconciliation.findFirst({
      where: { id: reconciliationId, organizationId },
      include: { items: true },
    });
    if (!batch) throw new NotFoundException('Reconciliation batch not found');
    if (batch.status === ReconciliationStatus.COMPLETED) {
      throw new BadRequestException('Reconciliation batch is already settled');
    }

    const orderIdsToSettle = batch.items.map((it) => it.orderId).filter(Boolean) as string[];

    return this.prisma.$transaction(async (tx) => {
      if (orderIdsToSettle.length) {
        await tx.order.updateMany({
          where: { id: { in: orderIdsToSettle }, organizationId },
          data: { paymentStatus: PaymentStatus.COD_SETTLED },
        });
      }

      return tx.codReconciliation.update({
        where: { id: batch.id },
        data: {
          status: ReconciliationStatus.COMPLETED,
          settledAt: new Date(),
        },
        include: {
          items: {
            include: {
              order: { select: { id: true, orderCode: true, recipientName: true, status: true, paymentStatus: true } },
            },
          },
        },
      });
    });
  }

  async getAnalytics(organizationId: string) {
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 6);
    sevenDaysAgo.setHours(0, 0, 0, 0);

    const [allOrders, orderItems, codPendingAgg, codSettledAgg] = await Promise.all([
      this.prisma.order.findMany({
        where: { organizationId },
        select: {
          id: true,
          channel: true,
          status: true,
          carrierCode: true,
          totalAmount: true,
          codAmount: true,
          paymentStatus: true,
          createdAt: true,
        },
      }),
      this.prisma.orderItem.findMany({
        where: {
          order: {
            organizationId,
            status: { notIn: [OrderStatus.CANCELLED, OrderStatus.RETURNED] },
          },
        },
        select: { sku: true, productName: true, variantName: true, quantity: true, totalPrice: true },
      }),
      this.prisma.order.aggregate({
        where: {
          organizationId,
          paymentStatus: PaymentStatus.COD_PENDING,
          status: { notIn: [OrderStatus.CANCELLED, OrderStatus.RETURNED] },
        },
        _sum: { codAmount: true },
        _count: { _all: true },
      }),
      this.prisma.order.aggregate({
        where: { organizationId, paymentStatus: PaymentStatus.COD_SETTLED },
        _sum: { codAmount: true },
        _count: { _all: true },
      }),
    ]);

    // 1. Last 7 days daily GMV
    const dailyMap = new Map<string, { date: string; orders: number; gmv: number }>();
    for (let i = 0; i < 7; i++) {
      const d = new Date(sevenDaysAgo);
      d.setDate(d.getDate() + i);
      const key = d.toISOString().slice(0, 10);
      dailyMap.set(key, { date: key, orders: 0, gmv: 0 });
    }
    for (const o of allOrders) {
      if (o.status === OrderStatus.CANCELLED) continue;
      const key = o.createdAt.toISOString().slice(0, 10);
      const bucket = dailyMap.get(key);
      if (bucket) {
        bucket.orders += 1;
        bucket.gmv += o.totalAmount;
      }
    }

    // 2. Carrier delivery vs return rate
    const carrierMap = new Map<
      string,
      { carrier: string; total: number; delivered: number; returned: number; shipping: number }
    >();
    for (const o of allOrders) {
      if (!o.carrierCode) continue;
      const entry = carrierMap.get(o.carrierCode) ?? {
        carrier: o.carrierCode,
        total: 0,
        delivered: 0,
        returned: 0,
        shipping: 0,
      };
      entry.total += 1;
      if (o.status === OrderStatus.DELIVERED) entry.delivered += 1;
      if (o.status === OrderStatus.RETURNED || o.status === OrderStatus.RETURNING) entry.returned += 1;
      if (o.status === OrderStatus.SHIPPING) entry.shipping += 1;
      carrierMap.set(o.carrierCode, entry);
    }

    // 3. Top SKUs
    const skuMap = new Map<string, { sku: string; productName: string; variantName: string; units: number; revenue: number }>();
    for (const it of orderItems) {
      const entry = skuMap.get(it.sku) ?? {
        sku: it.sku,
        productName: it.productName,
        variantName: it.variantName,
        units: 0,
        revenue: 0,
      };
      entry.units += it.quantity;
      entry.revenue += it.totalPrice;
      skuMap.set(it.sku, entry);
    }

    return {
      codSummary: {
        pendingCodVnd: codPendingAgg._sum.codAmount ?? 0,
        pendingOrderCount: codPendingAgg._count._all,
        settledCodVnd: codSettledAgg._sum.codAmount ?? 0,
        settledOrderCount: codSettledAgg._count._all,
      },
      dailyGmv: Array.from(dailyMap.values()),
      carrierPerformance: Array.from(carrierMap.values()).map((c) => ({
        ...c,
        successRate: c.total > 0 ? Math.round((c.delivered / c.total) * 100) : 0,
        returnRate: c.total > 0 ? Math.round((c.returned / c.total) * 100) : 0,
      })),
      topSkus: Array.from(skuMap.values())
        .sort((a, b) => b.revenue - a.revenue)
        .slice(0, 8),
    };
  }

  async exportMisaCsv(organizationId: string): Promise<string> {
    const orders = await this.prisma.order.findMany({
      where: {
        organizationId,
        status: { notIn: [OrderStatus.CANCELLED] },
      },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });

    const header = [
      'NgayChungTu',
      'MaDonHang',
      'KenhBan',
      'KhachHang',
      'SoDienThoai',
      'DoanhThuTruocThue',
      'ThueVAT8',
      'PhiVanChuyen',
      'GiamGia',
      'TongThanhToan',
      'TrangThaiDon',
      'TrangThaiCOD',
    ].join(',');

    const escapeCsv = (val: string | number | null | undefined) => {
      const s = String(val ?? '');
      return s.includes(',') || s.includes('"') ? `"${s.replace(/"/g, '""')}"` : s;
    };

    const rows = orders.map((o) => {
      const preTax = Math.round(o.subtotalAmount / 1.08);
      const vat8 = o.subtotalAmount - preTax;
      return [
        o.createdAt.toISOString().slice(0, 10),
        o.orderCode,
        o.channel,
        o.recipientName,
        o.recipientPhone,
        preTax,
        vat8,
        o.shippingFee,
        o.discountAmount,
        o.totalAmount,
        o.status,
        o.paymentStatus,
      ]
        .map(escapeCsv)
        .join(',');
    });

    // UTF-8 BOM for Vietnamese Excel / MISA compatibility
    return '\uFEFF' + [header, ...rows].join('\r\n');
  }
}
