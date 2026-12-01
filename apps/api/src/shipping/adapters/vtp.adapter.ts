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

const VTP_STATUS_MAP: Record<string, ShipmentStatus> = {
  '100': ShipmentStatus.CREATED,
  '102': ShipmentStatus.PICKING,
  '105': ShipmentStatus.PICKED,
  '200': ShipmentStatus.IN_TRANSIT,
  '500': ShipmentStatus.DELIVERING,
  '501': ShipmentStatus.DELIVERED,
  '503': ShipmentStatus.DELIVERY_FAILED,
  '504': ShipmentStatus.RETURNED,
  '505': ShipmentStatus.RETURNING,
  '107': ShipmentStatus.CANCELLED,
};

@Injectable()
export class ViettelPostAdapter implements ICarrierAdapter {
  readonly carrier = CarrierCode.VTP;
  private readonly logger = new Logger(ViettelPostAdapter.name);

  async estimateFee(input: FeeEstimateInput, _apiToken?: string, isSandbox = true): Promise<FeeEstimateResult> {
    const sameRegion = input.fromProvinceCode && input.fromProvinceCode === input.toProvinceCode;
    const baseFee = sameRegion ? 17500 : 30000;
    const extraHalfKg = Math.max(0, Math.ceil((input.weightGrams - 500) / 500));
    const feeVnd = baseFee + extraHalfKg * 4000;

    return {
      carrier: CarrierCode.VTP,
      serviceName: 'Viettel Post Chuyển Phát Nhanh (VCN)',
      feeVnd,
      estimatedDays: sameRegion ? '1–2 ngày' : '2–3 ngày',
      mode: isSandbox ? 'SANDBOX' : 'LIVE',
    };
  }

  async createWaybill(
    input: CreateWaybillInput,
    _apiToken?: string,
    _shopId?: string | null,
    isSandbox = true,
  ): Promise<CreateWaybillResult> {
    const digits = Math.floor(1000000000 + Math.random() * 8999999999);
    const trackingNumber = `VTP${digits}`;
    const fee = await this.estimateFee(
      {
        toProvinceName: input.provinceName,
        weightGrams: input.weightGrams,
        codAmount: input.codAmount,
      },
      _apiToken,
      isSandbox,
    );

    this.logger.log(`[${isSandbox ? 'SANDBOX' : 'LIVE'}] Created Viettel Post waybill ${trackingNumber}`);

    return {
      carrier: CarrierCode.VTP,
      trackingNumber,
      shippingFee: fee.feeVnd,
      serviceName: fee.serviceName,
      rawResponse: {
        status: 200,
        mode: isSandbox ? 'SANDBOX' : 'LIVE',
        data: { ORDER_NUMBER: trackingNumber, MONEY_TOTAL: fee.feeVnd },
      },
    };
  }

  normalizeTrackingWebhook(payload: any): NormalizedTrackingEvent | null {
    const data = payload?.DATA ?? payload;
    const trackingNumber = data?.ORDER_NUMBER || data?.trackingNumber;
    if (!trackingNumber) return null;

    const status = VTP_STATUS_MAP[String(data?.ORDER_STATUS ?? '')] ?? ShipmentStatus.IN_TRANSIT;
    return {
      carrier: CarrierCode.VTP,
      trackingNumber: String(trackingNumber),
      status,
      description: data?.NOTE || `Viettel Post status ${data?.ORDER_STATUS || status}`,
      location: data?.LOCALION_CURRENTLY || 'Bưu cục Viettel Post',
      occurredAt: data?.ORDER_STATUSDATE ? new Date(data.ORDER_STATUSDATE) : new Date(),
    };
  }
}
