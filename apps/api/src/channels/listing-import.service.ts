import { Injectable, Logger } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import { SalesChannel, StockMovementType, SyncJobStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { CryptoService } from './crypto.service';
import { ShopeeAdapter } from './adapters/shopee.adapter';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { oneLine } from './adapters/shopee-values';
import {
  capList,
  listingImportRefusal,
  recordJobFailure,
  safeErrorText,
  safeJobError,
} from './channel-sync.service';

export const IMPORTED_STOCK_NOTE = 'Imported from Shopee';
export const TIKTOK_IMPORTED_STOCK_NOTE = 'Imported from TikTok Shop';

interface ImportedListing {
  externalItemId: string;
  externalModelId?: string;
  sellerSku: string;
  itemName: string;
  modelName: string;
  price: number;
  stock: number;
  weightGrams?: number;
}

interface ChannelTexts {
  stockNote: string;
  productName: (itemId: string) => string;
  itemLabel: string;
  modelLabel: string;
  sharedSku: (sku: string) => string;
  unstorable: string;
  advice: string;
}

// ProductVariant.sellPrice, InventoryLevel.onHand and StockMovement.quantity are PostgreSQL integer columns.
const MAX_STORABLE_INT = 2_147_483_647;
const SHOWN_NAME_MAX = 100;
const SHOWN_SKU_MAX = 64;

function storable(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= MAX_STORABLE_INT;
}

function shownText(value: string, max: number): string {
  return Array.from(oneLine(value)).slice(0, max).join('');
}

const SHOPEE_TEXTS: ChannelTexts = {
  stockNote: IMPORTED_STOCK_NOTE,
  productName: (itemId) => `Shopee item ${itemId}`,
  itemLabel: 'item',
  modelLabel: 'model',
  sharedSku: (sku) => `SKU ${sku} on several Shopee models`,
  unstorable: 'Shopee stock or price cannot be stored',
  advice: 'Set a seller SKU on Shopee and import again, or map them by hand.',
};

const TIKTOK_TEXTS: ChannelTexts = {
  stockNote: TIKTOK_IMPORTED_STOCK_NOTE,
  productName: (itemId) => `TikTok product ${itemId}`,
  itemLabel: 'product',
  modelLabel: 'SKU',
  sharedSku: (sku) => `SKU ${sku} on several TikTok Shop SKUs`,
  unstorable: 'TikTok stock or price cannot be stored',
  advice: 'Set a seller SKU on TikTok Shop and import again, or map them by hand.',
};

const CHANNEL_TEXTS: Partial<Record<SalesChannel, ChannelTexts>> = {
  [SalesChannel.SHOPEE]: SHOPEE_TEXTS,
  [SalesChannel.TIKTOK_SHOP]: TIKTOK_TEXTS,
};

interface NeedsMapping {
  externalItemId: string;
  externalModelId: string | null;
  name: string;
  reason: string;
}

type Plan =
  | { kind: 'refresh'; row: ImportedListing; listingId: string; product: { id: string; organizationId: string } }
  | { kind: 'map'; row: ImportedListing; variantId: string; product: { id: string; organizationId: string } }
  | { kind: 'create'; row: ImportedListing };

function listingName(row: ImportedListing): string {
  return [row.itemName, row.modelName].filter((part) => part !== '').join(' / ');
}

function mappingLabel(entry: NeedsMapping, texts: ChannelTexts): string {
  const ids = [
    `${texts.itemLabel} ${entry.externalItemId}`,
    entry.externalModelId ? `${texts.modelLabel} ${entry.externalModelId}` : '',
  ]
    .filter((part) => part !== '')
    .join(', ');
  return `${entry.name ? `${entry.name} ` : ''}(${ids}): ${entry.reason}`;
}

@Injectable()
export class ListingImportService {
  private readonly logger = new Logger(ListingImportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly shopeeAdapter: ShopeeAdapter,
    private readonly tiktokAdapter: TikTokShopAdapter,
  ) {}

  async importListings(logId: string, organizationId: string, channelConnectionId: string): Promise<void> {
    await this.prisma.syncJobLog.update({
      where: { id: logId },
      data: { status: SyncJobStatus.RUNNING, startedAt: new Date() },
    });

    try {
      const conn = await this.prisma.channelConnection.findUnique({ where: { id: channelConnectionId } });
      const refusal =
        !conn || conn.organizationId !== organizationId ? 'Channel connection not found' : listingImportRefusal(conn);
      if (!conn || refusal) {
        await this.prisma.syncJobLog.update({
          where: { id: logId },
          data: { status: SyncJobStatus.FAILED, errorMessage: refusal, finishedAt: new Date() },
        });
        return;
      }

      const warehouse = await this.prisma.warehouse.findFirst({
        where: { organizationId },
        orderBy: { isDefault: 'desc' },
      });
      if (!warehouse) throw new UnrecoverableError('Organization has no warehouse');

      const accessToken = conn.accessTokenEnc ? this.crypto.decrypt(conn.accessTokenEnc) : '';
      const texts = CHANNEL_TEXTS[conn.channel] ?? SHOPEE_TEXTS;
      const listings: ImportedListing[] =
        conn.channel === SalesChannel.TIKTOK_SHOP
          ? await this.tiktokAdapter.fetchListings(accessToken, conn.shopId)
          : await this.shopeeAdapter.fetchListings(accessToken, conn.shopId);

      const skuCount = new Map<string, number>();
      for (const row of listings) {
        const key = row.sellerSku.toUpperCase();
        if (key) skuCount.set(key, (skuCount.get(key) ?? 0) + 1);
      }

      const byItem = new Map<string, ImportedListing[]>();
      for (const row of listings) {
        const rows = byItem.get(row.externalItemId) ?? [];
        rows.push(row);
        byItem.set(row.externalItemId, rows);
      }

      const needsMapping: NeedsMapping[] = [];
      const manual = (row: ImportedListing, reason: string) =>
        needsMapping.push({
          externalItemId: shownText(row.externalItemId, SHOWN_SKU_MAX),
          externalModelId: row.externalModelId == null ? null : shownText(row.externalModelId, SHOWN_SKU_MAX),
          name: shownText(listingName(row), SHOWN_NAME_MAX),
          reason,
        });
      let productsCreated = 0;
      let variantsCreated = 0;
      let mapped = 0;
      let alreadyMapped = 0;

      for (const [itemId, rows] of byItem) {
        const plans: Plan[] = [];
        for (const row of rows) {
          const sku = row.sellerSku;
          if (!storable(row.price) || !storable(row.stock)) {
            manual(row, texts.unstorable);
            continue;
          }
          if (!sku) {
            manual(row, 'no seller SKU');
            continue;
          }
          if ((skuCount.get(sku.toUpperCase()) ?? 0) > 1) {
            manual(row, texts.sharedSku(shownText(sku, SHOWN_SKU_MAX)));
            continue;
          }
          const listing = await this.prisma.channelListing.findFirst({
            where: { channelConnectionId: conn.id, externalSku: { equals: sku, mode: 'insensitive' } },
            include: { variant: { include: { product: true } } },
          });
          if (listing && listing.variant.product.organizationId !== organizationId) {
            manual(row, `SKU ${shownText(sku, SHOWN_SKU_MAX)} mapped to a variant outside this organization`);
            continue;
          }
          if (listing) {
            plans.push({ kind: 'refresh', row, listingId: listing.id, product: listing.variant.product });
            continue;
          }
          const variants = await this.prisma.productVariant.findMany({
            where: { sku: { equals: sku, mode: 'insensitive' }, product: { organizationId } },
            include: { product: true },
            take: 2,
          });
          if (variants.length > 1) {
            manual(row, `SKU ${shownText(sku, SHOWN_SKU_MAX)} on several catalog variants`);
            continue;
          }
          if (variants.length === 1) {
            plans.push({ kind: 'map', row, variantId: variants[0].id, product: variants[0].product });
            continue;
          }
          plans.push({ kind: 'create', row });
        }
        if (plans.length === 0) continue;

        const owned = plans.find(
          (plan): plan is Exclude<Plan, { kind: 'create' }> =>
            plan.kind !== 'create' && plan.product.organizationId === organizationId,
        );
        const created = await this.prisma.$transaction(async (tx) => {
          let productId = owned?.product.id;
          let newProduct = false;
          let newVariants = 0;
          for (const plan of plans) {
            const { row } = plan;
            const listingData = {
              externalItemId: row.externalItemId,
              externalModelId: row.externalModelId ?? null,
              externalName: listingName(row) || null,
            };
            if (plan.kind === 'refresh') {
              await tx.channelListing.update({ where: { id: plan.listingId }, data: listingData });
              continue;
            }
            let variantId: string;
            if (plan.kind === 'map') {
              variantId = plan.variantId;
            } else {
              if (!productId) {
                const product = await tx.product.create({
                  data: { organizationId, name: row.itemName || texts.productName(itemId) },
                });
                productId = product.id;
                newProduct = true;
              }
              const variant = await tx.productVariant.create({
                data: {
                  productId,
                  sku: row.sellerSku.toUpperCase(),
                  name: row.modelName || (row.externalModelId ? row.sellerSku : 'Default'),
                  sellPrice: row.price,
                  costPrice: 0,
                  weightGrams: row.weightGrams ?? 200,
                },
              });
              variantId = variant.id;
              newVariants++;
              const onHand = Math.max(0, row.stock);
              await tx.inventoryLevel.create({
                data: { warehouseId: warehouse.id, variantId, onHand, reserved: 0 },
              });
              if (onHand > 0) {
                await tx.stockMovement.create({
                  data: {
                    warehouseId: warehouse.id,
                    variantId,
                    type: StockMovementType.ADJUSTMENT,
                    quantity: onHand,
                    note: texts.stockNote,
                  },
                });
              }
            }
            await tx.channelListing.create({
              data: { channelConnectionId: conn.id, variantId, externalSku: row.sellerSku, ...listingData },
            });
          }
          return { newProduct, newVariants };
        });

        if (created.newProduct) productsCreated++;
        variantsCreated += created.newVariants;
        mapped += plans.filter((plan) => plan.kind === 'map').length;
        alreadyMapped += plans.filter((plan) => plan.kind === 'refresh').length;
      }

      const counts =
        `Created ${productsCreated} product(s) and ${variantsCreated} variant(s), mapped ${mapped} existing SKU(s), ` +
        `${alreadyMapped} already mapped, ${needsMapping.length} need manual mapping`;
      const summary =
        needsMapping.length === 0
          ? counts
          : `${counts}. Need manual mapping: ${capList(needsMapping.map((entry) => mappingLabel(entry, texts)))}. ` +
            texts.advice;
      this.logger.log(`Listing import ${logId}: ${counts}`);
      await this.prisma.syncJobLog.update({
        where: { id: logId },
        data: {
          status: SyncJobStatus.COMPLETED,
          summary,
          payload: { needsMapping: needsMapping.map((entry) => ({ ...entry })) },
          finishedAt: new Date(),
        },
      });
    } catch (err) {
      const errorMessage = safeErrorText(err);
      this.logger.error(`Listing import failed (${logId}): ${errorMessage}`);
      await recordJobFailure(this.logger, `job log ${logId}`, () =>
        this.prisma.syncJobLog.update({
          where: { id: logId },
          data: {
            status: SyncJobStatus.FAILED,
            errorMessage,
            finishedAt: new Date(),
          },
        }),
      );
      throw safeJobError(err);
    }
  }
}
