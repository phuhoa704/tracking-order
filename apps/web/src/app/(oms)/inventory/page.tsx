import type { Metadata } from 'next';
import { InventoryView } from '@/views/InventoryView';

export const metadata: Metadata = {
  title: 'Inventory — VietOMS',
};

export default function InventoryPage() {
  return <InventoryView />;
}
