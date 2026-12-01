import type { Metadata } from 'next';
import { AnalyticsView } from '@/views/AnalyticsView';

export const metadata: Metadata = {
  title: 'Dashboard — VietOMS',
};

export default function DashboardPage() {
  return <AnalyticsView />;
}
