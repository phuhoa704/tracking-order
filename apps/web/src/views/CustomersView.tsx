'use client';

import { useTranslations } from 'next-intl';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { useOmsContext } from '@/components/OmsShell';

export function CustomersView() {
  const t = useTranslations('customers');
  const { oms } = useOmsContext();
  const { customers } = oms;

  return (
    <div className="card-surface overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-muted border-b border-border">
            <tr>
              <th className="px-5 py-3">{t('customer')}</th>
              <th className="px-5 py-3">{t('phone')}</th>
              <th className="px-5 py-3 text-right">{t('totalOrders')}</th>
              <th className="px-5 py-3 text-right">{t('returned')}</th>
              <th className="px-5 py-3">{t('riskStatus')}</th>
              <th className="px-5 py-3">{t('note')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/70">
            {customers.map((c) => {
              const initials = (c.fullName || 'C')
                .split(' ')
                .map((w: string) => w[0])
                .join('')
                .slice(0, 2)
                .toUpperCase();

              return (
                <tr key={c.id} className="hover:bg-slate-50/70 transition-colors">
                  <td className="px-5 py-4">
                    <div className="flex items-center gap-2.5">
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary-light text-xs font-semibold text-primary">
                        {initials}
                      </div>
                      <span className="font-medium text-foreground">{c.fullName}</span>
                    </div>
                  </td>
                  <td className="px-5 py-4 font-mono text-xs text-secondary">{c.phone}</td>
                  <td className="px-5 py-4 text-right font-medium tabular-nums text-foreground">
                    {c.totalOrders}
                  </td>
                  <td className="px-5 py-4 text-right tabular-nums text-error font-medium">
                    {c.returnedOrders}
                  </td>
                  <td className="px-5 py-4">
                    {c.riskFlag ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-red-50 px-2.5 py-0.5 text-xs font-medium text-error border border-red-200">
                        <AlertTriangle className="h-3 w-3" /> {t('highRisk')}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-success border border-emerald-200">
                        <CheckCircle2 className="h-3 w-3" /> {t('normal')}
                      </span>
                    )}
                  </td>
                  <td className="px-5 py-4 text-xs text-muted">{c.note || '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
