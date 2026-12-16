import {
  BadRequestException,
  ArgumentsHost,
  Body,
  Catch,
  ConflictException,
  Controller,
  Delete,
  ExceptionFilter,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  RawBodyRequest,
  Req,
  UnauthorizedException,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { IsBoolean, IsEnum, IsNotEmpty, IsOptional, IsString } from 'class-validator';
import { ConnectionStatus, Prisma, Role, SalesChannel, WebhookStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { AuthUser, CurrentUser, JwtAuthGuard } from '../auth/auth.decorators';
import { FORBIDDEN_ROLE_MESSAGE, membershipRole, Roles, RolesGuard } from '../auth/roles.guard';
import { WebhookRateLimitGuard } from '../auth/request-rate-limit';
import { CryptoService } from './crypto.service';
import { shopeeId } from './adapters/shopee-values';
import {
  AUTO_PUSH_CHANNELS,
  ChannelSyncService,
  isUniqueConstraintError,
  SIMULATED_CONNECTION_KEY,
} from './channel-sync.service';
import { TIKTOK_WEBHOOK_SIGNATURE_HEADER } from './adapters/tiktok-client';
import { tiktokWebhookEventId } from './adapters/tiktok.adapter';
import { tokenRefreshFailureOf } from './shopee-token-refresh.service';
import { tiktokAuthorizationEndWarningOf } from './tiktok-token-refresh.service';

export const CHANNEL_MANAGER_ROLES: Role[] = [Role.OWNER, Role.MANAGER];
export const SHOP_HELD_ELSEWHERE_MESSAGE = 'This shop is already connected by another organization';
const LIVE_TIKTOK_CONNECT_MESSAGE = 'Live TikTok shops are connected with Connect TikTok Shop';
const AUTO_PUSH_LIVE_SHOP_MESSAGE = 'Auto push stock needs a live Shopee or TikTok shop';

// Mutable string[] on purpose: Prisma's `notIn` rejects a readonly tuple.
export const SYNC_LOG_JOB_TYPES: string[] = [
  'SYNC_ORDERS',
  'PUSH_INVENTORY',
  'IMPORT_LISTINGS',
  'PROCESS_WEBHOOK',
  'REFRESH_TOKEN',
];
export const SYNC_LOGS_PER_JOB_TYPE = 30;

export function webhookBodyEventId(rawBody: Buffer | undefined): string {
  return `sha256:${createHash('sha256').update(rawBody ?? Buffer.alloc(0)).digest('hex')}`;
}

export const CONNECTION_PUBLIC_SELECT = {
  id: true,
  channel: true,
  shopId: true,
  shopName: true,
  status: true,
  isSandbox: true,
  tokenExpiresAt: true,
  lastSyncedAt: true,
  autoPushStock: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ChannelConnectionSelect;

class ConnectChannelDto {
  @IsEnum(SalesChannel)
  channel!: SalesChannel;

  @IsString()
  @IsNotEmpty()
  shopId!: string;

  @IsString()
  @IsNotEmpty()
  shopName!: string;

  @IsOptional()
  @IsString()
  authCode?: string;

  @IsOptional()
  @IsBoolean()
  isSandbox?: boolean;
}

class AutoPushStockDto {
  @IsBoolean()
  enabled!: boolean;
}

class CreateListingMappingDto {
  @IsString()
  @IsNotEmpty()
  variantId!: string;

  @IsString()
  @IsNotEmpty()
  externalItemId!: string;

  @IsOptional()
  @IsString()
  externalModelId?: string;

  @IsString()
  @IsNotEmpty()
  externalSku!: string;

  @IsOptional()
  @IsString()
  externalName?: string;
}

@ApiTags('Channels & Sync')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('channels')
export class ChannelsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly syncService: ChannelSyncService,
  ) {}

  @Get()
  async list(@CurrentUser() user: AuthUser) {
    const connections = await this.prisma.channelConnection.findMany({
      where: { organizationId: user.organizationId },
      select: {
        ...CONNECTION_PUBLIC_SELECT,
        refreshTokenExpiresAt: true,
        _count: { select: { listings: true } },
        listings: { orderBy: { createdAt: 'desc' } },
        syncJobLogs: {
          where: { organizationId: user.organizationId, jobType: 'REFRESH_TOKEN' },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 1,
          select: { status: true, errorMessage: true, payload: true, createdAt: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    const variantIds = [...new Set(connections.flatMap((c) => c.listings.map((l) => l.variantId)))];
    const variants =
      variantIds.length === 0
        ? []
        : await this.prisma.productVariant.findMany({
            where: { id: { in: variantIds }, product: { organizationId: user.organizationId } },
            include: { product: { select: { name: true } } },
          });
    const variantById = new Map(variants.map((v) => [v.id, v]));
    return connections.map(({ syncJobLogs, listings, refreshTokenExpiresAt, ...rest }) => ({
      ...rest,
      listings: listings.map((listing) => {
        const variant = variantById.get(listing.variantId);
        return variant ? { ...listing, variant } : { ...listing, variantId: null, variant: null };
      }),
      tokenRefreshFailure: tokenRefreshFailureOf(rest, syncJobLogs?.[0]),
      authorizationEndsAt: tiktokAuthorizationEndWarningOf({ ...rest, refreshTokenExpiresAt }),
    }));
  }

  @Post('connect')
  @Roles(CHANNEL_MANAGER_ROLES)
  async connect(@CurrentUser() user: AuthUser, @Body() dto: ConnectChannelDto) {
    const isSandbox = dto.isSandbox ?? true;
    if (dto.channel === SalesChannel.TIKTOK_SHOP && !isSandbox) {
      throw new BadRequestException(LIVE_TIKTOK_CONNECT_MESSAGE);
    }

    const heldElsewhere = await this.prisma.channelConnection.findFirst({
      where: {
        channel: dto.channel,
        shopId: dto.shopId,
        organizationId: { not: user.organizationId },
      },
      select: { id: true },
    });
    if (heldElsewhere) {
      throw new ConflictException(SHOP_HELD_ELSEWHERE_MESSAGE);
    }

    const adapter = this.syncService.getAdapter(dto.channel);
    const tokenResult =
      isSandbox && adapter.sandboxConnectTokens
        ? adapter.sandboxConnectTokens(dto.shopId)
        : await adapter.exchangeAuthCode(dto.authCode || 'sandbox_code', dto.shopId);

    try {
      return await this.prisma.channelConnection.upsert({
        where: {
          organizationId_channel_shopId: {
            organizationId: user.organizationId,
            channel: dto.channel,
            shopId: dto.shopId,
          },
        },
        update: {
          shopName: dto.shopName,
          isSandbox,
          ...(isSandbox ? { autoPushStock: false } : {}),
          status: ConnectionStatus.CONNECTED,
          accessTokenEnc: this.crypto.encrypt(tokenResult.accessToken),
          refreshTokenEnc: this.crypto.encrypt(tokenResult.refreshToken),
          tokenExpiresAt: tokenResult.expiresAt,
        },
        create: {
          organizationId: user.organizationId,
          channel: dto.channel,
          shopId: dto.shopId,
          shopName: dto.shopName,
          isSandbox,
          status: ConnectionStatus.CONNECTED,
          accessTokenEnc: this.crypto.encrypt(tokenResult.accessToken),
          refreshTokenEnc: this.crypto.encrypt(tokenResult.refreshToken),
          tokenExpiresAt: tokenResult.expiresAt,
        },
        select: CONNECTION_PUBLIC_SELECT,
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) throw new ConflictException(SHOP_HELD_ELSEWHERE_MESSAGE);
      throw err;
    }
  }

  @Patch(':id/auto-push-stock')
  @Roles(CHANNEL_MANAGER_ROLES)
  async setAutoPushStock(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: AutoPushStockDto,
  ) {
    const where = { id, organizationId: user.organizationId };
    const conn = await this.prisma.channelConnection.findFirst({
      where,
      select: { id: true, channel: true, isSandbox: true },
    });
    if (!conn) throw new BadRequestException('Channel connection not found');
    if (dto.enabled && (!AUTO_PUSH_CHANNELS.includes(conn.channel) || conn.isSandbox)) {
      throw new BadRequestException(AUTO_PUSH_LIVE_SHOP_MESSAGE);
    }

    const { count } = await this.prisma.channelConnection.updateMany({
      where: dto.enabled ? { ...where, channel: { in: [...AUTO_PUSH_CHANNELS] }, isSandbox: false } : where,
      data: { autoPushStock: dto.enabled },
    });
    if (count === 0) {
      const current = await this.prisma.channelConnection.findFirst({
        where,
        select: { channel: true, isSandbox: true },
      });
      if (current && (!AUTO_PUSH_CHANNELS.includes(current.channel) || current.isSandbox)) {
        throw new BadRequestException(AUTO_PUSH_LIVE_SHOP_MESSAGE);
      }
      throw new BadRequestException('Channel connection not found');
    }

    const updated = await this.prisma.channelConnection.findFirst({
      where,
      select: CONNECTION_PUBLIC_SELECT,
    });
    if (!updated) throw new BadRequestException('Channel connection not found');
    if (dto.enabled) await this.syncService.scheduleShopAutomaticStockPush(user.organizationId, updated.id);
    return updated;
  }

  @Post(':id/listings')
  @Roles(CHANNEL_MANAGER_ROLES)
  async mapListing(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: CreateListingMappingDto,
  ) {
    const conn = await this.prisma.channelConnection.findFirst({
      where: { id, organizationId: user.organizationId },
    });
    if (!conn) throw new BadRequestException('Channel connection not found');

    const variant = await this.prisma.productVariant.findFirst({
      where: { id: dto.variantId, product: { organizationId: user.organizationId } },
      select: { id: true },
    });
    if (!variant) throw new BadRequestException('Product variant not found');

    const sku = dto.externalSku.trim();
    const existing = await this.prisma.channelListing.findFirst({
      where: { channelConnectionId: id, externalSku: { equals: sku, mode: 'insensitive' } },
      select: { id: true },
      orderBy: { updatedAt: 'desc' },
    });

    return this.prisma.channelListing.upsert({
      where: existing
        ? { id: existing.id }
        : { channelConnectionId_externalSku: { channelConnectionId: id, externalSku: sku.toUpperCase() } },
      update: {
        variantId: variant.id,
        externalItemId: dto.externalItemId,
        externalModelId: dto.externalModelId,
        externalName: dto.externalName,
      },
      create: {
        channelConnectionId: id,
        variantId: variant.id,
        externalItemId: dto.externalItemId,
        externalModelId: dto.externalModelId,
        externalSku: sku.toUpperCase(),
        externalName: dto.externalName,
      },
    });
  }

  @Delete('listings/:listingId')
  @Roles(CHANNEL_MANAGER_ROLES)
  async removeListing(@CurrentUser() user: AuthUser, @Param('listingId') listingId: string) {
    const listing = await this.prisma.channelListing.findFirst({
      where: { id: listingId, channelConnection: { organizationId: user.organizationId } },
    });
    if (!listing) throw new BadRequestException('Listing mapping not found');
    await this.prisma.channelListing.delete({ where: { id: listingId } });
    return { deleted: true };
  }

  @Post(':id/sync-orders')
  async syncOrders(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    const conn = await this.prisma.channelConnection.findFirst({
      where: { id, organizationId: user.organizationId },
    });
    if (!conn) throw new BadRequestException('Channel connection not found');
    return this.syncService.enqueueOrderSync(user.organizationId, id);
  }

  @Post(':id/push-inventory')
  @Roles(CHANNEL_MANAGER_ROLES)
  async pushInventory(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    const conn = await this.prisma.channelConnection.findFirst({
      where: { id, organizationId: user.organizationId },
    });
    if (!conn) throw new BadRequestException('Channel connection not found');
    return this.syncService.enqueueInventoryPush(user.organizationId, id);
  }

  @Post(':id/import-listings')
  @Roles(CHANNEL_MANAGER_ROLES)
  async importListings(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    const conn = await this.prisma.channelConnection.findFirst({
      where: { id, organizationId: user.organizationId },
    });
    if (!conn) throw new BadRequestException('Channel connection not found');
    return this.syncService.enqueueListingImport(user.organizationId, conn);
  }

  @Post(':id/simulate-webhook')
  @Roles(CHANNEL_MANAGER_ROLES)
  async simulateWebhook(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    const conn = await this.prisma.channelConnection.findFirst({
      where: { id, organizationId: user.organizationId },
      include: { listings: { take: 1 } },
    });
    if (!conn) throw new BadRequestException('Channel connection not found');
    if (!conn.isSandbox) {
      throw new BadRequestException('Simulated webhooks are only available for sandbox connections');
    }

    const rand = Math.floor(10000 + Math.random() * 89999);
    const sku = conn.listings[0]?.externalSku || 'TEE-BLK-M';
    const externalEventId = `SIM-${conn.channel}-${Date.now()}-${rand}`;

    const payload =
      conn.channel === SalesChannel.SHOPEE
        ? {
            event_id: externalEventId,
            shop_id: conn.shopId,
            [SIMULATED_CONNECTION_KEY]: conn.id,
            data: {
              ordersn: `SPW${rand}`,
              status: 'READY_TO_SHIP',
              cod: true,
              recipient_name: 'Võ Hoàng Yến (Webhook)',
              recipient_phone: `093${Math.floor(1000000 + Math.random() * 8999999)}`,
              shipping_address: '72 Lê Thánh Tôn',
              province: 'TP. Hồ Chí Minh',
              district: 'Quận 1',
              ward: 'Phường Bến Nghé',
              shipping_fee: 22000,
              carrier_code: 'SPX',
              tracking_number: `SPXVN${rand}`,
              items: [{ sku, quantity: 1, unit_price: 289000 }],
            },
          }
        : {
            event_id: externalEventId,
            shop_id: conn.shopId,
            [SIMULATED_CONNECTION_KEY]: conn.id,
            data: {
              order_id: `TTW${rand}`,
              order_status: 'AWAITING_SHIPMENT',
              payment_method: 'COD',
              recipient_name: 'Đặng Quốc Bảo (Webhook)',
              recipient_phone: `097${Math.floor(1000000 + Math.random() * 8999999)}`,
              shipping_address: '19 Hàng Bạc',
              province: 'TP. Hà Nội',
              district: 'Quận Hoàn Kiếm',
              ward: 'Phường Hàng Bạc',
              shipping_fee: 28000,
              carrier_code: 'JNT',
              tracking_number: `JNTVN${rand}`,
              items: [{ sku, quantity: 1, unit_price: 245000 }],
            },
          };

    const event = await this.prisma.webhookEvent.create({
      data: {
        provider: conn.channel,
        externalEventId,
        shopId: conn.shopId,
        eventType: 'ORDER_STATUS_UPDATE',
        payload,
        status: WebhookStatus.PENDING,
      },
    });

    await this.syncService.enqueueSimulatedWebhook(event.id);
    return { queued: true, webhookEventId: event.id, externalEventId };
  }

  @Get('logs')
  async logs(@CurrentUser() user: AuthUser) {
    const connections = await this.prisma.channelConnection.findMany({
      where: { organizationId: user.organizationId },
      select: { channel: true, shopId: true },
    });

    const findLogs = (jobType: Prisma.SyncJobLogWhereInput['jobType']) =>
      this.prisma.syncJobLog.findMany({
        where: { organizationId: user.organizationId, jobType },
        include: { channelConnection: { select: { shopName: true, channel: true } } },
        orderBy: { createdAt: 'desc' },
        take: SYNC_LOGS_PER_JOB_TYPE,
      });

    const [logGroups, webhookEvents] = await Promise.all([
      Promise.all([
        ...SYNC_LOG_JOB_TYPES.map((jobType) => findLogs(jobType)),
        findLogs({ notIn: SYNC_LOG_JOB_TYPES }),
      ]),
      connections.length === 0
        ? Promise.resolve([])
        : this.prisma.webhookEvent.findMany({
            where: { OR: connections.map((c) => ({ provider: c.channel, shopId: c.shopId })) },
            orderBy: { createdAt: 'desc' },
            take: 20,
          }),
    ]);

    const syncLogs = logGroups.flat().sort((a, b) => {
      const byTime = b.createdAt.getTime() - a.createdAt.getTime();
      if (byTime !== 0) return byTime;
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    });

    return { syncLogs, webhookEvents };
  }

  @Post('logs/:id/retry')
  async retryLog(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    const log = await this.prisma.syncJobLog.findFirst({
      where: { id, organizationId: user.organizationId },
    });
    if (!log) throw new BadRequestException('Sync log not found');

    if (log.jobType === 'SYNC_ORDERS' && log.channelConnectionId) {
      return this.syncService.enqueueOrderSync(user.organizationId, log.channelConnectionId);
    }
    if (log.jobType === 'PUSH_INVENTORY') {
      const role = await membershipRole(this.prisma, user);
      if (!role || !CHANNEL_MANAGER_ROLES.includes(role)) {
        throw new ForbiddenException(FORBIDDEN_ROLE_MESSAGE);
      }
      return this.syncService.enqueueInventoryPush(user.organizationId, log.channelConnectionId ?? undefined);
    }
    throw new BadRequestException('Job type is not retryable from this endpoint');
  }
}

@Catch(UnauthorizedException)
export class EmptyUnauthorizedFilter implements ExceptionFilter {
  catch(_exception: UnauthorizedException, host: ArgumentsHost): void {
    host.switchToHttp().getResponse<Response>().status(401).send();
  }
}

@ApiTags('Webhooks (Public)')
@UseGuards(WebhookRateLimitGuard)
@Controller('webhooks')
export class WebhooksController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly syncService: ChannelSyncService,
  ) {}

  @Post('shopee')
  @HttpCode(200)
  async receiveShopee(
    @Req() req: RawBodyRequest<Request>,
    @Body() body: any,
    @Headers('authorization') signature?: string,
  ) {
    return this.handleWebhook(SalesChannel.SHOPEE, req, body, signature);
  }

  // TikTok takes a 200 with an empty body within 3 seconds as delivered:
  // https://partner.tiktokshop.com/docv2/page/650512b42f024f02be19755f
  // A refused signature also gets an empty body (401), unlike the JSON 401 of Shopee and Lazada.
  @Post('tiktok')
  @HttpCode(200)
  @UseFilters(EmptyUnauthorizedFilter)
  async receiveTikTok(
    @Req() req: RawBodyRequest<Request>,
    @Body() body: any,
    @Headers(TIKTOK_WEBHOOK_SIGNATURE_HEADER) signature?: string,
  ): Promise<void> {
    await this.handleWebhook(SalesChannel.TIKTOK_SHOP, req, body, signature, tiktokWebhookEventId);
  }

  @Post('lazada')
  @HttpCode(200)
  async receiveLazada(
    @Req() req: RawBodyRequest<Request>,
    @Body() body: any,
    @Headers('authorization') signature?: string,
  ) {
    return this.handleWebhook(SalesChannel.LAZADA, req, body, signature);
  }

  private async handleWebhook(
    provider: SalesChannel,
    req: RawBodyRequest<Request>,
    body: any,
    signature?: string,
    eventIdOf?: (body: any) => string,
  ) {
    const adapter = this.syncService.getAdapter(provider);
    const rawBody = req.rawBody?.toString('utf8') ?? '';
    if (!adapter.verifyWebhookSignature(rawBody, signature)) {
      throw new UnauthorizedException('Invalid webhook signature');
    }

    const externalEventId = eventIdOf
      ? eventIdOf(body) || webhookBodyEventId(req.rawBody)
      : shopeeId(body?.event_id) ||
        shopeeId(body?.msg_id) ||
        shopeeId(body?.data?.ordersn) ||
        shopeeId(body?.data?.order_id) ||
        webhookBodyEventId(req.rawBody);
    const shopId = shopeeId(body?.shop_id) || undefined;
    const eventType = shopeeId(body?.type) || shopeeId(body?.code) || 'ORDER_EVENT';

    // Idempotent deduplication via unique (provider, externalEventId)
    const existing = await this.prisma.webhookEvent.findUnique({
      where: { provider_externalEventId: { provider, externalEventId } },
    });
    if (existing) {
      return { ok: true, deduplicated: true, webhookEventId: existing.id };
    }

    let event: { id: string };
    try {
      event = await this.prisma.webhookEvent.create({
        data: {
          provider,
          externalEventId,
          shopId,
          eventType,
          payload: body,
          status: WebhookStatus.PENDING,
        },
      });
    } catch (err) {
      if (!isUniqueConstraintError(err)) throw err;
      const stored = await this.prisma.webhookEvent.findUnique({
        where: { provider_externalEventId: { provider, externalEventId } },
      });
      if (!stored) throw err;
      return { ok: true, deduplicated: true, webhookEventId: stored.id };
    }

    await this.syncService.queueReceivedWebhook(event.id);
    return { ok: true, deduplicated: false, webhookEventId: event.id };
  }
}
