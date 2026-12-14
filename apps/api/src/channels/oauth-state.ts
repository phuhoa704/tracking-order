import { Queue } from 'bullmq';
import * as crypto from 'crypto';
import { AuthUser } from '../auth/auth.decorators';

export const OAUTH_STATE_TTL_SECONDS = 600;

// BullMQ types its client as IRedisClient, which omits GETDEL and SET NX; at runtime it is the ioredis client.
interface StateStore {
  set(key: string, value: string, ex: 'EX', seconds: number, nx: 'NX'): Promise<'OK' | null>;
  getdel(key: string): Promise<string | null>;
}

interface StoredState {
  organizationId?: unknown;
  userId?: unknown;
}

async function stateStore(queue: Queue): Promise<StateStore> {
  return (await queue.client) as unknown as StateStore;
}

export function newOAuthState(): string {
  return crypto.randomBytes(32).toString('hex');
}

export async function saveOAuthState(queue: Queue, keyPrefix: string, state: string, user: AuthUser): Promise<void> {
  const value = JSON.stringify({ organizationId: user.organizationId, userId: user.userId });
  const stored = await (await stateStore(queue)).set(
    `${keyPrefix}${state}`,
    value,
    'EX',
    OAUTH_STATE_TTL_SECONDS,
    'NX',
  );
  if (stored !== 'OK') throw new Error('Could not store the authorization state');
}

/** Deletes the state whatever its owner, so it never works twice. */
export async function takeOAuthState(queue: Queue, keyPrefix: string, state: string, user: AuthUser): Promise<boolean> {
  const raw = await (await stateStore(queue)).getdel(`${keyPrefix}${state}`);
  if (!raw) return false;
  let stored: StoredState | null;
  try {
    stored = JSON.parse(raw) as StoredState;
  } catch {
    return false;
  }
  return (
    !!stored &&
    typeof stored === 'object' &&
    stored.organizationId === user.organizationId &&
    stored.userId === user.userId
  );
}
