'use client';

import { useCallback, useEffect, useState } from 'react';
import { apiClient } from '@/lib/api';

export function useShipping(onDataChanged: () => void, onToast: (msg: string) => void) {
  const [carriers, setCarriers] = useState<any[]>([]);
  const [shipments, setShipments] = useState<any[]>([]);
  const [pickingList, setPickingList] = useState<{ orderCount: number; items: any[] }>({
    orderCount: 0,
    items: [],
  });
  const [feeQuote, setFeeQuote] = useState<any>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const loadShipping = useCallback(async () => {
    try {
      const [cRes, sRes, pRes] = await Promise.all([
        apiClient.get<any[]>('/shipping/carriers'),
        apiClient.get<any[]>('/shipping/shipments'),
        apiClient.get<{ orderCount: number; items: any[] }>('/shipping/picking-list'),
      ]);
      setCarriers(cRes.data);
      setShipments(sRes.data);
      setPickingList(pRes.data);
    } catch (err: any) {
      onToast(err.message || 'Failed to load shipping data');
    }
  }, [onToast]);

  useEffect(() => {
    loadShipping();
  }, [loadShipping]);

  const estimateFee = useCallback(
    async (orderId: string) => {
      setBusy(`fee:${orderId}`);
      try {
        const { data } = await apiClient.get(`/shipping/estimate/${orderId}`);
        setFeeQuote(data);
      } catch (err: any) {
        onToast(err.message || 'Fee estimation failed');
      } finally {
        setBusy(null);
      }
    },
    [onToast],
  );

  const createBulkWaybills = useCallback(
    async (carrier: 'GHN' | 'GHTK' | 'VTP', orderIds: string[]) => {
      if (!orderIds.length) {
        onToast('Select at least one order first');
        return false;
      }
      setBusy('bulk-waybill');
      try {
        const { data } = await apiClient.post('/shipping/waybills', { carrier, orderIds });
        onToast(`Created ${data.count} ${carrier} waybill(s)`);
        await loadShipping();
        onDataChanged();
        return true;
      } catch (err: any) {
        onToast(err.message || 'Failed to create waybills');
        return false;
      } finally {
        setBusy(null);
      }
    },
    [loadShipping, onDataChanged, onToast],
  );

  const simulateTracking = useCallback(
    async (shipmentId: string, status: string) => {
      setBusy(`${shipmentId}:${status}`);
      try {
        await apiClient.post(`/shipping/shipments/${shipmentId}/simulate-tracking`, { status });
        onToast(`Tracking updated → ${status}`);
        await loadShipping();
        onDataChanged();
      } catch (err: any) {
        onToast(err.message || 'Failed to update tracking');
      } finally {
        setBusy(null);
      }
    },
    [loadShipping, onDataChanged, onToast],
  );

  const makeWebhookUrl = useCallback(
    async (connectionId: string): Promise<string | null> => {
      setBusy(`${connectionId}:webhook`);
      try {
        const { data } = await apiClient.post<{
          id: string;
          carrier: string;
          webhookPath: string;
          webhookSecretSetAt: string;
        }>(`/shipping/carriers/${connectionId}/webhook-secret`);
        setCarriers((prev) =>
          prev.map((c) => (c.id === connectionId ? { ...c, webhookSecretSetAt: data.webhookSecretSetAt } : c)),
        );
        return `${window.location.origin}${apiClient.defaults.baseURL ?? ''}${data.webhookPath}`;
      } catch (err: any) {
        onToast(err.message || 'Failed to make the webhook URL');
        return null;
      } finally {
        setBusy(null);
      }
    },
    [onToast],
  );

  return {
    carriers,
    shipments,
    pickingList,
    feeQuote,
    busy,
    loadShipping,
    estimateFee,
    createBulkWaybills,
    simulateTracking,
    makeWebhookUrl,
  };
}
