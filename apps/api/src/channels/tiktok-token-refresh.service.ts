import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { ConnectionStatus, SalesChannel, SyncJobStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { CryptoService } from './crypto.service';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { TikTokApiError } from './adapters/tiktok-client';
import { CHANNEL_SYNC_QUEUE } from './channel-sync.service';

export const TIKTOK_TOKEN_REFRESH_SCHEDULER = 'tiktok-token-refresh';
export const TIKTOK_TOKEN_REFRESH_JOB = 'refresh-tiktok-tokens';

// Access tokens carry an absolute expiry, 7 days ahead by default, and are refreshed before it:
// https://partner.tiktokshop.com/docv2/page/678e3a3292b0f40314a92d75
// Hourly runs over a 24-hour window give 24 tries before expiry.
const REFRESH_EVERY_MS = 60 * 60 * 1000;
const REFRESH_WINDOW_MS = 24 * 60 * 60 * 1000;

export const TIKTOK_TOKEN_REFRESH_FAILED_SUMMARY = 'TikTok Shop token refresh failed';

// 36009002 is rate limiting and 36009007 a request timeout ("Please try again"):
// https://partner.tiktokshop.com/docv2/page/678e3a45786253031531b942
const TEMPORARY_CODES = ['36009002', '36009007'];

// 36009004 is reused for several request-validation failures; these "Message keyword index for 36009004"
// keywords mean our own request or app setup is wrong, not the shop's authorization:
// https://partner.tiktokshop.com/docv2/page/678e3a45786253031531b942
const SETUP_ERROR_CODE = '36009004';
const SETUP_ERROR_KEYWORDS = ['missing credentials', 'invalid credentials', 'signature', 'invalid app_key', 'timestamp'];

interface DueConnection {
  id: string;
  organizationId: string;
  shopId: string;
  refreshTokenEnc: string | null;
}

@Injectable()
export class TikTokTokenRefreshService implements OnApplicationBootstrap {
  private readonly logger = new Logger(TikTokTokenRefreshService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly tiktok: TikTokShopAdapter,
    @InjectQueue(CHANNEL_SYNC_QUEUE) private readonly queue: Queue,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        TIKTOK_TOKEN_REFRESH_SCHEDULER,
        { every: REFRESH_EVERY_MS },
        {
          name: TIKTOK_TOKEN_REFRESH_JOB,
          data: {},
          opts: { removeOnComplete: true, removeOnFail: 20 },
        },
      );
    } catch (err) {
      const name = err instanceof Error ? err.name : 'UnknownError';
      this.logger.error(`Could not register the TikTok Shop token refresh schedule: ${name}`);
    }
  }

  async refreshDueTokens(): Promise<void> {
    if (!this.tiktok.client.isConfigured) return;

    const dueBefore = new Date(Date.now() + REFRESH_WINDOW_MS);
    const connections: DueConnection[] = await this.prisma.channelConnection.findMany({
      where: {
        channel: SalesChannel.TIKTOK_SHOP,
        isSandbox: false,
        status: ConnectionStatus.CONNECTED,
        refreshTokenEnc: { not: null },
        OR: [{ tokenExpiresAt: null }, { tokenExpiresAt: { lte: dueBefore } }],
      },
      select: { id: true, organizationId: true, shopId: true, refreshTokenEnc: true },
    });

    for (const connection of connections) {
      await this.refreshOne(connection);
    }
  }

  private async refreshOne(connection: DueConnection): Promise<void> {
    const readRefreshTokenEnc = connection.refreshTokenEnc;
    if (!readRefreshTokenEnc) return;
    const startedAt = new Date();

    try {
      const refreshToken = this.crypto.decrypt(readRefreshTokenEnc);
      const tokens = await this.tiktok.refreshAccessToken(refreshToken, connection.shopId);
      await this.prisma.channelConnection.updateMany({
        where: { id: connection.id, refreshTokenEnc: readRefreshTokenEnc },
        data: {
          accessTokenEnc: this.crypto.encrypt(tokens.accessToken),
          refreshTokenEnc: this.crypto.encrypt(tokens.refreshToken),
          tokenExpiresAt: tokens.expiresAt,
        },
      });
    } catch (err) {
      try {
        await this.handleFailure(connection, readRefreshTokenEnc, err, startedAt);
      } catch (handlerErr) {
        const name = handlerErr instanceof Error ? handlerErr.name : 'UnknownError';
        this.logger.error(`TikTok Shop token refresh of connection ${connection.id} failed: ${name}`);
      }
    }
  }

  private async handleFailure(
    connection: DueConnection,
    readRefreshTokenEnc: string,
    err: unknown,
    startedAt: Date,
  ): Promise<void> {
    if (!(err instanceof TikTokApiError)) {
      const name = err instanceof Error ? err.name : 'UnknownError';
      await this.recordFailure(connection, readRefreshTokenEnc, name, name, startedAt);
      return;
    }

    if (this.isTemporary(err)) {
      this.logger.warn(`TikTok Shop token refresh of connection ${connection.id} will retry: ${err.code}`);
      return;
    }

    if (this.isSetupError(err)) {
      await this.recordFailure(connection, readRefreshTokenEnc, err.message, err.code, startedAt);
      return;
    }

    const { count } = await this.prisma.channelConnection.updateMany({
      where: { id: connection.id, refreshTokenEnc: readRefreshTokenEnc },
      data: { status: ConnectionStatus.EXPIRED },
    });
    if (count === 0) return;

    await this.prisma.syncJobLog.create({
      data: {
        organizationId: connection.organizationId,
        channelConnectionId: connection.id,
        jobType: 'REFRESH_TOKEN',
        status: SyncJobStatus.FAILED,
        summary: 'TikTok Shop token refresh refused',
        errorMessage: err.message,
        startedAt,
        finishedAt: new Date(),
      },
    });
    this.logger.warn(`TikTok Shop refused the token refresh of connection ${connection.id}: ${err.code}`);
  }

  // The shop keeps its tokens; the log is written only while the connection still holds the refresh token that was read.
  private async recordFailure(
    connection: DueConnection,
    readRefreshTokenEnc: string,
    errorMessage: string,
    reason: string,
    startedAt: Date,
  ): Promise<void> {
    this.logger.error(`TikTok Shop token refresh of connection ${connection.id} failed: ${reason}`);
    const current = await this.prisma.channelConnection.findFirst({
      where: { id: connection.id, refreshTokenEnc: readRefreshTokenEnc, status: ConnectionStatus.CONNECTED },
      select: { tokenExpiresAt: true },
    });
    if (!current) return;
    await this.prisma.syncJobLog.create({
      data: {
        organizationId: connection.organizationId,
        channelConnectionId: connection.id,
        jobType: 'REFRESH_TOKEN',
        status: SyncJobStatus.FAILED,
        summary: TIKTOK_TOKEN_REFRESH_FAILED_SUMMARY,
        errorMessage,
        startedAt,
        finishedAt: new Date(),
        payload: { tokenExpiresAt: current.tokenExpiresAt?.toISOString() ?? null },
      },
    });
  }

  // invalid_response follows a 2xx answer whose token fields are missing, so it is a refusal despite having no status.
  private isTemporary(err: TikTokApiError): boolean {
    if (TEMPORARY_CODES.includes(err.code)) return true;
    if (err.status === undefined) return err.code !== 'invalid_response';
    return err.status === 429 || err.status >= 500;
  }

  // The runtime wording is unverified; the docs show parameter names in backticks.
  private isSetupError(err: TikTokApiError): boolean {
    if (err.code !== SETUP_ERROR_CODE) return false;
    const message = err.message.toLowerCase().replace(/`/g, '');
    return SETUP_ERROR_KEYWORDS.some((keyword) => message.includes(keyword));
  }
}
