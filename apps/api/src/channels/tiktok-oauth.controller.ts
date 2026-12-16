import {
  BadGatewayException,
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Injectable,
  Logger,
  Post,
  UseGuards,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Queue } from 'bullmq';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { ConnectionStatus, SalesChannel } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { AuthUser, CurrentUser, JwtAuthGuard } from '../auth/auth.decorators';
import { Roles, RolesGuard } from '../auth/roles.guard';
import { CryptoService } from './crypto.service';
import { CHANNEL_SYNC_QUEUE, isUniqueConstraintError } from './channel-sync.service';
import { CHANNEL_MANAGER_ROLES, SHOP_HELD_ELSEWHERE_MESSAGE } from './channels.controller';
import { TikTokAuthorizedShop, TikTokShopAdapter } from './adapters/tiktok.adapter';
import { TIKTOK_AUTH_CODE_INVALID, TikTokApiError } from './adapters/tiktok-client';
import { oneLine } from './adapters/shopee-values';
import { newOAuthState, saveOAuthState, takeOAuthState } from './oauth-state';

const STATE_KEY_PREFIX = 'oauth:tiktok:state:';
const NOT_CONFIGURED_MESSAGE = 'TikTok Shop credentials are not configured';
const SERVICE_ID_MISSING_MESSAGE = 'TikTok Shop service id is not configured';
const INVALID_STATE_MESSAGE = 'TikTok authorization expired or invalid. Start again from Channels.';
const CODE_USED_MESSAGE = 'TikTok authorization code expired or already used. Start again from Channels.';
const NOT_VIETNAMESE_MESSAGE = 'Only Vietnamese TikTok shops can be connected';
const AUTHORIZATION_FAILED_PREFIX = 'TikTok Shop authorization failed: ';
const SEVERAL_VIETNAMESE_SHOPS = 'more than one Vietnamese shop';

export class TikTokCallbackDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  code!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  state!: string;
}

@Injectable()
export class TikTokOAuthService {
  private readonly logger = new Logger(TikTokOAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly tiktok: TikTokShopAdapter,
    @InjectQueue(CHANNEL_SYNC_QUEUE) private readonly queue: Queue,
  ) {}

  // TikTok recommends a server-generated, single-use state checked on callback:
  // https://partner.tiktokshop.com/docv2/page/678e3a3292b0f40314a92d75
  async createAuthorizeUrl(user: AuthUser): Promise<{ url: string }> {
    this.assertConfigured();
    const state = newOAuthState();
    let url: string;
    try {
      url = this.tiktok.getAuthorizationUrl(state);
    } catch (err) {
      if (err instanceof Error && err.message === SERVICE_ID_MISSING_MESSAGE) {
        throw new BadRequestException(SERVICE_ID_MISSING_MESSAGE);
      }
      throw err;
    }
    await saveOAuthState(this.queue, STATE_KEY_PREFIX, state, user);
    return { url };
  }

  // The callback carries only code and state; the shop comes from Get Authorized Shops after the exchange.
  // The code works once and is never retried or stored:
  // https://partner.tiktokshop.com/docv2/page/678e3a3292b0f40314a92d75
  // https://partner.tiktokshop.com/docv2/page/67da496835f1b904aea9f063
  async completeCallback(user: AuthUser, dto: TikTokCallbackDto) {
    const authorizedAt = new Date();
    this.assertConfigured();
    if (!(await takeOAuthState(this.queue, STATE_KEY_PREFIX, dto.state, user))) {
      throw new BadRequestException(INVALID_STATE_MESSAGE);
    }

    let tokens: Awaited<ReturnType<TikTokShopAdapter['exchangeAuthCode']>>;
    let shops: TikTokAuthorizedShop[];
    try {
      tokens = await this.tiktok.exchangeAuthCode(dto.code);
      shops = await this.tiktok.getAuthorizedShops(tokens.accessToken);
    } catch (err) {
      if (err instanceof TikTokApiError) throw this.authorizationFailure(err);
      throw err;
    }

    const shop = this.vietnameseShop(shops);

    const heldElsewhere = await this.prisma.channelConnection.findFirst({
      where: {
        channel: SalesChannel.TIKTOK_SHOP,
        shopId: shop.id,
        organizationId: { not: user.organizationId },
      },
      select: { id: true },
    });
    if (heldElsewhere) {
      throw new ConflictException(SHOP_HELD_ELSEWHERE_MESSAGE);
    }

    // Reauthorizing replaces the stored tokens: https://partner.tiktokshop.com/docv2/page/67dcce3875141c049b7349a7
    const data = {
      shopName: shop.name,
      isSandbox: false,
      status: ConnectionStatus.CONNECTED,
      accessTokenEnc: this.crypto.encrypt(tokens.accessToken),
      refreshTokenEnc: this.crypto.encrypt(tokens.refreshToken),
      tokenExpiresAt: tokens.expiresAt,
      refreshTokenExpiresAt: tokens.refreshExpiresAt ?? null,
      lastAuthorizedAt: authorizedAt,
    };

    try {
      return await this.prisma.channelConnection.upsert({
        where: {
          organizationId_channel_shopId: {
            organizationId: user.organizationId,
            channel: SalesChannel.TIKTOK_SHOP,
            shopId: shop.id,
          },
        },
        update: data,
        create: {
          ...data,
          organizationId: user.organizationId,
          channel: SalesChannel.TIKTOK_SHOP,
          shopId: shop.id,
        },
        select: {
          id: true,
          channel: true,
          shopId: true,
          shopName: true,
          status: true,
          isSandbox: true,
          tokenExpiresAt: true,
        },
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) throw new ConflictException(SHOP_HELD_ELSEWHERE_MESSAGE);
      throw err;
    }
  }

  // The shop's own region decides, not the seller's base region; a cross-border seller holds shops in
  // several countries: https://partner.tiktokshop.com/docv2/page/6507ead7b99d5302be949ba9
  private vietnameseShop(shops: TikTokAuthorizedShop[]): TikTokAuthorizedShop {
    const vietnamese = shops.filter((shop) => shop.vietnamese);
    if (vietnamese.length === 0) throw new BadRequestException(NOT_VIETNAMESE_MESSAGE);
    if (vietnamese.length > 1) {
      throw new BadGatewayException(`${AUTHORIZATION_FAILED_PREFIX}${SEVERAL_VIETNAMESE_SHOPS}`);
    }
    return vietnamese[0];
  }

  private authorizationFailure(err: TikTokApiError): BadRequestException | BadGatewayException {
    const request = err.requestId ? ` (request ${err.requestId})` : '';
    this.logger.warn(oneLine(`TikTok authorization failed: ${err.code}${request}`));
    if (err.code === TIKTOK_AUTH_CODE_INVALID) return new BadRequestException(CODE_USED_MESSAGE);
    return new BadGatewayException(`${AUTHORIZATION_FAILED_PREFIX}${err.code}`);
  }

  private assertConfigured(): void {
    if (!this.tiktok.client.isConfigured) {
      throw new BadRequestException(NOT_CONFIGURED_MESSAGE);
    }
  }
}

@ApiTags('Channels & Sync')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('channels/tiktok')
export class TikTokOAuthController {
  constructor(private readonly oauth: TikTokOAuthService) {}

  @Post('authorize')
  @Roles(CHANNEL_MANAGER_ROLES)
  authorize(@CurrentUser() user: AuthUser) {
    return this.oauth.createAuthorizeUrl(user);
  }

  @Post('callback')
  @Roles(CHANNEL_MANAGER_ROLES)
  callback(@CurrentUser() user: AuthUser, @Body() dto: TikTokCallbackDto) {
    return this.oauth.completeCallback(user, dto);
  }
}
