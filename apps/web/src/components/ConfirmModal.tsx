'use client';

import { useEffect } from 'react';
import { useTranslations } from 'next-intl';
import { AlertTriangle, HelpCircle, X } from 'lucide-react';

export interface ConfirmOptions {
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'danger' | 'primary';
}

interface Props extends ConfirmOptions {
  open: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmModal({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  variant = 'danger',
  onConfirm,
  onCancel,
}: Props) {
  const tCommon = useTranslations('common');

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onCancel]);

  if (!open) return null;

  const isDanger = variant === 'danger';

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/35 backdrop-blur-xs p-4"
      onClick={onCancel}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-modal-title"
        aria-describedby="confirm-modal-desc"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl bg-surface border border-border shadow-2xl p-6 animate-toast-in"
      >
        <div className="flex items-start gap-3.5">
          <div
            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
              isDanger ? 'bg-red-50 text-error border border-red-200' : 'bg-primary-light text-primary border border-primary-200'
            }`}
          >
            {isDanger ? <AlertTriangle className="h-5 w-5" /> : <HelpCircle className="h-5 w-5" />}
          </div>
          <div className="min-w-0 flex-1">
            <h3 id="confirm-modal-title" className="text-[16px] font-semibold text-foreground leading-snug">
              {title}
            </h3>
            <p id="confirm-modal-desc" className="mt-1.5 text-sm text-secondary leading-relaxed">
              {description}
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label={tCommon('cancel')}
            className="rounded-lg p-1 text-muted hover:bg-slate-100 hover:text-foreground transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-6 flex items-center justify-end gap-2.5">
          <button type="button" onClick={onCancel} className="btn-secondary px-4 py-2 text-xs sm:text-sm">
            {cancelLabel || tCommon('cancel')}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={`inline-flex items-center justify-center rounded-[10px] px-4 py-2 text-xs sm:text-sm font-medium text-white shadow-xs transition-all active:scale-[0.98] ${
              isDanger
                ? 'bg-error hover:bg-red-700'
                : 'bg-primary hover:bg-primary-hover active:bg-primary-active'
            }`}
          >
            {confirmLabel || tCommon('confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}
