'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { User, Building2, ShieldCheck, Save, KeyRound } from 'lucide-react';
import { formatVNDateTime } from '@oms/shared';
import { useOmsContext } from '@/components/OmsShell';

export function ProfileView() {
  const t = useTranslations('profile');
  const { user, org, showToast, updateProfile, changePassword, updateOrganization } = useOmsContext();

  // Personal profile state
  const [fullName, setFullName] = useState(user?.fullName || '');
  const [phone, setPhone] = useState(user?.phone || '');
  const [savingProfile, setSavingProfile] = useState(false);

  // Organization state
  const [orgName, setOrgName] = useState(org?.name || '');
  const [orgPhone, setOrgPhone] = useState(org?.phone || '');
  const [orgAddress, setOrgAddress] = useState(org?.address || '');
  const [savingOrg, setSavingOrg] = useState(false);

  // Password state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);

  useEffect(() => {
    setFullName(user?.fullName || '');
    setPhone(user?.phone || '');
  }, [user]);

  useEffect(() => {
    setOrgName(org?.name || '');
    setOrgPhone(org?.phone || '');
    setOrgAddress(org?.address || '');
  }, [org]);

  const canEditOrg = user?.role === 'OWNER' || user?.role === 'MANAGER';
  const initials = (user?.fullName || user?.email || 'U')
    .split(' ')
    .map((w: string) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  async function handleSaveProfile(e: React.FormEvent) {
    e.preventDefault();
    setSavingProfile(true);
    try {
      await updateProfile({ fullName, phone });
      showToast(t('profileUpdated'));
    } catch (err: any) {
      showToast(err.message || 'Failed to update profile');
    } finally {
      setSavingProfile(false);
    }
  }

  async function handleSaveOrg(e: React.FormEvent) {
    e.preventDefault();
    if (!canEditOrg) return;
    setSavingOrg(true);
    try {
      await updateOrganization({ name: orgName, phone: orgPhone, address: orgAddress });
      showToast(t('orgUpdated'));
    } catch (err: any) {
      showToast(err.message || 'Failed to update organization');
    } finally {
      setSavingOrg(false);
    }
  }

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault();
    setPasswordError('');
    if (newPassword !== confirmPassword) {
      setPasswordError(t('passwordMismatch'));
      return;
    }
    setSavingPassword(true);
    try {
      await changePassword({ currentPassword, newPassword });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      showToast(t('passwordUpdated'));
    } catch (err: any) {
      setPasswordError(err.message || 'Failed to change password');
    } finally {
      setSavingPassword(false);
    }
  }

  return (
    <div className="space-y-6 max-w-4xl">
      {/* Profile Identity Summary Card */}
      <div className="card-surface p-6 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-2xl bg-primary-light border border-primary-200 text-xl font-semibold text-primary">
            {initials}
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold text-foreground">{user?.fullName}</h2>
              <span className="rounded-full bg-primary-light border border-primary-200 px-2.5 py-0.5 text-[11px] font-semibold text-primary-active">
                {user?.role}
              </span>
            </div>
            <div className="text-sm text-secondary mt-0.5">{user?.email}</div>
            {user?.createdAt && (
              <div className="text-xs text-muted mt-1">
                {t('memberSince')} {formatVNDateTime(user.createdAt)}
              </div>
            )}
          </div>
        </div>
        <div className="rounded-xl bg-slate-50 border border-border px-4 py-2.5 text-right">
          <div className="text-xs font-medium text-muted">{org?.name}</div>
          <div className="font-mono text-xs text-secondary mt-0.5">{org?.slug}</div>
        </div>
      </div>

      {/* Personal Info + Organization Grid */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <form onSubmit={handleSaveProfile} className="card-surface p-6 space-y-4">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary-light text-primary">
              <User className="h-4 w-4" />
            </span>
            <div>
              <h3 className="text-[15px] font-semibold text-foreground">{t('personalTitle')}</h3>
              <p className="text-xs text-secondary">{t('personalSub')}</p>
            </div>
          </div>

          <div className="space-y-3.5 pt-1">
            <div>
              <label className="block text-xs font-medium text-secondary mb-1.5">{t('fullName')}</label>
              <input
                required
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                className="input-field"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-secondary mb-1.5">{t('email')}</label>
              <input value={user?.email || ''} disabled className="input-field" />
            </div>
            <div>
              <label className="block text-xs font-medium text-secondary mb-1.5">{t('phone')}</label>
              <input
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="0909xxxxxx"
                className="input-field font-mono"
              />
            </div>
          </div>

          <div className="pt-2">
            <button type="submit" disabled={savingProfile} className="btn-primary px-4 py-2 text-xs">
              <Save className="h-3.5 w-3.5" />
              {savingProfile ? t('saving') : t('saveProfile')}
            </button>
          </div>
        </form>

        <form onSubmit={handleSaveOrg} className="card-surface p-6 space-y-4">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary-light text-primary">
              <Building2 className="h-4 w-4" />
            </span>
            <div>
              <h3 className="text-[15px] font-semibold text-foreground">{t('orgTitle')}</h3>
              <p className="text-xs text-secondary">{t('orgSub')}</p>
            </div>
          </div>

          <div className="space-y-3.5 pt-1">
            <div>
              <label className="block text-xs font-medium text-secondary mb-1.5">{t('orgName')}</label>
              <input
                required
                disabled={!canEditOrg}
                value={orgName}
                onChange={(e) => setOrgName(e.target.value)}
                className="input-field"
              />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-secondary mb-1.5">{t('orgSlug')}</label>
                <input value={org?.slug || ''} disabled className="input-field font-mono" />
              </div>
              <div>
                <label className="block text-xs font-medium text-secondary mb-1.5">{t('orgPhone')}</label>
                <input
                  disabled={!canEditOrg}
                  value={orgPhone}
                  onChange={(e) => setOrgPhone(e.target.value)}
                  className="input-field font-mono"
                />
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-secondary mb-1.5">{t('orgAddress')}</label>
              <input
                disabled={!canEditOrg}
                value={orgAddress}
                onChange={(e) => setOrgAddress(e.target.value)}
                className="input-field"
              />
            </div>
          </div>

          <div className="pt-2">
            {canEditOrg ? (
              <button type="submit" disabled={savingOrg} className="btn-primary px-4 py-2 text-xs">
                <Save className="h-3.5 w-3.5" />
                {savingOrg ? t('saving') : t('saveOrg')}
              </button>
            ) : (
              <p className="text-xs text-muted">{t('orgReadOnly')}</p>
            )}
          </div>
        </form>
      </div>

      {/* Security & Password Change */}
      <form onSubmit={handleChangePassword} className="card-surface p-6 space-y-4">
        <div className="flex items-center gap-2.5">
          <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-50 text-success">
            <ShieldCheck className="h-4 w-4" />
          </span>
          <div>
            <h3 className="text-[15px] font-semibold text-foreground">{t('securityTitle')}</h3>
            <p className="text-xs text-secondary">{t('securitySub')}</p>
          </div>
        </div>

        {passwordError && (
          <div className="rounded-xl bg-red-50 px-3.5 py-2.5 text-xs text-error border border-red-200">
            {passwordError}
          </div>
        )}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3 pt-1">
          <div>
            <label className="block text-xs font-medium text-secondary mb-1.5">{t('currentPassword')}</label>
            <input
              type="password"
              required
              minLength={6}
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              className="input-field"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-secondary mb-1.5">{t('newPassword')}</label>
            <input
              type="password"
              required
              minLength={6}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="input-field"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-secondary mb-1.5">{t('confirmPassword')}</label>
            <input
              type="password"
              required
              minLength={6}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              className="input-field"
            />
          </div>
        </div>

        <div className="pt-2">
          <button type="submit" disabled={savingPassword} className="btn-secondary px-4 py-2 text-xs">
            <KeyRound className="h-3.5 w-3.5 text-primary" />
            {savingPassword ? t('saving') : t('updatePassword')}
          </button>
        </div>
      </form>
    </div>
  );
}
