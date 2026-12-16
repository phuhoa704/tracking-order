'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useChannels } from '@/hooks';
import { useOmsContext } from '@/components/OmsShell';
import { Loading } from '@/components/Loading';
import { removeCallbackQuery } from '@/lib/authorize-url';

interface TikTokCallbackViewProps {
  code: string;
  state: string;
  denied: boolean;
}

export function TikTokCallbackView({ code, state, denied }: TikTokCallbackViewProps) {
  const t = useTranslations('channels');
  const router = useRouter();
  const { oms, showToast } = useOmsContext();
  const { completeTikTokConnect } = useChannels(oms.reload, showToast);
  // TikTok redirects a rejected authorization with the literal value code=null.
  const missing = !code || code === 'null' || !state;
  const [error, setError] = useState<string | null>(null);
  const posted = useRef(false);

  useEffect(() => {
    removeCallbackQuery();
  }, []);

  useEffect(() => {
    if (denied || missing || posted.current) return;
    posted.current = true;
    completeTikTokConnect(code, state)
      .then((connection) => {
        showToast(t('tiktokConnected', { name: connection.shopName }));
        router.replace('/channels');
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : String(err));
      });
  }, [denied, missing, code, state, completeTikTokConnect, showToast, router, t]);

  if (denied || missing || error !== null) {
    const heading = denied
      ? t('tiktokCallbackDenied')
      : missing
        ? t('tiktokCallbackMissing')
        : t('tiktokCallbackFailed');
    return (
      <div className="card-surface p-6 space-y-4">
        <h2 className="text-[15px] font-semibold text-foreground">{heading}</h2>
        {!denied && !missing && <p className="text-sm text-error">{error}</p>}
        <Link href="/channels" className="btn-secondary px-4 py-2 text-xs">
          {t('backToChannels')}
        </Link>
      </div>
    );
  }

  return <Loading label={t('tiktokConnecting')} />;
}
