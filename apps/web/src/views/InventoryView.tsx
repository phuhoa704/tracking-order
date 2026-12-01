'use client';

import { useTranslations } from 'next-intl';
import { Minus, Plus } from 'lucide-react';
import { formatVND } from '@oms/shared';
import { useOmsContext } from '@/components/OmsShell';

export function InventoryView() {
  const t = useTranslations('inventory');
  const { oms } = useOmsContext();
  const { products, busyId, adjustStock: onAdjustStock } = oms;

  return (
    <div className="card-surface overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-muted border-b border-border">
            <tr>
              <th className="px-5 py-3">{t('sku')}</th>
              <th className="px-5 py-3">{t('product')}</th>
              <th className="px-5 py-3 text-right">{t('sellPrice')}</th>
              <th className="px-5 py-3 text-right">{t('onHand')}</th>
              <th className="px-5 py-3 text-right">{t('reserved')}</th>
              <th className="px-5 py-3 text-right">{t('available')}</th>
              <th className="px-5 py-3 text-right">{t('quickAdjust')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/70">
            {products.flatMap((p) =>
              p.variants.map((v: any) => {
                const lowStock = v.available <= 10;
                return (
                  <tr key={v.id} className="hover:bg-slate-50/70 transition-colors">
                    <td className="px-5 py-4">
                      <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-xs font-semibold text-foreground">
                        {v.sku}
                      </span>
                    </td>
                    <td className="px-5 py-4">
                      <div className="font-medium text-foreground">{p.name}</div>
                      <div className="text-xs text-muted mt-0.5">{v.name}</div>
                    </td>
                    <td className="px-5 py-4 text-right font-medium tabular-nums text-foreground">
                      {formatVND(v.sellPrice)}
                    </td>
                    <td className="px-5 py-4 text-right font-semibold tabular-nums text-foreground">
                      {v.onHand}
                    </td>
                    <td className="px-5 py-4 text-right tabular-nums text-warning font-medium">
                      {v.reserved}
                    </td>
                    <td className="px-5 py-4 text-right">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold tabular-nums border ${
                          lowStock
                            ? 'bg-amber-50 text-amber-700 border-amber-200'
                            : 'bg-emerald-50 text-success border-emerald-200'
                        }`}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${lowStock ? 'bg-warning' : 'bg-success'}`} />
                        {v.available}
                      </span>
                    </td>
                    <td className="px-5 py-4 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          disabled={busyId === v.id}
                          onClick={() => onAdjustStock(v.id, -5)}
                          className="btn-secondary px-2 py-1 text-xs tabular-nums"
                        >
                          <Minus className="h-3 w-3 text-secondary" /> 5
                        </button>
                        <button
                          disabled={busyId === v.id}
                          onClick={() => onAdjustStock(v.id, 10)}
                          className="inline-flex items-center gap-0.5 rounded-lg border border-primary-200 bg-primary-light px-2.5 py-1 text-xs font-medium text-primary-active hover:bg-primary hover:text-white transition-colors tabular-nums"
                        >
                          <Plus className="h-3 w-3" /> 10
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              }),
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
