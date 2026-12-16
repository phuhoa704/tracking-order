'use client';

import { useCallback, useEffect, useState } from 'react';
import { apiClient, getToken, setToken } from '@/lib/api';

export const LOGIN_RATE_LIMITED = 'LOGIN_RATE_LIMITED';
export const LOGIN_UNAVAILABLE = 'LOGIN_UNAVAILABLE';

export function useAuth() {
  const [user, setUser] = useState<any>(null);
  const [organization, setOrganization] = useState<any>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [loggingIn, setLoggingIn] = useState(false);
  const [authError, setAuthError] = useState('');

  useEffect(() => {
    const token = getToken();
    if (!token) {
      setCheckingAuth(false);
      return;
    }

    apiClient
      .get('/auth/me')
      .then(({ data }) => {
        setUser(data.user);
        setOrganization(data.organization);
      })
      .catch(() => {
        setToken(null);
      })
      .finally(() => setCheckingAuth(false));
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    setAuthError('');
    setLoggingIn(true);
    try {
      const { data, status } = await apiClient.post(
        '/auth/login',
        { email, password },
        { validateStatus: (s) => (s >= 200 && s < 300) || s === 429 || s === 503 },
      );
      if (status === 429) {
        setAuthError(LOGIN_RATE_LIMITED);
        return false;
      }
      if (status === 503) {
        setAuthError(LOGIN_UNAVAILABLE);
        return false;
      }
      setToken(data.accessToken);
      setUser(data.user);
      setOrganization(data.organization);
      return true;
    } catch (err: any) {
      setAuthError(err.message || 'Login failed');
      return false;
    } finally {
      setLoggingIn(false);
    }
  }, []);

  const logout = useCallback(() => {
    setToken(null);
    setUser(null);
    setOrganization(null);
  }, []);

  const updateProfile = useCallback(async (payload: { fullName: string; phone?: string }) => {
    const { data } = await apiClient.patch('/auth/profile', payload);
    setUser(data.user);
    return data.user;
  }, []);

  const changePassword = useCallback(async (payload: { currentPassword: string; newPassword: string }) => {
    const { data } = await apiClient.patch('/auth/password', payload);
    return data;
  }, []);

  const updateOrganization = useCallback(
    async (payload: { name: string; phone?: string; address?: string }) => {
      const { data } = await apiClient.patch('/auth/organization', payload);
      setOrganization(data.organization);
      return data.organization;
    },
    [],
  );

  return {
    user,
    organization,
    checkingAuth,
    loggingIn,
    authError,
    login,
    logout,
    updateProfile,
    changePassword,
    updateOrganization,
  };
}
