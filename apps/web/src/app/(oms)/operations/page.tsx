import type { Metadata } from 'next';
import { OperationsView } from '@/views/OperationsView';

export const metadata: Metadata = {
  title: 'Operations — VietOMS',
};

export default function OperationsPage() {
  return <OperationsView />;
}
