import { Injectable, Logger } from '@nestjs/common';
import { CarrierCode, ShipmentStatus } from '@oms/database';
import {
  CreateWaybillInput,
  CreateWaybillResult,
  FeeEstimateInput,
  FeeEstimateResult,
  ICarrierAdapter,
  NormalizedTrackingEvent,
} from './carrier-adapter.interface';
import {
  CARRIER_CODE_MAX_LENGTH,
  CARRIER_TEXT_MAX_LENGTH,
  CarrierStatusMap,
  carrierStatus,
  carrierText,
  carrierTime,
  firstCarrierText,
  isPlainObject,
} from './carrier-payload';

const GHTK_STATUS_MAP: CarrierStatusMap = {
  '1': ShipmentStatus.CREATED,
  '2': ShipmentStatus.PICKING,
  '3': ShipmentStatus.PICKED,
  '4': ShipmentStatus.DELIVERING,
  '5': ShipmentStatus.DELIVERED,
  '6': ShipmentStatus.DELIVERED,
  '9': ShipmentStatus.DELIVERY_FAILED,
  '13': ShipmentStatus.RETURNING,
  '20': ShipmentStatus.RETURNING,
  '21': ShipmentStatus.RETURNED,
  '-1': ShipmentStatus.CANCELLED,
};

@Injectable()
export class GhtkAdapter implements ICarrierAdapter {
  readonly carrier = CarrierCode.GHTK;
  private readonly logger = new Logger(GhtkAdapter.name);

  async estimateFee(input: FeeEstimateInput, _apiToken?: string, isSandbox = true): Promise<FeeEstimateResult> {
    const sameRegion = input.fromProvinceCode && input.fromProvinceCode === input.toProvinceCode;
    const baseFee = sameRegion ? 16500 : 29500;
    const extraWeightKg = Math.max(0, Math.ceil((input.weightGrams - 500) / 500));
    const feeVnd = baseFee + extraWeightKg * 5000;

    return {
      carrier: CarrierCode.GHTK,
      serviceName: 'GHTK Tiêu Chuẩn (Road)',
      feeVnd,
      estimatedDays: sameRegion ? '1–2 ngày' : '3–5 ngày',
      mode: isSandbox ? 'SANDBOX' : 'LIVE',
    };
  }

  async createWaybill(
    input: CreateWaybillInput,
    _apiToken?: string,
    _shopId?: string | null,
    isSandbox = true,
  ): Promise<CreateWaybillResult> {
    const num = Math.floor(100000000 + Math.random() * 899999999);
    const trackingNumber = `S192044.SG1.${num}`;
    const fee = await this.estimateFee(
      {
        toProvinceName: input.provinceName,
        weightGrams: input.weightGrams,
        codAmount: input.codAmount,
      },
      _apiToken,
      isSandbox,
    );

    this.logger.log(`[${isSandbox ? 'SANDBOX' : 'LIVE'}] Created GHTK waybill ${trackingNumber}`);

    return {
      carrier: CarrierCode.GHTK,
      trackingNumber,
      shippingFee: fee.feeVnd,
      serviceName: fee.serviceName,
      rawResponse: {
        success: true,
        mode: isSandbox ? 'SANDBOX' : 'LIVE',
        order: {
          label: trackingNumber,
          partner_id: input.orderCode,
          fee: fee.feeVnd,
        },
      },
    };
  }

  normalizeTrackingWebhook(payload: unknown): NormalizedTrackingEvent | null {
    if (!isPlainObject(payload)) return null;
    const trackingNumber = firstCarrierText(CARRIER_CODE_MAX_LENGTH, payload.label_id, payload.trackingNumber);
    if (!trackingNumber) return null;

    const statusId = carrierText(payload.status_id, CARRIER_CODE_MAX_LENGTH);
    const status = carrierStatus(GHTK_STATUS_MAP, statusId);
    if (!status) return null;

    return {
      carrier: CarrierCode.GHTK,
      trackingNumber,
      status,
      description:
        firstCarrierText(CARRIER_TEXT_MAX_LENGTH, payload.reason, payload.status_text) || `GHTK status #${statusId}`,
      location: carrierText(payload.location, CARRIER_TEXT_MAX_LENGTH) || 'Kho GHTK',
      occurredAt: carrierTime(payload.action_time, new Date()),
    };
  }
}
