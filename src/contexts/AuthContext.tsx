import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { User } from '@supabase/supabase-js';
import { supabase } from '../lib/supabase';

interface PendingCredentials {
  email: string;
  password: string;
}

export interface AuthContextValue {
  user: User | null;
  loading: boolean;
  requires2FA: boolean;
  pendingEmail: string | null;
  signUp: (email: string, password: string) => Promise<{ error: { message: string } | null }>;
  signIn: (email: string, password: string) => Promise<{ error: { message: string } | null }>;
  complete2FALogin: (code: string, useBackupCode: boolean) => Promise<{ error: { message: string } | null }>;
  cancel2FALogin: () => void;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const GENERIC_SIGNIN_ERROR = 'We could not sign you in. Please check your details and try again.';

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [requires2FA, setRequires2FA] = useState(false);
  const [pendingEmail, setPendingEmail] = useState<string | null>(null);
  const pendingCredentials = useRef<PendingCredentials | null>(null);

  useEffect(() => {
    let active = true;

    supabase.auth.getSession().then(({ data: { session } }) => {
      if (!active) return;
      setUser(session?.user ?? null);
      setLoading(false);
    });

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setUser(session?.user ?? null);
      setLoading(false);
    });

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, []);

  const clearPending = () => {
    pendingCredentials.current = null;
    setPendingEmail(null);
    setRequires2FA(false);
  };

  const check2FARequired = async (userId: string): Promise<boolean> => {
    try {
      const { data, error } = await supabase
        .from('user_2fa_settings')
        .select('is_enabled')
        .eq('user_id', userId)
        .maybeSingle();

      if (error) {
        console.error('Error checking 2FA requirement:', error);
        return false;
      }

      return data?.is_enabled === true;
    } catch (error) {
      console.error('Error checking 2FA requirement:', error);
      return false;
    }
  };

  const signUp: AuthContextValue['signUp'] = async (email, password) => {
    const { error } = await supabase.auth.signUp({ email, password });
    if (error) {
      console.error('Sign up error:', error);
      return { error: { message: 'We could not create your account right now. Please try again.' } };
    }
    return { error: null };
  };

  const signIn: AuthContextValue['signIn'] = async (email, password) => {
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });

    if (error || !data.user) {
      if (error) console.error('Sign in error:', error);
      return { error: { message: GENERIC_SIGNIN_ERROR } };
    }

    const needs2FA = await check2FARequired(data.user.id);

    if (needs2FA) {
      // The password alone must never leave a usable session behind: tear the
      // session down and keep the credentials in memory only until the second
      // factor is verified server-side.
      await supabase.auth.signOut();
      setUser(null);
      pendingCredentials.current = { email, password };
      setPendingEmail(email);
      setRequires2FA(true);
      return { error: null };
    }

    return { error: null };
  };

  const complete2FALogin: AuthContextValue['complete2FALogin'] = async (code, useBackupCode) => {
    const credentials = pendingCredentials.current;
    if (!credentials) {
      return { error: { message: 'Your sign-in attempt expired. Please sign in again.' } };
    }

    try {
      const response = await fetch(
        `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/verify-2fa`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}`,
          },
          body: JSON.stringify({
            email: credentials.email,
            password: credentials.password,
            code,
            useBackupCode,
          }),
        }
      );

      const body = await response.json().catch(() => null);

      if (!response.ok || !body?.access_token || !body?.refresh_token) {
        return { error: { message: 'That code is not valid. Please try again.' } };
      }

      const { error: sessionError } = await supabase.auth.setSession({
        access_token: body.access_token,
        refresh_token: body.refresh_token,
      });

      if (sessionError) {
        console.error('Error establishing session:', sessionError);
        return { error: { message: 'We could not finish signing you in. Please try again.' } };
      }

      clearPending();
      return { error: null };
    } catch (error) {
      console.error('Error verifying second factor:', error);
      return { error: { message: 'We could not verify that code. Please try again.' } };
    }
  };

  const cancel2FALogin = () => {
    clearPending();
    void supabase.auth.signOut();
  };

  const signOut = async () => {
    clearPending();
    const { error } = await supabase.auth.signOut();
    if (error) console.error('Sign out error:', error);
    setUser(null);
  };

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      loading,
      requires2FA,
      pendingEmail,
      signUp,
      signIn,
      complete2FALogin,
      cancel2FALogin,
      signOut,
    }),
    [user, loading, requires2FA, pendingEmail]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export const useAuthContext = (): AuthContextValue => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return context;
};
