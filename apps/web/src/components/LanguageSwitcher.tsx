'use client';

import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useLocale } from 'next-intl';
import { Globe } from 'lucide-react';

export function LanguageSwitcher() {
  const locale = useLocale();
  const router = useRouter();
  const [isPending, startTransition] = useTransition();

  function switchLocale(nextLocale: 'vi' | 'en') {
    if (nextLocale === locale) return;
    document.cookie = `NEXT_LOCALE=${nextLocale}; path=/; max-age=31536000; SameSite=Lax`;
    startTransition(() => {
      router.refresh();
    });
  }

  return (
    <div
      role="group"
      aria-label="Language"
      className="inline-flex items-center gap-0.5 rounded-[10px] border border-border bg-slate-100/80 p-0.5 text-xs"
    >
      <Globe className="h-3.5 w-3.5 text-muted ml-1.5 mr-0.5" />
      <button
        type="button"
        disabled={isPending}
        onClick={() => switchLocale('vi')}
        className={`rounded-[8px] px-2.5 py-1 font-medium transition-all ${
          locale === 'vi'
            ? 'bg-surface text-foreground shadow-xs'
            : 'text-secondary hover:text-foreground'
        }`}
      >
        VI
      </button>
      <button
        type="button"
        disabled={isPending}
        onClick={() => switchLocale('en')}
        className={`rounded-[8px] px-2.5 py-1 font-medium transition-all ${
          locale === 'en'
            ? 'bg-surface text-foreground shadow-xs'
            : 'text-secondary hover:text-foreground'
        }`}
      >
        EN
      </button>
    </div>
  );
}
