import { CarrierCode, ShipmentStatus } from '@oms/database';

export interface FeeEstimateInput {
  fromProvinceCode?: string | null;
  toProvinceCode?: string | null;
  toDistrictGhnId?: number | null;
  toProvinceName?: string | null;
  weightGrams: number;
  codAmount: number;
}

export interface FeeEstimateResult {
  carrier: CarrierCode;
  serviceName: string;
  feeVnd: number;
  estimatedDays: string;
  mode: 'LIVE' | 'SANDBOX';
}

export interface CreateWaybillInput {
  orderCode: string;
  recipientName: string;
  recipientPhone: string;
  shippingAddress: string;
  provinceName?: string | null;
  districtName?: string | null;
  wardName?: string | null;
  toDistrictGhnId?: number | null;
  weightGrams: number;
  codAmount: number;
  note?: string | null;
  items: { name: string; quantity: number; price: number }[];
}

export interface CreateWaybillResult {
  carrier: CarrierCode;
  trackingNumber: string;
  shippingFee: number;
  serviceName: string;
  labelUrl?: string;
  rawResponse: Record<string, any>;
}

export interface NormalizedTrackingEvent {
  carrier: CarrierCode;
  trackingNumber: string;
  status: ShipmentStatus;
  description: string;
  location?: string;
  occurredAt: Date;
}

export interface ICarrierAdapter {
  readonly carrier: CarrierCode;
  estimateFee(input: FeeEstimateInput, apiToken?: string, isSandbox?: boolean): Promise<FeeEstimateResult>;
  createWaybill(
    input: CreateWaybillInput,
    apiToken?: string,
    shopId?: string | null,
    isSandbox?: boolean,
  ): Promise<CreateWaybillResult>;
  /** Returns null when the payload names no tracking number or its status is not in the carrier's map. */
  normalizeTrackingWebhook(payload: unknown): NormalizedTrackingEvent | null;
}
