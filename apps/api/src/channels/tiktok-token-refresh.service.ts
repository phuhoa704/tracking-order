import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { ConnectionStatus, SalesChannel, SyncJobStatus } from '@oms/database';
import { PrismaService } from '../prisma/prisma.module';
import { CryptoService } from './crypto.service';
import { TikTokShopAdapter } from './adapters/tiktok.adapter';
import { TIKTOK_TEMPORARY_CODES, TikTokApiError, isTikTokSetupError } from './adapters/tiktok-client';
import { CHANNEL_SYNC_QUEUE } from './channel-sync.service';

export const TIKTOK_TOKEN_REFRESH_SCHEDULER = 'tiktok-token-refresh';
export const TIKTOK_TOKEN_REFRESH_JOB = 'refresh-tiktok-tokens';

// Access tokens carry an absolute expiry, 7 days ahead by default, and are refreshed before it:
// https://partner.tiktokshop.com/docv2/page/678e3a3292b0f40314a92d75
// Hourly runs over a 24-hour window give 24 tries before expiry.
const REFRESH_EVERY_MS = 60 * 60 * 1000;
const REFRESH_WINDOW_MS = 24 * 60 * 60 * 1000;

export const TIKTOK_TOKEN_REFRESH_FAILED_SUMMARY = 'TikTok Shop token refresh failed';
export const TIKTOK_AUTHORIZATION_ENDED_SUMMARY = 'TikTok Shop authorization ended';

// The first upcoming authorization expiration webhook arrives 30 days before the end:
// https://partner.tiktokshop.com/docv2/page/6509579c0fcef602bf11312c
export const TIKTOK_AUTHORIZATION_WARNING_MS = 30 * 24 * 60 * 60 * 1000;

export function tiktokAuthorizationEndWarningOf(
  connection: {
    channel: SalesChannel;
    isSandbox: boolean;
    status: ConnectionStatus;
    refreshTokenExpiresAt: Date | null;
  },
  now = new Date(),
): Date | null {
  const end = connection.refreshTokenExpiresAt;
  if (
    connection.channel !== SalesChannel.TIKTOK_SHOP ||
    connection.isSandbox ||
    connection.status !== ConnectionStatus.CONNECTED ||
    !end
  ) {
    return null;
  }
  return end.getTime() <= now.getTime() + TIKTOK_AUTHORIZATION_WARNING_MS ? end : null;
}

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

    const ended = await this.expireEndedAuthorizations();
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
      if (ended.has(connection.id)) continue;
      await this.refreshOne(connection);
    }
  }

  // The shop keeps its tokens, as after a refused refresh; a reconnect, deauthorization or new end written after the read
  // matches no row and wins.
  private async expireEndedAuthorizations(): Promise<Set<string>> {
    const now = new Date();
    const rows = await this.prisma.channelConnection.findMany({
      where: {
        channel: SalesChannel.TIKTOK_SHOP,
        isSandbox: false,
        status: ConnectionStatus.CONNECTED,
        refreshTokenExpiresAt: { lte: now },
      },
      select: { id: true, organizationId: true, refreshTokenEnc: true, refreshTokenExpiresAt: true },
    });

    const ids = new Set<string>();
    for (const row of rows) {
      ids.add(row.id);
      const end = row.refreshTokenExpiresAt;
      if (!end) continue;
      try {
        const { count } = await this.prisma.channelConnection.updateMany({
          where: {
            id: row.id,
            status: ConnectionStatus.CONNECTED,
            refreshTokenEnc: row.refreshTokenEnc,
            refreshTokenExpiresAt: end,
          },
          data: { status: ConnectionStatus.EXPIRED },
        });
        if (count === 0) continue;
        await this.prisma.syncJobLog.create({
          data: {
            organizationId: row.organizationId,
            channelConnectionId: row.id,
            jobType: 'REFRESH_TOKEN',
            status: SyncJobStatus.FAILED,
            summary: TIKTOK_AUTHORIZATION_ENDED_SUMMARY,
            errorMessage: `TikTok Shop authorization ended on ${end.toISOString()}`,
            startedAt: now,
            finishedAt: new Date(),
          },
        });
        this.logger.warn(`TikTok Shop authorization of connection ${row.id} ended`);
      } catch (err) {
        const name = err instanceof Error ? err.name : 'UnknownError';
        this.logger.error(`Expiring the TikTok Shop authorization of connection ${row.id} failed: ${name}`);
      }
    }
    return ids;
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
          refreshTokenExpiresAt: tokens.refreshExpiresAt ?? null,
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

    if (isTikTokSetupError(err)) {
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
    if (TIKTOK_TEMPORARY_CODES.includes(err.code)) return true;
    if (err.status === undefined) return err.code !== 'invalid_response';
    return err.status === 429 || err.status >= 500;
  }
}
