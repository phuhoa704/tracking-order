import { CarrierCode, ShipmentStatus } from '@oms/database';
import { ICarrierAdapter, NormalizedTrackingEvent } from './adapters/carrier-adapter.interface';
import { CARRIER_CODE_MAX_LENGTH, CarrierStatusMap, carrierStatus } from './adapters/carrier-payload';
import { GhnAdapter } from './adapters/ghn.adapter';
import { GhtkAdapter } from './adapters/ghtk.adapter';
import { ViettelPostAdapter } from './adapters/vtp.adapter';

type Row = Record<string, unknown>;

const ghn = new GhnAdapter();
const ghtk = new GhtkAdapter();
const vtp = new ViettelPostAdapter();

const GHN_CODES: Array<[string, ShipmentStatus]> = [
  ['ready_to_pick', ShipmentStatus.CREATED],
  ['picking', ShipmentStatus.PICKING],
  ['picked', ShipmentStatus.PICKED],
  ['storing', ShipmentStatus.IN_TRANSIT],
  ['transporting', ShipmentStatus.IN_TRANSIT],
  ['delivering', ShipmentStatus.DELIVERING],
  ['delivered', ShipmentStatus.DELIVERED],
  ['delivery_fail', ShipmentStatus.DELIVERY_FAILED],
  ['waiting_to_return', ShipmentStatus.RETURNING],
  ['return', ShipmentStatus.RETURNING],
  ['return_transporting', ShipmentStatus.RETURNING],
  ['returned', ShipmentStatus.RETURNED],
  ['cancel', ShipmentStatus.CANCELLED],
];

const GHTK_CODES: Array<[number, ShipmentStatus]> = [
  [1, ShipmentStatus.CREATED],
  [2, ShipmentStatus.PICKING],
  [3, ShipmentStatus.PICKED],
  [4, ShipmentStatus.DELIVERING],
  [5, ShipmentStatus.DELIVERED],
  [6, ShipmentStatus.DELIVERED],
  [9, ShipmentStatus.DELIVERY_FAILED],
  [13, ShipmentStatus.RETURNING],
  [20, ShipmentStatus.RETURNING],
  [21, ShipmentStatus.RETURNED],
  [-1, ShipmentStatus.CANCELLED],
];

const VTP_CODES: Array<[number, ShipmentStatus]> = [
  [100, ShipmentStatus.CREATED],
  [102, ShipmentStatus.PICKING],
  [105, ShipmentStatus.PICKED],
  [200, ShipmentStatus.IN_TRANSIT],
  [500, ShipmentStatus.DELIVERING],
  [501, ShipmentStatus.DELIVERED],
  [503, ShipmentStatus.DELIVERY_FAILED],
  [504, ShipmentStatus.RETURNED],
  [505, ShipmentStatus.RETURNING],
  [107, ShipmentStatus.CANCELLED],
];

interface Carrier {
  name: string;
  adapter: ICarrierAdapter;
  carrier: CarrierCode;
  known: string | number;
  body: (fields: Row) => Row;
  tracking: string;
  status: string;
  description: string;
  location: string;
  time: string;
  defaultLocation: string;
}

const CARRIERS: Carrier[] = [
  {
    name: 'GHN',
    adapter: ghn,
    carrier: CarrierCode.GHN,
    known: 'picked',
    body: (fields) => fields,
    tracking: 'OrderCode',
    status: 'Status',
    description: 'Description',
    location: 'Warehouse',
    time: 'Time',
    defaultLocation: 'Bưu cục GHN',
  },
  {
    name: 'GHTK',
    adapter: ghtk,
    carrier: CarrierCode.GHTK,
    known: 3,
    body: (fields) => fields,
    tracking: 'label_id',
    status: 'status_id',
    description: 'reason',
    location: 'location',
    time: 'action_time',
    defaultLocation: 'Kho GHTK',
  },
  {
    name: 'VTP',
    adapter: vtp,
    carrier: CarrierCode.VTP,
    known: 105,
    body: (fields) => ({ DATA: fields }),
    tracking: 'ORDER_NUMBER',
    status: 'ORDER_STATUS',
    description: 'NOTE',
    location: 'LOCALION_CURRENTLY',
    time: 'ORDER_STATUSDATE',
    defaultLocation: 'Bưu cục Viettel Post',
  },
];

function normalize(c: Carrier, fields: Row): NormalizedTrackingEvent | null {
  return c.adapter.normalizeTrackingWebhook(c.body(fields));
}

function event(c: Carrier, fields: Row): NormalizedTrackingEvent {
  const result = normalize(c, { [c.tracking]: 'TN-1', [c.status]: c.known, ...fields });
  if (!result) throw new Error(`${c.name} ignored a payload with a known status`);
  return result;
}

const WRONG_TYPES: Array<[string, unknown]> = [
  ['an object', { code: 'x' }],
  ['an array', ['picked']],
  ['a boolean', true],
  ['null', null],
];

describe.each(CARRIERS)('$name normalizeTrackingWebhook status', (c) => {
  it.each([
    ['an unknown code', 'no-such-status'],
    ['an unknown number', 987654],
    ['an empty status', ''],
    ['a blank status', '   '],
    ['constructor', 'constructor'],
    ['toString', 'toString'],
    ['__proto__', '__proto__'],
    ['hasOwnProperty', 'hasOwnProperty'],
    ['valueOf', 'valueOf'],
    ['an object', { code: c.known }],
    ['an array', [c.known]],
    ['a boolean', true],
    ['null', null],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('ignores %s', (_label, status) => {
    expect(normalize(c, { [c.tracking]: 'TN-1', [c.status]: status })).toBeNull();
  });

  it('ignores a missing status', () => {
    expect(normalize(c, { [c.tracking]: 'TN-1' })).toBeNull();
  });

  it('ignores a payload that is not a plain object', () => {
    expect(c.adapter.normalizeTrackingWebhook(null)).toBeNull();
    expect(c.adapter.normalizeTrackingWebhook('TN-1')).toBeNull();
    expect(c.adapter.normalizeTrackingWebhook([c.body({ [c.tracking]: 'TN-1', [c.status]: c.known })])).toBeNull();
  });

  it('ignores a payload with a known status and no tracking number', () => {
    expect(normalize(c, { [c.status]: c.known })).toBeNull();
  });
});

describe('status maps', () => {
  it.each(GHN_CODES)('GHN maps %s in any letter case', (code, status) => {
    for (const text of [code, code.toUpperCase(), `${code[0].toUpperCase()}${code.slice(1)}`]) {
      expect(ghn.normalizeTrackingWebhook({ OrderCode: 'G1', Status: text })?.status).toBe(status);
      expect(ghn.normalizeTrackingWebhook({ order_code: 'G1', status: text })?.status).toBe(status);
    }
  });

  it.each(GHTK_CODES)('GHTK maps %s as text and as number', (code, status) => {
    expect(ghtk.normalizeTrackingWebhook({ label_id: 'K1', status_id: code })?.status).toBe(status);
    expect(ghtk.normalizeTrackingWebhook({ label_id: 'K1', status_id: String(code) })?.status).toBe(status);
  });

  it.each(VTP_CODES)('VTP maps %s as text and as number, wrapped or not', (code, status) => {
    expect(vtp.normalizeTrackingWebhook({ DATA: { ORDER_NUMBER: 'V1', ORDER_STATUS: code } })?.status).toBe(status);
    expect(vtp.normalizeTrackingWebhook({ DATA: { ORDER_NUMBER: 'V1', ORDER_STATUS: String(code) } })?.status).toBe(
      status,
    );
    expect(vtp.normalizeTrackingWebhook({ ORDER_NUMBER: 'V1', ORDER_STATUS: code })?.status).toBe(status);
  });

  it('VTP reads the body itself when DATA is not a plain object', () => {
    for (const DATA of ['x', ['y'], null, 5]) {
      const result = vtp.normalizeTrackingWebhook({ DATA, ORDER_NUMBER: 'V1', ORDER_STATUS: 105 });
      expect(result).toMatchObject({ trackingNumber: 'V1', status: ShipmentStatus.PICKED });
    }
  });

  it('trims the status before looking it up', () => {
    expect(ghn.normalizeTrackingWebhook({ OrderCode: 'G1', Status: ' Picked ' })?.status).toBe(ShipmentStatus.PICKED);
    expect(ghtk.normalizeTrackingWebhook({ label_id: 'K1', status_id: ' 3 ' })?.status).toBe(ShipmentStatus.PICKED);
  });
});

describe('field types', () => {
  it.each(WRONG_TYPES)('GHN falls to the next tracking number and status when the first is %s', (_label, value) => {
    const result = ghn.normalizeTrackingWebhook({
      OrderCode: value,
      order_code: value,
      trackingNumber: 'G-3',
      Status: value,
      status: 'delivered',
    });
    expect(result).toMatchObject({ trackingNumber: 'G-3', status: ShipmentStatus.DELIVERED });
  });

  it('GHN ignores a Status longer than 64 characters instead of reading status', () => {
    const Status = `picked${' '.repeat(58)}x`;
    expect(Status).toHaveLength(65);
    expect(ghn.normalizeTrackingWebhook({ OrderCode: 'G1', Status, status: 'delivered' })).toBeNull();
  });

  it.each(WRONG_TYPES)('GHN falls to Reason and location when Description and Warehouse are %s', (_label, value) => {
    const result = ghn.normalizeTrackingWebhook({
      OrderCode: 'G1',
      Status: 'picked',
      Description: value,
      Reason: 'reason text',
      Warehouse: value,
      location: 'hub 2',
    });
    expect(result).toMatchObject({ description: 'reason text', location: 'hub 2' });
  });

  it.each(WRONG_TYPES)('GHTK falls to trackingNumber and status_text when label_id and reason are %s', (_label, value) => {
    const result = ghtk.normalizeTrackingWebhook({
      label_id: value,
      trackingNumber: 'K-2',
      status_id: 5,
      reason: value,
      status_text: 'Đã giao',
    });
    expect(result).toMatchObject({ trackingNumber: 'K-2', status: ShipmentStatus.DELIVERED, description: 'Đã giao' });
  });

  it.each(WRONG_TYPES)('VTP falls to trackingNumber when ORDER_NUMBER is %s', (_label, value) => {
    const result = vtp.normalizeTrackingWebhook({ DATA: { ORDER_NUMBER: value, trackingNumber: 'V-2', ORDER_STATUS: 501 } });
    expect(result).toMatchObject({ trackingNumber: 'V-2', status: ShipmentStatus.DELIVERED });
  });

  it('reads a numeric tracking number as its text', () => {
    expect(ghn.normalizeTrackingWebhook({ OrderCode: 12345, Status: 'picked' })?.trackingNumber).toBe('12345');
  });

  describe.each(CARRIERS)('$name', (c) => {
    it.each(WRONG_TYPES)('ignores a payload whose only tracking number is %s', (_label, value) => {
      expect(normalize(c, { [c.tracking]: value, [c.status]: c.known })).toBeNull();
    });

    it.each(WRONG_TYPES)('uses the default description and location when they are %s', (_label, value) => {
      const result = event(c, { [c.description]: value, [c.location]: value });
      expect(result.location).toBe(c.defaultLocation);
      expect(typeof result.description).toBe('string');
      expect(result.description).toContain(String(c.known));
    });

    it('uses the default description and location when they are blank', () => {
      const result = event(c, { [c.description]: '  ', [c.location]: '' });
      expect(result.location).toBe(c.defaultLocation);
      expect(result.description).toContain(String(c.known));
    });

    it('keeps a numeric description as its text', () => {
      expect(event(c, { [c.description]: 42 }).description).toBe('42');
    });
  });

  it('keeps the default description texts', () => {
    expect(ghn.normalizeTrackingWebhook({ OrderCode: 'G1', Status: 'PICKED' })?.description).toBe('GHN status: picked');
    expect(ghtk.normalizeTrackingWebhook({ label_id: 'K1', status_id: 3 })?.description).toBe('GHTK status #3');
    expect(vtp.normalizeTrackingWebhook({ DATA: { ORDER_NUMBER: 'V1', ORDER_STATUS: 105 } })?.description).toBe(
      'Viettel Post status 105',
    );
  });
});

describe.each(CARRIERS)('$name time', (c) => {
  function receivedBetween(fields: Row) {
    const before = Date.now();
    const result = event(c, fields);
    const after = Date.now();
    expect(Number.isNaN(result.occurredAt.getTime())).toBe(false);
    expect(result.occurredAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(result.occurredAt.getTime()).toBeLessThanOrEqual(after);
  }

  it.each([
    ['missing', undefined],
    ['unparseable text', 'not a date'],
    ['blank text', '   '],
    ['an object', { at: '2026-01-01' }],
    ['an array', ['2026-01-01']],
    ['a boolean', true],
    ['null', null],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a date before 1970', '1969-12-31T23:59:59.999Z'],
    ['a date after 9999', '+010000-01-01T00:00:00.000Z'],
    ['a number before 1970', -1],
    ['a number after 9999', 8.64e15],
  ])('uses the receipt time when it is %s', (_label, value) => {
    receivedBetween(value === undefined ? {} : { [c.time]: value });
  });

  it('reads a valid date text', () => {
    expect(event(c, { [c.time]: '2026-03-04T05:06:07.000Z' }).occurredAt.toISOString()).toBe('2026-03-04T05:06:07.000Z');
  });

  it('reads a number as milliseconds', () => {
    const ms = Date.UTC(2026, 2, 4, 5, 6, 7);
    expect(event(c, { [c.time]: ms }).occurredAt.getTime()).toBe(ms);
  });

  it('accepts the bounds 1970 and 9999', () => {
    expect(event(c, { [c.time]: '1970-01-01T00:00:00.000Z' }).occurredAt.toISOString()).toBe('1970-01-01T00:00:00.000Z');
    expect(event(c, { [c.time]: '9999-12-31T23:59:59.999Z' }).occurredAt.toISOString()).toBe('9999-12-31T23:59:59.999Z');
  });
});

describe.each(CARRIERS)('$name one-line values', (c) => {
  it('flattens control characters in tracking number, description and location', () => {
    const result = event(c, {
      [c.tracking]: '\tTN\r\n\u0000-1\u2028',
      [c.description]: 'line one\n\n line two\u0085',
      [c.location]: '\u001bhub\u007f3 ',
    });
    expect(result.trackingNumber).toBe('TN -1');
    expect(result.description).toBe('line one  line two');
    expect(result.location).toBe('hub 3');
  });

  it('flattens control characters in the status before looking it up', () => {
    const known = String(c.known);
    const result = normalize(c, { [c.tracking]: 'TN-1', [c.status]: `\n${known}\r\n` });
    expect(result?.trackingNumber).toBe('TN-1');
    expect(result?.status).toBe(ShipmentStatus.PICKED);
  });

  it('maps a known code followed by 70 spaces', () => {
    const result = normalize(c, { [c.tracking]: 'TN-1', [c.status]: `${String(c.known)}${' '.repeat(70)}` });
    expect(result?.status).toBe(ShipmentStatus.PICKED);
  });

  it('ignores a tracking number made only of control characters', () => {
    expect(normalize(c, { [c.tracking]: '\r\n\t', [c.status]: c.known })).toBeNull();
  });
});

describe.each(CARRIERS)('$name text caps', (c) => {
  it('cuts a tracking number longer than 64 characters to its first 64', () => {
    const long = `${'T'.repeat(64)}X`;
    expect(event(c, { [c.tracking]: long }).trackingNumber).toBe('T'.repeat(64));
  });

  it('keeps a tracking number of exactly 64 characters whole', () => {
    const exact = `${'T'.repeat(63)}Z`;
    expect(event(c, { [c.tracking]: exact }).trackingNumber).toBe(exact);
  });

  it('ignores a status longer than 64 characters even when it starts with a known code', () => {
    const known = String(c.known);
    const status = `${known}${'x'.repeat(65 - known.length)}`;
    expect(status).toHaveLength(65);
    expect(normalize(c, { [c.tracking]: 'TN-1', [c.status]: status })).toBeNull();
  });

  it('ignores a known code followed by spaces past 64 characters', () => {
    const codes = c.name === 'GHN' ? ['picked', 'PICKED'] : [String(c.known)];
    for (const known of codes) {
      const status = `${known}${' '.repeat(64 - known.length)}x`;
      expect(status).toHaveLength(65);
      expect(normalize(c, { [c.tracking]: 'TN-1', [c.status]: status })).toBeNull();
    }
  });

  it('cuts a description and location longer than 500 characters to their first 500', () => {
    const result = event(c, {
      [c.description]: `${'d'.repeat(500)}X`,
      [c.location]: `${'l'.repeat(500)}X`,
    });
    expect(result.description).toBe('d'.repeat(500));
    expect(result.location).toBe('l'.repeat(500));
  });

  it('keeps a description and location of exactly 500 characters whole', () => {
    const description = `${'d'.repeat(499)}Z`;
    const location = `${'l'.repeat(499)}Z`;
    const result = event(c, { [c.description]: description, [c.location]: location });
    expect(result.description).toBe(description);
    expect(result.location).toBe(location);
  });

  it('never splits a character made of two UTF-16 units at the cut', () => {
    const result = event(c, { [c.tracking]: `${'a'.repeat(63)}😀b` });
    expect(result.trackingNumber).toBe(`${'a'.repeat(63)}😀`);
  });

  it('leaves no space at the cut end', () => {
    expect(event(c, { [c.tracking]: `${'a'.repeat(63)} b` }).trackingNumber).toBe('a'.repeat(63));
  });

  it('flattens control characters before cutting a long description', () => {
    const raw = 'abcdefghi\r\n'.repeat(60);
    expect(raw.length).toBeGreaterThanOrEqual(600);
    expect(event(c, { [c.description]: raw }).description).toBe('abcdefghi '.repeat(50).trimEnd());
  });
});

describe('carrierStatus', () => {
  const exact = 'k'.repeat(CARRIER_CODE_MAX_LENGTH);
  const withEmoji = `${'e'.repeat(CARRIER_CODE_MAX_LENGTH - 1)}😀`;
  const map: CarrierStatusMap = {
    [exact]: ShipmentStatus.PICKED,
    [withEmoji]: ShipmentStatus.DELIVERED,
  };

  it('returns the status of a key of exactly 64 code points', () => {
    expect(carrierStatus(map, exact)).toBe(ShipmentStatus.PICKED);
  });

  it('returns the status of a 64-code-point key holding a character made of two UTF-16 units', () => {
    expect(withEmoji).toHaveLength(CARRIER_CODE_MAX_LENGTH + 1);
    expect(carrierStatus(map, withEmoji)).toBe(ShipmentStatus.DELIVERED);
  });

  it('returns null for 65 code points whose first 64 are a key', () => {
    expect(carrierStatus(map, `${exact}x`)).toBeNull();
    expect(carrierStatus(map, `${withEmoji}x`)).toBeNull();
  });
});
