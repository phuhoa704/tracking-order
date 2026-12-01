'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { X, Plus, Trash2, ShoppingBag } from 'lucide-react';
import { SalesChannel, PaymentMethod, formatVND } from '@oms/shared';
import { CreateOrderPayload, useVnLocations } from '@/hooks';
import { useOmsContext } from '@/components/OmsShell';

interface VariantOption {
  id: string;
  sku: string;
  name: string;
  productName: string;
  sellPrice: number;
  available: number;
}

interface Props {
  variants: VariantOption[];
  onCreateOrder: (payload: CreateOrderPayload) => Promise<any>;
  onClose: () => void;
  onCreated: () => void;
}

export function CreateOrderModal({ variants, onCreateOrder, onClose, onCreated }: Props) {
  const t = useTranslations('createOrder');
  const tCommon = useTranslations('common');
  const tConfirm = useTranslations('confirm');
  const { confirm } = useOmsContext();

  const [channel, setChannel] = useState<SalesChannel>(SalesChannel.FACEBOOK);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>(PaymentMethod.COD);
  const [recipientName, setRecipientName] = useState('');
  const [recipientPhone, setRecipientPhone] = useState('');
  const [shippingAddress, setShippingAddress] = useState('');
  const [provinceCode, setProvinceCode] = useState('');
  const [districtCode, setDistrictCode] = useState('');
  const [wardCode, setWardCode] = useState('');
  const [shippingFee, setShippingFee] = useState(25000);
  const [discountAmount, setDiscountAmount] = useState(0);
  const [carrierCode, setCarrierCode] = useState('GHN');
  const [customerNote, setCustomerNote] = useState('');

  const { provinces, districts, wards } = useVnLocations(provinceCode, districtCode);

  const [lines, setLines] = useState<{ variantId: string; quantity: number }[]>(
    variants[0] ? [{ variantId: variants[0].id, quantity: 1 }] : [],
  );

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const subtotal = lines.reduce((sum, line) => {
    const v = variants.find((x) => x.id === line.variantId);
    return sum + (v ? v.sellPrice * line.quantity : 0);
  }, 0);
  const total = Math.max(0, subtotal + Number(shippingFee || 0) - Number(discountAmount || 0));

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    if (!lines.length) {
      setError(t('needItemError'));
      return;
    }
    setSubmitting(true);
    try {
      await onCreateOrder({
        channel,
        paymentMethod,
        recipientName,
        recipientPhone,
        shippingAddress,
        provinceCode: provinceCode || undefined,
        districtCode: districtCode || undefined,
        wardCode: wardCode || undefined,
        shippingFee: Number(shippingFee || 0),
        discountAmount: Number(discountAmount || 0),
        carrierCode: carrierCode || undefined,
        customerNote: customerNote || undefined,
        items: lines,
      });
      onCreated();
      onClose();
    } catch (err: any) {
      setError(err.message || 'Failed to create order');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 backdrop-blur-xs p-4">
      <div
        role="dialog"
        aria-modal="true"
        className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl bg-surface shadow-2xl border border-border animate-toast-in"
      >
        <div className="sticky top-0 z-10 glass-surface flex items-center justify-between border-b px-6 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary-light text-primary">
              <ShoppingBag className="h-4 w-4" />
            </div>
            <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          </div>
          <button
            onClick={onClose}
            aria-label={tCommon('cancel')}
            className="rounded-lg p-1.5 text-muted hover:bg-slate-100 hover:text-foreground transition-colors"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-5 p-6">
          {error && (
            <div className="rounded-xl bg-red-50 p-3 text-sm text-error border border-red-200">{error}</div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label className="block text-xs font-medium text-secondary mb-1.5">{t('channel')}</label>
              <select
                value={channel}
                onChange={(e) => setChannel(e.target.value as SalesChannel)}
                className="input-field"
              >
                {Object.values(SalesChannel).map((ch) => (
                  <option key={ch} value={ch}>
                    {ch}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-secondary mb-1.5">{t('payment')}</label>
              <select
                value={paymentMethod}
                onChange={(e) => setPaymentMethod(e.target.value as PaymentMethod)}
                className="input-field"
              >
                <option value={PaymentMethod.COD}>{t('cod')}</option>
                <option value={PaymentMethod.BANK_TRANSFER}>{t('bankTransfer')}</option>
                <option value={PaymentMethod.PREPAID}>{t('prepaid')}</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-secondary mb-1.5">{t('carrier')}</label>
              <select
                value={carrierCode}
                onChange={(e) => setCarrierCode(e.target.value)}
                className="input-field"
              >
                <option value="GHN">Giao Hàng Nhanh (GHN)</option>
                <option value="GHTK">Giao Hàng Tiết Kiệm (GHTK)</option>
                <option value="VTP">Viettel Post (VTP)</option>
                <option value="SELF">{t('carrierSelf')}</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-secondary mb-1.5">{t('recipientName')}</label>
              <input
                required
                value={recipientName}
                onChange={(e) => setRecipientName(e.target.value)}
                placeholder="Nguyễn Văn A"
                className="input-field"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-secondary mb-1.5">{t('phone')}</label>
              <input
                required
                value={recipientPhone}
                onChange={(e) => setRecipientPhone(e.target.value)}
                placeholder="0909xxxxxx"
                className="input-field font-mono"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label className="block text-xs font-medium text-secondary mb-1.5">{t('province')}</label>
              <select
                value={provinceCode}
                onChange={(e) => {
                  setProvinceCode(e.target.value);
                  setDistrictCode('');
                  setWardCode('');
                }}
                className="input-field"
              >
                <option value="">{t('selectProvince')}</option>
                {provinces.map((p) => (
                  <option key={p.code} value={p.code}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-secondary mb-1.5">{t('district')}</label>
              <select
                value={districtCode}
                onChange={(e) => {
                  setDistrictCode(e.target.value);
                  setWardCode('');
                }}
                disabled={!provinceCode}
                className="input-field"
              >
                <option value="">{t('selectDistrict')}</option>
                {districts.map((d) => (
                  <option key={d.code} value={d.code}>
                    {d.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-secondary mb-1.5">{t('ward')}</label>
              <select
                value={wardCode}
                onChange={(e) => setWardCode(e.target.value)}
                disabled={!districtCode}
                className="input-field"
              >
                <option value="">{t('selectWard')}</option>
                {wards.map((w) => (
                  <option key={w.code} value={w.code}>
                    {w.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-secondary mb-1.5">{t('street')}</label>
            <input
              required
              value={shippingAddress}
              onChange={(e) => setShippingAddress(e.target.value)}
              placeholder={t('streetPlaceholder')}
              className="input-field"
            />
          </div>

          <div className="rounded-xl border border-border bg-slate-50/60 p-4">
            <div className="flex items-center justify-between mb-3">
              <label className="text-xs font-semibold uppercase tracking-wider text-secondary">{t('items')}</label>
              <button
                type="button"
                onClick={() =>
                  variants[0] && setLines([...lines, { variantId: variants[0].id, quantity: 1 }])
                }
                className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:text-primary-hover"
              >
                <Plus className="h-3.5 w-3.5" /> {t('addItem')}
              </button>
            </div>

            <div className="space-y-2.5">
              {lines.map((line, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <select
                    value={line.variantId}
                    onChange={(e) => {
                      const next = [...lines];
                      next[idx].variantId = e.target.value;
                      setLines(next);
                    }}
                    className="input-field flex-1"
                  >
                    {variants.map((v) => (
                      <option key={v.id} value={v.id}>
                        [{v.sku}] {v.productName} - {v.name} ({formatVND(v.sellPrice)} | {t('avail')}: {v.available})
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    min={1}
                    value={line.quantity}
                    onChange={(e) => {
                      const next = [...lines];
                      next[idx].quantity = Math.max(1, Number(e.target.value));
                      setLines(next);
                    }}
                    className="input-field !w-20 text-center tabular-nums"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      const ok = await confirm({
                        title: tConfirm('removeItemTitle'),
                        description: tConfirm('removeItemDesc'),
                        confirmLabel: tCommon('remove'),
                        variant: 'danger',
                      });
                      if (ok) setLines((prev) => prev.filter((_, i) => i !== idx));
                    }}
                    className="rounded-lg p-2 text-muted hover:bg-red-50 hover:text-error transition-colors"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-secondary mb-1.5">{t('shippingFee')}</label>
              <input
                type="number"
                min={0}
                step={1000}
                value={shippingFee}
                onChange={(e) => setShippingFee(Number(e.target.value))}
                className="input-field tabular-nums"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-secondary mb-1.5">{t('discount')}</label>
              <input
                type="number"
                min={0}
                step={1000}
                value={discountAmount}
                onChange={(e) => setDiscountAmount(Number(e.target.value))}
                className="input-field tabular-nums"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-secondary mb-1.5">{t('note')}</label>
            <input
              value={customerNote}
              onChange={(e) => setCustomerNote(e.target.value)}
              placeholder={t('notePlaceholder')}
              className="input-field"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl bg-primary-light/70 p-4 border border-primary-200/70">
            <div>
              <div className="text-xs font-medium text-secondary">{t('totalAmount')}</div>
              <div className="text-2xl font-semibold tracking-tight text-foreground tabular-nums">
                {formatVND(total)}
              </div>
            </div>
            <div className="flex items-center gap-2.5">
              <button type="button" onClick={onClose} className="btn-secondary px-4 py-2 text-sm">
                {tCommon('cancel')}
              </button>
              <button type="submit" disabled={submitting} className="btn-primary px-5 py-2 text-sm">
                {submitting ? t('creating') : t('submit')}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
