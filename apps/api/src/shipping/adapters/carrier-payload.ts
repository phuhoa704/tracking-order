import { ShipmentStatus } from '@oms/database';
import { oneLine } from '../../channels/adapters/shopee-values';

const MIN_YEAR = 1970;
const MAX_YEAR = 9999;

export const CARRIER_CODE_MAX_LENGTH = 64;
export const CARRIER_TEXT_MAX_LENGTH = 500;

export type CarrierStatusMap = Readonly<Record<string, ShipmentStatus>>;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cut(text: string, maxLength: number): string {
  // Code points, so a character made of two UTF-16 units is never split.
  return Array.from(text).slice(0, maxLength).join('').trim();
}

function lineText(value: unknown): string {
  if (typeof value === 'string') return oneLine(value.trim());
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

export function carrierText(value: unknown, maxLength: number): string {
  return cut(lineText(value), maxLength);
}

export function firstCarrierText(maxLength: number, ...values: unknown[]): string {
  for (const value of values) {
    const text = carrierText(value, maxLength);
    if (text) return text;
  }
  return '';
}

// Never cut: a long status cut to 64 and trimmed could turn into a known code.
export function firstCarrierCode(...values: unknown[]): string {
  for (const value of values) {
    const code = lineText(value);
    if (code) return code;
  }
  return '';
}

export function carrierStatus(map: CarrierStatusMap, code: string): ShipmentStatus | null {
  if (!code || Array.from(code).length > CARRIER_CODE_MAX_LENGTH) return null;
  return Object.hasOwn(map, code) ? map[code] : null;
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
