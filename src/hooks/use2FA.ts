import { useState, useEffect, useCallback } from 'react';
import QRCode from 'qrcode';
import { supabase } from '../lib/supabase';
import { User } from '@supabase/supabase-js';
import { useAuthContext } from '../contexts/AuthContext';

/**
 * Two-factor settings as the browser is allowed to see them.
 *
 * The shared secret and the backup-code hashes are deliberately absent: they are
 * never selected by the client and all verification happens server-side in the
 * `setup-2fa` / `verify-2fa` functions.
 */
export interface TwoFactorSettings {
  user_id: string;
  is_enabled: boolean;
  updated_at: string | null;
}

const GENERIC_SETUP_ERROR = 'We could not complete that two-factor change. Please try again.';
const GENERIC_CODE_ERROR = 'That code is not valid. Please try again.';

type SetupAction = 'start' | 'confirm' | 'regenerate' | 'disable';

async function callSetupFunction(action: SetupAction, payload: Record<string, unknown> = {}) {
  const { data: sessionData } = await supabase.auth.getSession();
  const accessToken = sessionData.session?.access_token;

  if (!accessToken) {
    throw new Error(GENERIC_SETUP_ERROR);
  }

  let response: Response;
  try {
    response = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/setup-2fa`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action, ...payload }),
    });
  } catch (error) {
    console.error('2FA setup request failed:', error);
    throw new Error(GENERIC_SETUP_ERROR);
  }

  let body: Record<string, unknown> | null = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (!response.ok) {
    console.error('2FA setup rejected:', response.status, body);
    throw new Error(response.status === 400 ? GENERIC_CODE_ERROR : GENERIC_SETUP_ERROR);
  }

  return body ?? {};
}

export const use2FA = (userOverride?: User | null) => {
  const context = useAuthContext();
  const user = userOverride !== undefined ? userOverride : context.user;

  const [settings, setSettings] = useState<TwoFactorSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [qrCodeUrl, setQrCodeUrl] = useState<string>('');
  const [backupCodes, setBackupCodes] = useState<string[]>([]);

  const fetchSettings = useCallback(async () => {
    if (!user) {
      setSettings(null);
      setLoading(false);
      return;
    }

    try {
      const { data, error } = await supabase
        .from('user_2fa_settings')
        .select('user_id, is_enabled, updated_at')
        .eq('user_id', user.id)
        .maybeSingle();

      if (error) throw error;

      setSettings(data as TwoFactorSettings | null);
    } catch (error) {
      console.error('Error fetching 2FA settings:', error);
      setSettings(null);
    } finally {
      setLoading(false);
    }
  }, [user]);

  /**
   * Asks the server to mint a secret and hand back only a provisioning URI. The
   * secret itself never reaches this code, so it cannot be read out of the page.
   */
  const startSetup = useCallback(async () => {
    const body = await callSetupFunction('start');
    const otpauthUrl = typeof body.otpauthUrl === 'string' ? body.otpauthUrl : '';
    if (!otpauthUrl) throw new Error(GENERIC_SETUP_ERROR);

    try {
      const dataUrl = await QRCode.toDataURL(otpauthUrl);
      setQrCodeUrl(dataUrl);
    } catch (error) {
      console.error('Error generating QR code:', error);
      throw new Error(GENERIC_SETUP_ERROR);
    }

    return otpauthUrl;
  }, []);

  const confirmSetup = useCallback(async (code: string) => {
    const body = await callSetupFunction('confirm', { code });
    const codes = Array.isArray(body.backupCodes) ? (body.backupCodes as string[]) : [];
    setBackupCodes(codes);
    await fetchSettings();
    return codes;
  }, [fetchSettings]);

  const disable2FA = useCallback(async () => {
    await callSetupFunction('disable');
    setSettings(null);
    setQrCodeUrl('');
    setBackupCodes([]);
  }, []);

  const regenerateBackupCodes = useCallback(async () => {
    const body = await callSetupFunction('regenerate');
    const codes = Array.isArray(body.backupCodes) ? (body.backupCodes as string[]) : [];
    setBackupCodes(codes);
    return codes;
  }, []);

  useEffect(() => {
    fetchSettings();
  }, [fetchSettings]);

  return {
    settings,
    loading,
    qrCodeUrl,
    backupCodes,
    isEnabled: settings?.is_enabled || false,
    startSetup,
    confirmSetup,
    disable2FA,
    regenerateBackupCodes,
    fetchSettings,
  };
};
