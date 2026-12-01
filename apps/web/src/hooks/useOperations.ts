'use client';

import { useCallback, useEffect, useState } from 'react';
import { apiClient } from '@/lib/api';

export function useOperations(onToast: (msg: string) => void) {
  const [warehouses, setWarehouses] = useState<any[]>([]);
  const [notifications, setNotifications] = useState<any[]>([]);
  const [routePreview, setRoutePreview] = useState<any>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const loadOperations = useCallback(async () => {
    try {
      const [wRes, nRes] = await Promise.all([
        apiClient.get<any[]>('/warehouses'),
        apiClient.get<any[]>('/notifications'),
      ]);
      setWarehouses(wRes.data);
      setNotifications(nRes.data);
    } catch (err: any) {
      onToast(err.message || 'Failed to load operations data');
    }
  }, [onToast]);

  useEffect(() => {
    loadOperations();
  }, [loadOperations]);

  const createWarehouse = useCallback(
    async (payload: { name: string; code: string; provinceCode?: string; address?: string }) => {
      setBusy('warehouse');
      try {
        await apiClient.post('/warehouses', payload);
        onToast(`Warehouse ${payload.code} created`);
        await loadOperations();
        return true;
      } catch (err: any) {
        onToast(err.message || 'Failed to create warehouse');
        return false;
      } finally {
        setBusy(null);
      }
    },
    [loadOperations, onToast],
  );

  const testRoute = useCallback(
    async (provinceCode: string) => {
      setBusy('route');
      try {
        const { data } = await apiClient.get('/warehouses/route-preview', { params: { provinceCode } });
        setRoutePreview(data);
      } catch (err: any) {
        onToast(err.message || 'Route preview failed');
      } finally {
        setBusy(null);
      }
    },
    [onToast],
  );

  const sendZns = useCallback(
    async (orderId: string, templateCode: 'ORDER_CONFIRMED' | 'ORDER_SHIPPING' | 'ORDER_DELIVERED') => {
      setBusy('zns');
      try {
        await apiClient.post('/notifications/send-zns', { orderId, templateCode });
        onToast(`Zalo ZNS (${templateCode}) sent`);
        await loadOperations();
      } catch (err: any) {
        onToast(err.message || 'Failed to send Zalo ZNS');
      } finally {
        setBusy(null);
      }
    },
    [loadOperations, onToast],
  );

  const downloadMisaCsv = useCallback(async () => {
    setBusy('misa');
    try {
      const { data } = await apiClient.get('/finance/export/misa-csv', { responseType: 'blob' });
      const url = window.URL.createObjectURL(new Blob([data], { type: 'text/csv;charset=utf-8;' }));
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', `vietoms-misa-einvoice-${new Date().toISOString().slice(0, 10)}.csv`);
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
      onToast('Exported MISA / E-Invoice CSV');
    } catch (err: any) {
      onToast(err.message || 'CSV export failed');
    } finally {
      setBusy(null);
    }
  }, [onToast]);

  return {
    warehouses,
    notifications,
    routePreview,
    busy,
    loadOperations,
    createWarehouse,
    testRoute,
    sendZns,
    downloadMisaCsv,
  };
}
