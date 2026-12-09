import { ShipmentStatus } from '@oms/database';
import { oneLine } from '../../channels/adapters/shopee-values';

const MIN_YEAR = 1970;
const MAX_YEAR = 9999;

export type CarrierStatusMap = Readonly<Record<string, ShipmentStatus>>;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function carrierText(value: unknown): string {
  if (typeof value === 'string') return oneLine(value.trim());
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

export function firstCarrierText(...values: unknown[]): string {
  for (const value of values) {
    const text = carrierText(value);
    if (text) return text;
  }
  return '';
}

export function carrierStatus(map: CarrierStatusMap, code: string): ShipmentStatus | null {
  return code && Object.hasOwn(map, code) ? map[code] : null;
}

export function carrierTime(value: unknown, receivedAt: Date): Date {
  let date: Date;
  if (typeof value === 'number' && Number.isFinite(value)) date = new Date(value);
  else if (typeof value === 'string' && value.trim()) date = new Date(value.trim());
  else return receivedAt;
  if (Number.isNaN(date.getTime())) return receivedAt;
  const year = date.getUTCFullYear();
  return year >= MIN_YEAR && year <= MAX_YEAR ? date : receivedAt;
}
