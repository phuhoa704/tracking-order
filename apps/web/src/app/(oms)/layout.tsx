import { OmsShell } from '@/components/OmsShell';

export default function OmsLayout({ children }: { children: React.ReactNode }) {
  return <OmsShell>{children}</OmsShell>;
}
