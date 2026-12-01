import type { Metadata } from 'next';
import { CodReconciliationView } from '@/views/CodReconciliationView';

export const metadata: Metadata = {
  title: 'COD Reconciliation — VietOMS',
};

export default function CodPage() {
  return <CodReconciliationView />;
}
