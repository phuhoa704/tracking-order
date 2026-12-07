const CONTROL_RUN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
const NUMERIC_TEXT = /^\s*-?\d+(\.\d+)?\s*$/;

export function oneLine(value: string): string {
  return value.replace(CONTROL_RUN, ' ').trim();
}

export function shopeeText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

export function shopeeId(value: unknown): string {
  return oneLine(shopeeText(value));
}

export function shopeeNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && NUMERIC_TEXT.test(value)) return Number(value);
  return null;
}
