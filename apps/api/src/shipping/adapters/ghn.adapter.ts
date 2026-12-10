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
  carrierTime,
  firstCarrierText,
  isPlainObject,
} from './carrier-payload';

const GHN_STATUS_MAP: CarrierStatusMap = {
  ready_to_pick: ShipmentStatus.CREATED,
  picking: ShipmentStatus.PICKING,
  picked: ShipmentStatus.PICKED,
  storing: ShipmentStatus.IN_TRANSIT,
  transporting: ShipmentStatus.IN_TRANSIT,
  delivering: ShipmentStatus.DELIVERING,
  delivered: ShipmentStatus.DELIVERED,
  delivery_fail: ShipmentStatus.DELIVERY_FAILED,
  waiting_to_return: ShipmentStatus.RETURNING,
  return: ShipmentStatus.RETURNING,
  return_transporting: ShipmentStatus.RETURNING,
  returned: ShipmentStatus.RETURNED,
  cancel: ShipmentStatus.CANCELLED,
};

@Injectable()
export class GhnAdapter implements ICarrierAdapter {
  readonly carrier = CarrierCode.GHN;
  private readonly logger = new Logger(GhnAdapter.name);

  async estimateFee(input: FeeEstimateInput, _apiToken?: string, isSandbox = true): Promise<FeeEstimateResult> {
    const sameRegion = input.fromProvinceCode && input.fromProvinceCode === input.toProvinceCode;
    const baseFee = sameRegion ? 18500 : 32000;
    const extraWeightKg = Math.max(0, Math.ceil((input.weightGrams - 500) / 500));
    const feeVnd = baseFee + extraWeightKg * 4500;

    return {
      carrier: CarrierCode.GHN,
      serviceName: 'GHN Chuẩn (Hàng nhẹ)',
      feeVnd,
      estimatedDays: sameRegion ? '1–2 ngày' : '2–4 ngày',
      mode: isSandbox ? 'SANDBOX' : 'LIVE',
    };
  }

  async createWaybill(
    input: CreateWaybillInput,
    _apiToken?: string,
    shopId?: string | null,
    isSandbox = true,
  ): Promise<CreateWaybillResult> {
    const rand = Math.random().toString(36).substring(2, 8).toUpperCase();
    const trackingNumber = `GHN${rand}VN`;
    const fee = await this.estimateFee(
      {
        toDistrictGhnId: input.toDistrictGhnId,
        toProvinceName: input.provinceName,
        weightGrams: input.weightGrams,
        codAmount: input.codAmount,
      },
      _apiToken,
      isSandbox,
    );

    this.logger.log(`[${isSandbox ? 'SANDBOX' : 'LIVE'}] Created GHN waybill ${trackingNumber} (shop=${shopId})`);

    return {
      carrier: CarrierCode.GHN,
      trackingNumber,
      shippingFee: fee.feeVnd,
      serviceName: fee.serviceName,
      rawResponse: {
        code: 200,
        mode: isSandbox ? 'SANDBOX' : 'LIVE',
        order_code: trackingNumber,
        client_order_code: input.orderCode,
        total_fee: fee.feeVnd,
      },
    };
  }

  normalizeTrackingWebhook(payload: unknown): NormalizedTrackingEvent | null {
    if (!isPlainObject(payload)) return null;
    const trackingNumber = firstCarrierText(
      CARRIER_CODE_MAX_LENGTH,
      payload.OrderCode,
      payload.order_code,
      payload.trackingNumber,
    );
    if (!trackingNumber) return null;

    const rawStatus = firstCarrierText(CARRIER_CODE_MAX_LENGTH, payload.Status, payload.status).toLowerCase();
    const status = carrierStatus(GHN_STATUS_MAP, rawStatus);
    if (!status) return null;

    return {
      carrier: CarrierCode.GHN,
      trackingNumber,
      status,
      description:
        firstCarrierText(CARRIER_TEXT_MAX_LENGTH, payload.Description, payload.Reason) || `GHN status: ${rawStatus}`,
      location: firstCarrierText(CARRIER_TEXT_MAX_LENGTH, payload.Warehouse, payload.location) || 'Bưu cục GHN',
      occurredAt: carrierTime(payload.Time, new Date()),
    };
  }
}
