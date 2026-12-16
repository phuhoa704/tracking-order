'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { LOGIN_RATE_LIMITED, LOGIN_UNAVAILABLE } from '@/hooks/useAuth';
import { Lock, Mail, ArrowRight } from 'lucide-react';
import { LanguageSwitcher } from '@/components/LanguageSwitcher';

interface Props {
  authError: string;
  loggingIn: boolean;
  onLogin: (email: string, password: string) => Promise<boolean>;
}

export function LoginView({ authError, loggingIn, onLogin }: Props) {
  const t = useTranslations('auth');
  const [email, setEmail] = useState('admin@oms.vn');
  const [password, setPassword] = useState('Admin123!');

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    await onLogin(email, password);
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-background p-4 overflow-hidden">
      {/* Subtle Apple-style ambient radial light */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -top-32 left-1/2 -translate-x-1/2 h-[420px] w-[720px] rounded-full bg-primary/10 blur-3xl"
      />

      <div className="absolute top-5 right-5 z-10">
        <LanguageSwitcher />
      </div>

      <div className="relative z-10 w-full max-w-[420px] glass-surface rounded-2xl border p-8 shadow-xl">
        <div className="mb-7 text-center">
          <div className="mx-auto mb-4 flex h-16 w-24 items-center justify-center">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src="/images/loading-truck.png"
              alt="VietOMS"
              className="h-16 w-auto select-none"
            />
          </div>
          <div className="inline-flex items-center rounded-full bg-primary-light px-3 py-1 text-xs font-medium text-primary mb-2.5">
            {t('badge')}
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">{t('title')}</h1>
          <p className="text-sm text-secondary mt-1.5 leading-relaxed">{t('subtitle')}</p>
        </div>

        {authError && (
          <div className="mb-5 rounded-xl bg-red-50 px-3.5 py-2.5 text-sm text-error border border-red-200">
            {authError === LOGIN_RATE_LIMITED
              ? t('tooManyAttempts')
              : authError === LOGIN_UNAVAILABLE
                ? t('signInUnavailable')
                : authError}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-secondary mb-1.5">{t('email')}</label>
            <div className="relative">
              <Mail className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-muted" />
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="input-field !pl-9"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs font-medium text-secondary mb-1.5">{t('password')}</label>
            <div className="relative">
              <Lock className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-muted" />
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="input-field !pl-9"
              />
            </div>
          </div>
          <button
            type="submit"
            disabled={loggingIn}
            className="btn-primary w-full py-2.5 text-sm mt-2"
          >
            <span>{loggingIn ? t('signingIn') : t('signIn')}</span>
            {!loggingIn && <ArrowRight className="h-4 w-4" />}
          </button>
        </form>

        <div className="mt-6 rounded-xl bg-slate-50/90 border border-border/80 px-3.5 py-2.5 text-center text-xs text-secondary">
          {t('demoAccount')}{' '}
          <code className="font-mono font-medium text-foreground">admin@oms.vn</code>
          {' · '}
          <code className="font-mono font-medium text-foreground">Admin123!</code>
        </div>
      </div>
    </div>
  );
}
