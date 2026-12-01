'use client';

import { useCallback, useEffect, useState } from 'react';
import { apiClient } from '@/lib/api';

export function useFinance(enabled: boolean, onDataChanged: () => void, onToast: (msg: string) => void) {
  const [analytics, setAnalytics] = useState<any>(null);
  const [reconciliations, setReconciliations] = useState<any[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  const loadFinance = useCallback(async () => {
    if (!enabled) return;
    try {
      const [aRes, rRes] = await Promise.all([
        apiClient.get('/finance/analytics'),
        apiClient.get<any[]>('/finance/reconciliations'),
      ]);
      setAnalytics(aRes.data);
      setReconciliations(rRes.data);
    } catch (err: any) {
      onToast(err.message || 'Failed to load finance & analytics');
    }
  }, [enabled, onToast]);

  useEffect(() => {
    if (enabled) {
      loadFinance();
    }
  }, [enabled, loadFinance]);

  const importCsv = useCallback(
    async (carrier: 'GHN' | 'GHTK', csvText: string, fileName?: string) => {
      setBusy('import');
      try {
        await apiClient.post('/finance/reconciliations/import', { carrier, csvText, fileName });
        onToast('COD settlement imported & matched');
        await loadFinance();
        return true;
      } catch (err: any) {
        onToast(err.message || 'Import failed');
        return false;
      } finally {
        setBusy(null);
      }
    },
    [loadFinance, onToast],
  );

  const generateSample = useCallback(
    async (carrier: 'GHN' | 'GHTK') => {
      setBusy('sample');
      try {
        await apiClient.post('/finance/reconciliations/generate-sample', { carrier });
        onToast(`Generated sample ${carrier} COD settlement batch`);
        await loadFinance();
      } catch (err: any) {
        onToast(err.message || 'Failed to generate sample settlement');
      } finally {
        setBusy(null);
      }
    },
    [loadFinance, onToast],
  );

  const settleBatch = useCallback(
    async (reconciliationId: string) => {
      setBusy(reconciliationId);
      try {
        await apiClient.post(`/finance/reconciliations/${reconciliationId}/settle`);
        onToast('COD batch settled — matched orders marked COD_SETTLED');
        await loadFinance();
        onDataChanged();
      } catch (err: any) {
        onToast(err.message || 'Failed to settle batch');
      } finally {
        setBusy(null);
      }
    },
    [loadFinance, onDataChanged, onToast],
  );

  return {
    analytics,
    reconciliations,
    busy,
    loadFinance,
    importCsv,
    generateSample,
    settleBatch,
  };
}
