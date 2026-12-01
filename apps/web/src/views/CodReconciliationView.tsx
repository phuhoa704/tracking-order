'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import {
  FileSpreadsheet,
  Upload,
  CheckCircle2,
  AlertTriangle,
  Sparkles,
  Wallet,
} from 'lucide-react';
import { formatVND, formatVNDateTime } from '@oms/shared';
import { useOmsContext } from '@/components/OmsShell';

export function CodReconciliationView() {
  const t = useTranslations('cod');
  const tConfirm = useTranslations('confirm');
  const { finance, confirm } = useOmsContext();
  const {
    analytics,
    reconciliations,
    busy,
    importCsv: onImportCsv,
    generateSample: onGenerateSample,
    settleBatch: onSettleBatch,
  } = finance;

  const [carrier, setCarrier] = useState<'GHN' | 'GHTK'>('GHN');
  const [csvText, setCsvText] = useState('');
  const [fileName, setFileName] = useState('');

  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileName(file.name);
    const text = await file.text();
    setCsvText(text);
  }

  async function handleImport(e: React.FormEvent) {
    e.preventDefault();
    if (!csvText.trim()) return;
    const ok = await onImportCsv(carrier, csvText, fileName || undefined);
    if (ok) {
      setCsvText('');
      setFileName('');
    }
  }

  const codSummary = analytics?.codSummary;

  return (
    <div className="space-y-6">
      {/* COD Finance KPI Row */}
      {codSummary && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="card-surface card-interactive p-5">
            <div className="text-[13px] font-medium text-secondary">{t('pendingCod')}</div>
            <div className="mt-2 text-[28px] font-semibold tracking-tight tabular-nums text-warning leading-none">
              {formatVND(codSummary.pendingCodVnd)}
            </div>
            <div className="text-xs text-muted mt-2 tabular-nums">
              {codSummary.pendingOrderCount} {t('pendingCount')}
            </div>
          </div>
          <div className="card-surface card-interactive p-5">
            <div className="text-[13px] font-medium text-secondary">{t('settledCod')}</div>
            <div className="mt-2 text-[28px] font-semibold tracking-tight tabular-nums text-success leading-none">
              {formatVND(codSummary.settledCodVnd)}
            </div>
            <div className="text-xs text-muted mt-2 tabular-nums">
              {codSummary.settledOrderCount} {t('settledCount')}
            </div>
          </div>
          <div className="card-surface card-interactive p-5">
            <div className="text-[13px] font-medium text-secondary">{t('batches')}</div>
            <div className="mt-2 text-[28px] font-semibold tracking-tight tabular-nums text-foreground leading-none">
              {reconciliations.length}
            </div>
            <div className="text-xs text-muted mt-2">{t('batchesSub')}</div>
          </div>
        </div>
      )}

      {/* Import Settlement CSV / Generate Sample */}
      <form onSubmit={handleImport} className="card-surface p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-[16px] font-semibold text-foreground flex items-center gap-2">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary-light text-primary">
                <FileSpreadsheet className="h-4 w-4" />
              </span>
              {t('importTitle')}
            </h2>
            <p className="text-xs text-secondary mt-1">
              {t('format')}{' '}
              <code className="font-mono text-[11px] rounded bg-slate-100 px-1.5 py-0.5 text-foreground">
                tracking_number,actual_cod,shipping_fee,note
              </code>
            </p>
          </div>

          <div className="flex items-center gap-2">
            <select
              value={carrier}
              onChange={(e) => setCarrier(e.target.value as 'GHN' | 'GHTK')}
              className="input-field !w-auto !py-1.5 text-xs font-medium"
            >
              <option value="GHN">GHN</option>
              <option value="GHTK">GHTK</option>
            </select>
            <button
              type="button"
              disabled={busy === 'sample'}
              onClick={() => onGenerateSample(carrier)}
              className="btn-secondary px-3 py-1.5 text-xs border-amber-200 bg-amber-50/70 text-amber-800 hover:bg-amber-100/70"
            >
              <Sparkles className="h-3.5 w-3.5 text-warning" /> {t('generateSample')}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <div className="lg:col-span-2">
            <textarea
              rows={4}
              value={csvText}
              onChange={(e) => setCsvText(e.target.value)}
              placeholder={`tracking_number,actual_cod,shipping_fee\nGHN88291042VN,262000,32000`}
              className="input-field font-mono text-xs"
            />
          </div>
          <div className="flex flex-col justify-between gap-3">
            <label className="flex flex-col items-center justify-center rounded-xl border-2 border-dashed border-border bg-slate-50/50 p-4 text-center cursor-pointer hover:border-primary/50 hover:bg-primary-light/30 transition-colors">
              <Upload className="h-5 w-5 text-primary mb-1.5" />
              <span className="text-xs font-medium text-secondary truncate max-w-full">
                {fileName || t('uploadCsv')}
              </span>
              <input type="file" accept=".csv,.txt" onChange={handleFileUpload} className="hidden" />
            </label>
            <button
              type="submit"
              disabled={busy === 'import' || !csvText.trim()}
              className="btn-primary w-full py-2 text-xs"
            >
              {busy === 'import' ? t('matching') : t('importMatch')}
            </button>
          </div>
        </div>
      </form>

      {/* Reconciliation Batches */}
      <div className="space-y-4">
        {reconciliations.map((batch) => (
          <div key={batch.id} className="card-surface overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-slate-50/60 px-5 py-3.5">
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs font-semibold text-foreground">{batch.referenceCode}</span>
                  <span className="rounded-md bg-primary-light px-1.5 py-0.5 text-[10px] font-semibold text-primary-active">
                    {batch.carrier}
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium border ${
                      batch.status === 'COMPLETED'
                        ? 'bg-emerald-50 text-success border-emerald-200'
                        : 'bg-amber-50 text-amber-700 border-amber-200'
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        batch.status === 'COMPLETED' ? 'bg-success' : 'bg-warning'
                      }`}
                    />
                    {batch.status}
                  </span>
                </div>
                <div className="text-xs text-muted mt-1">
                  {batch.fileName} · {formatVNDateTime(batch.createdAt)} · {t('matched')}{' '}
                  <strong className="text-foreground tabular-nums">{batch.matchedCount}</strong> ·{' '}
                  {t('discrepancies')}{' '}
                  <strong className={`tabular-nums ${batch.discrepancyCount > 0 ? 'text-error' : 'text-foreground'}`}>
                    {batch.discrepancyCount}
                  </strong>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-4">
                <div className="text-right text-xs tabular-nums">
                  <div className="text-secondary">
                    {t('expected')} <strong className="text-foreground">{formatVND(batch.totalExpectedCod)}</strong> ·{' '}
                    {t('actual')} <strong className="text-success">{formatVND(batch.totalActualCod)}</strong>
                  </div>
                  <div className={batch.totalDiscrepancy !== 0 ? 'text-error font-semibold mt-0.5' : 'text-muted mt-0.5'}>
                    {t('discrepancy')} {formatVND(batch.totalDiscrepancy)} · {t('shipFees')}{' '}
                    {formatVND(batch.totalShippingFee)}
                  </div>
                </div>
                {batch.status === 'DRAFT' && (
                  <button
                    disabled={busy === batch.id}
                    onClick={async () => {
                      const ok = await confirm({
                        title: tConfirm('settleCodTitle'),
                        description: tConfirm('settleCodDesc', {
                          ref: batch.referenceCode,
                          amount: formatVND(batch.totalActualCod),
                        }),
                        confirmLabel: t('settleBtn'),
                        variant: 'primary',
                      });
                      if (ok) await onSettleBatch(batch.id);
                    }}
                    className="btn-primary px-3.5 py-2 text-xs !bg-success hover:!bg-emerald-700"
                  >
                    <Wallet className="h-3.5 w-3.5" /> {t('settleBtn')}
                  </button>
                )}
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-surface text-[11px] font-semibold uppercase tracking-wider text-muted border-b border-border">
                  <tr>
                    <th className="px-5 py-2.5">{t('trackingNumber')}</th>
                    <th className="px-5 py-2.5">{t('order')}</th>
                    <th className="px-5 py-2.5 text-right">{t('expectedCod')}</th>
                    <th className="px-5 py-2.5 text-right">{t('actualCod')}</th>
                    <th className="px-5 py-2.5 text-right">{t('diff')}</th>
                    <th className="px-5 py-2.5 text-right">{t('shipFee')}</th>
                    <th className="px-5 py-2.5">{t('match')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/70">
                  {batch.items.map((it: any) => (
                    <tr key={it.id} className={it.matchStatus === 'DISCREPANCY' ? 'bg-red-50/40' : 'hover:bg-slate-50/60'}>
                      <td className="px-5 py-2.5 font-mono font-semibold text-foreground">{it.trackingNumber}</td>
                      <td className="px-5 py-2.5">
                        {it.order ? (
                          <span>
                            <strong className="font-mono text-foreground">{it.order.orderCode}</strong>{' '}
                            <span className="text-secondary">({it.order.recipientName})</span>
                          </span>
                        ) : (
                          <span className="text-muted">{t('notFound')}</span>
                        )}
                      </td>
                      <td className="px-5 py-2.5 text-right tabular-nums text-secondary">
                        {formatVND(it.expectedCod)}
                      </td>
                      <td className="px-5 py-2.5 text-right tabular-nums font-semibold text-foreground">
                        {formatVND(it.actualCod)}
                      </td>
                      <td
                        className={`px-5 py-2.5 text-right tabular-nums font-semibold ${
                          it.discrepancy !== 0 ? 'text-error' : 'text-success'
                        }`}
                      >
                        {formatVND(it.discrepancy)}
                      </td>
                      <td className="px-5 py-2.5 text-right tabular-nums text-secondary">
                        {formatVND(it.shippingFee)}
                      </td>
                      <td className="px-5 py-2.5">
                        {it.matchStatus === 'MATCHED' ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-success font-medium">
                            <CheckCircle2 className="h-3 w-3" /> {t('matchedBadge')}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full bg-red-50 border border-red-200 px-2 py-0.5 text-error font-medium">
                            <AlertTriangle className="h-3 w-3" /> {it.matchStatus}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ))}

        {reconciliations.length === 0 && (
          <div className="card-surface p-10 text-center text-xs text-muted">{t('empty')}</div>
        )}
      </div>
    </div>
  );
}
