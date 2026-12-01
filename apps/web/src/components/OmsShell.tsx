'use client';

import { createContext, useCallback, useContext, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import {
  LayoutDashboard,
  ShoppingBag,
  Package,
  Users,
  Plus,
  LogOut,
  RefreshCw,
  Truck,
  Store,
  Wallet,
  Settings2,
  ChevronRight,
  Menu,
  X,
  CheckCircle2,
} from 'lucide-react';
import { useAuth, useFinance, useOmsData } from '@/hooks';
import { LoginView } from '@/views/LoginView';
import { KpiCards } from '@/components/KpiCards';
import { CreateOrderModal } from '@/components/CreateOrderModal';
import { LanguageSwitcher } from '@/components/LanguageSwitcher';
import { Loading } from '@/components/Loading';
import { ConfirmModal, ConfirmOptions } from '@/components/ConfirmModal';

const NAV_ITEMS = [
  { href: '/dashboard', key: 'dashboard', icon: LayoutDashboard },
  { href: '/orders', key: 'orders', icon: ShoppingBag },
  { href: '/fulfillment', key: 'fulfillment', icon: Truck },
  { href: '/cod', key: 'cod', icon: Wallet },
  { href: '/channels', key: 'channels', icon: Store },
  { href: '/inventory', key: 'inventory', icon: Package },
  { href: '/customers', key: 'customers', icon: Users },
  { href: '/operations', key: 'operations', icon: Settings2 },
] as const;

interface OmsContextValue {
  user: any;
  org: any;
  showToast: (msg: string) => void;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  updateProfile: (payload: { fullName: string; phone?: string }) => Promise<any>;
  changePassword: (payload: { currentPassword: string; newPassword: string }) => Promise<any>;
  updateOrganization: (payload: { name: string; phone?: string; address?: string }) => Promise<any>;
  oms: ReturnType<typeof useOmsData>;
  finance: ReturnType<typeof useFinance>;
}

const OmsContext = createContext<OmsContextValue | null>(null);

export function useOmsContext() {
  const ctx = useContext(OmsContext);
  if (!ctx) {
    throw new Error('useOmsContext must be used inside OmsShell');
  }
  return ctx;
}

export function OmsShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const tCommon = useTranslations('common');
  const tNav = useTranslations('nav');
  const tOrders = useTranslations('orders');
  const {
    user: authUser,
    organization: org,
    checkingAuth,
    loggingIn,
    authError,
    login,
    logout,
    updateProfile,
    changePassword,
    updateOrganization,
  } = useAuth();
  const [showCreateOrder, setShowCreateOrder] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [toast, setToast] = useState('');
  const [confirmState, setConfirmState] = useState<ConfirmOptions | null>(null);
  const confirmResolverRef = useRef<((value: boolean) => void) | null>(null);

  const confirm = useCallback((options: ConfirmOptions) => {
    return new Promise<boolean>((resolve) => {
      confirmResolverRef.current = resolve;
      setConfirmState(options);
    });
  }, []);

  const handleConfirmDecision = useCallback((result: boolean) => {
    setConfirmState(null);
    confirmResolverRef.current?.(result);
    confirmResolverRef.current = null;
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(''), 3500);
  }, []);

  const oms = useOmsData(Boolean(authUser), showToast);
  const finance = useFinance(Boolean(authUser), oms.reload, showToast);

  if (checkingAuth) {
    return <Loading fullScreen size="lg" />;
  }

  if (!authUser) {
    return <LoginView authError={authError} loggingIn={loggingIn} onLogin={login} />;
  }

  const activeNav = NAV_ITEMS.find((item) => pathname.startsWith(item.href));
  const isProfilePage = pathname === '/profile' || pathname.startsWith('/profile/');
  const pageTitle = isProfilePage
    ? tNav('profile')
    : activeNav
      ? tNav(activeNav.key)
      : tCommon('appName');
  const initials = (authUser.fullName || authUser.email || 'U')
    .split(' ')
    .map((w: string) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  const renderNavLinks = (onNavigate?: () => void) => (
    <nav className="flex-1 px-3 py-4 space-y-1" aria-label="Main navigation">
      {NAV_ITEMS.map((item) => {
        const Icon = item.icon;
        const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
        return (
          <Link
            key={item.href}
            href={item.href}
            onClick={onNavigate}
            className={`group flex items-center gap-3 rounded-xl px-3 py-2.5 text-[14px] font-medium transition-all ${
              active
                ? 'bg-primary-light text-primary shadow-[inset_0_0_0_1px_rgba(37,137,245,0.16)]'
                : 'text-secondary hover:bg-slate-100/80 hover:text-foreground'
            }`}
          >
            <Icon
              className={`h-[18px] w-[18px] shrink-0 transition-colors ${
                active ? 'text-primary' : 'text-muted group-hover:text-secondary'
              }`}
              strokeWidth={active ? 2 : 1.75}
            />
            <span className="truncate">{tNav(item.key)}</span>
          </Link>
        );
      })}
    </nav>
  );

  return (
    <OmsContext.Provider
      value={{
        user: authUser,
        org,
        showToast,
        confirm,
        updateProfile,
        changePassword,
        updateOrganization,
        oms,
        finance,
      }}
    >
      <div className="flex min-h-screen bg-background">
        {/* Desktop Sidebar */}
        <aside className="hidden lg:flex lg:w-64 lg:shrink-0 lg:flex-col sticky top-0 h-screen border-r border-border glass-sidebar z-20">
          <div className="flex items-center gap-3 px-5 h-16 border-b border-border/80">
            <Link href="/orders" className="group flex items-center gap-2.5">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src="/images/loading-truck.png"
                  alt="VietOMS"
                  className="h-full w-full object-cover select-none"
                />
              </div>
              <div className="min-w-0">
                <div className="text-[15px] font-semibold tracking-tight text-foreground leading-tight">
                  {tCommon('appName')}
                </div>
                <div className="text-[11px] text-muted truncate max-w-[145px]">{org?.name}</div>
              </div>
            </Link>
          </div>

          {renderNavLinks()}

          <div className="border-t border-border/80 p-3.5">
            <div
              className={`flex items-center gap-2.5 rounded-xl border p-2.5 transition-colors ${
                isProfilePage
                  ? 'bg-primary-light border-primary-200'
                  : 'bg-slate-50/90 border-border/70 hover:bg-slate-100/70'
              }`}
            >
              <Link href="/profile" className="flex items-center gap-2.5 min-w-0 flex-1">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary-light text-xs font-semibold text-primary border border-primary-200/70">
                  {initials}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-semibold text-foreground truncate">{authUser.fullName}</div>
                  <div className="text-[11px] text-muted truncate">{authUser.email}</div>
                </div>
              </Link>
              <button
                onClick={logout}
                title={tCommon('signOut')}
                aria-label={tCommon('signOut')}
                className="rounded-lg p-1.5 text-muted hover:bg-red-50 hover:text-error transition-colors"
              >
                <LogOut className="h-4 w-4" />
              </button>
            </div>
          </div>
        </aside>

        {/* Mobile Drawer */}
        {mobileNavOpen && (
          <div className="fixed inset-0 z-50 lg:hidden flex">
            <div
              className="fixed inset-0 bg-slate-900/30 backdrop-blur-xs"
              onClick={() => setMobileNavOpen(false)}
            />
            <aside className="relative z-10 flex w-72 max-w-[82vw] flex-col bg-surface border-r border-border shadow-2xl">
              <div className="flex items-center justify-between px-5 h-16 border-b border-border">
                <Link href="/orders" onClick={() => setMobileNavOpen(false)} className="flex items-center gap-2.5">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary-light border border-primary-200/70 p-1">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src="/images/loading-truck.png"
                      alt="VietOMS"
                      className="h-full w-full object-contain select-none"
                    />
                  </div>
                  <span className="font-semibold tracking-tight text-foreground">{tCommon('appName')}</span>
                </Link>
                <button
                  onClick={() => setMobileNavOpen(false)}
                  className="rounded-lg p-1.5 text-secondary hover:bg-slate-100"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
              {renderNavLinks(() => setMobileNavOpen(false))}
              <div className="border-t border-border p-4 flex items-center justify-between">
                <Link
                  href="/profile"
                  onClick={() => setMobileNavOpen(false)}
                  className="text-xs font-semibold text-primary hover:underline"
                >
                  {tNav('profile')}
                </Link>
                <button
                  onClick={logout}
                  className="inline-flex items-center gap-2 text-xs font-medium text-secondary hover:text-error"
                >
                  <LogOut className="h-4 w-4" /> {tCommon('signOut')}
                </button>
              </div>
            </aside>
          </div>
        )}

        {/* Main Column */}
        <div className="flex-1 flex flex-col min-w-0">
          {/* Compact Glass Top Navigation Bar */}
          <header className="sticky top-0 z-30 h-16 border-b glass-surface">
            <div className="h-full max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <button
                  type="button"
                  onClick={() => setMobileNavOpen(true)}
                  aria-label="Open navigation"
                  className="lg:hidden rounded-lg p-2 text-secondary hover:bg-slate-100"
                >
                  <Menu className="h-5 w-5" />
                </button>

                {/* Breadcrumb */}
                <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-xs sm:text-sm min-w-0">
                  <Link href="/orders" className="text-muted hover:text-secondary transition-colors">
                    {tCommon('appName')}
                  </Link>
                  <ChevronRight className="h-3.5 w-3.5 text-muted shrink-0" />
                  <span className="font-medium text-foreground truncate">{pageTitle}</span>
                </nav>
              </div>

              <div className="flex items-center gap-2 sm:gap-2.5">
                <LanguageSwitcher />
                <button
                  onClick={() => {
                    oms.reload();
                    finance.loadFinance();
                  }}
                  className="btn-secondary px-3 py-1.5 text-xs sm:text-sm"
                >
                  <RefreshCw className="h-3.5 w-3.5 text-secondary" />
                  <span className="hidden sm:inline">{tCommon('refresh')}</span>
                </button>
                <button
                  onClick={() => setShowCreateOrder(true)}
                  className="btn-primary px-3.5 py-1.5 text-xs sm:text-sm"
                >
                  <Plus className="h-4 w-4" />
                  <span>{tCommon('createOrder')}</span>
                </button>
              </div>
            </div>
          </header>

          {/* Content Container */}
          <main className="flex-1 max-w-[1440px] w-full mx-auto px-4 sm:px-6 lg:px-8 py-6">
            {/* Page Heading */}
            <div className="mb-6">
              <h1 className="text-2xl sm:text-[28px] font-semibold tracking-tight text-foreground leading-tight">
                {pageTitle}
              </h1>
              <p className="mt-1 text-sm text-secondary">{tNav('subtitle')}</p>
            </div>

            {!isProfilePage && oms.summary && <KpiCards summary={oms.summary} />}

            {children}
          </main>
        </div>

        {/* Floating Glass Toast */}
        {toast && (
          <div
            role="status"
            className="fixed bottom-5 right-5 z-50 animate-toast-in glass-surface rounded-xl border px-4 py-3 shadow-lg flex items-center gap-2.5 max-w-sm"
          >
            <CheckCircle2 className="h-4 w-4 text-primary shrink-0" />
            <span className="text-sm font-medium text-foreground">{toast}</span>
            <button
              onClick={() => setToast('')}
              className="ml-1 rounded p-0.5 text-muted hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {showCreateOrder && (
          <CreateOrderModal
            variants={oms.allVariants}
            onCreateOrder={oms.createOrder}
            onClose={() => setShowCreateOrder(false)}
            onCreated={() => {
              showToast(tOrders('createdToast'));
              oms.reload();
            }}
          />
        )}

        <ConfirmModal
          open={Boolean(confirmState)}
          title={confirmState?.title || ''}
          description={confirmState?.description || ''}
          confirmLabel={confirmState?.confirmLabel}
          cancelLabel={confirmState?.cancelLabel}
          variant={confirmState?.variant}
          onConfirm={() => handleConfirmDecision(true)}
          onCancel={() => handleConfirmDecision(false)}
        />
      </div>
    </OmsContext.Provider>
  );
}
