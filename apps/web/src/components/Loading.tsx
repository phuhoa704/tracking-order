'use client';

import { useTranslations } from 'next-intl';

interface LoadingProps {
  label?: string;
  fullScreen?: boolean;
  size?: 'sm' | 'md' | 'lg';
}

const SIZE_CLASSES: Record<NonNullable<LoadingProps['size']>, string> = {
  sm: 'w-20',
  md: 'w-32',
  lg: 'w-44',
};

export function Loading({ label, fullScreen = false, size = 'md' }: LoadingProps) {
  const t = useTranslations('common');
  const displayLabel = label ?? t('loading');

  return (
    <div
      role="status"
      aria-live="polite"
      className={`flex flex-col items-center justify-center gap-4 ${
        fullScreen ? 'min-h-screen bg-background' : 'py-16'
      }`}
    >
      <div className="glass-surface rounded-2xl border px-8 py-6 flex flex-col items-center shadow-sm">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/images/loading-truck.png"
          alt={displayLabel}
          className={`${SIZE_CLASSES[size]} h-auto select-none animate-truck-drive`}
        />
        <div className="mt-3 h-1 w-28 overflow-hidden rounded-full bg-primary-light">
          <div className="h-full w-1/2 animate-pulse rounded-full bg-primary" />
        </div>
        {displayLabel && (
          <p className="mt-3 text-xs font-medium tracking-tight text-secondary">{displayLabel}</p>
        )}
      </div>
    </div>
  );
}
