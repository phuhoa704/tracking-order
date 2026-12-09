import { createHash, randomBytes } from 'crypto';
import type { CarrierCode } from '@oms/database';

export function hashWebhookSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export function createWebhookSecret(): { secret: string; hash: string } {
  const secret = randomBytes(32).toString('base64url');
  return { secret, hash: hashWebhookSecret(secret) };
}

export function webhookPath(carrier: CarrierCode, secret: string): string {
  return `/webhooks/${carrier.toLowerCase()}?token=${secret}`;
}

const WEBHOOK_SECRET_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export function isWebhookSecret(value: unknown): value is string {
  return typeof value === 'string' && WEBHOOK_SECRET_SHAPE.test(value);
}
