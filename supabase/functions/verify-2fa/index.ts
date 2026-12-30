import { createClient } from 'npm:@supabase/supabase-js@2.39.7';
import { authenticator } from 'npm:otplib@12.0.1';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Client-Info, Apikey',
};

const PBKDF2_ITERATIONS = 210000;

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function fromBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function pbkdf2(code: string, salt: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(code),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS },
    key,
    256,
  );
  return new Uint8Array(bits);
}

async function matchesStoredCode(candidate: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  if (!Number.isFinite(iterations) || iterations < 1000) return false;

  const salt = fromBase64(parts[2]);
  const expected = fromBase64(parts[3]);

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(candidate),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    key,
    expected.length * 8,
  );
  return timingSafeEqual(new Uint8Array(bits), expected);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

  // A single generic failure body for every rejection: the caller learns only
  // that the attempt failed, never whether the account, the password or the
  // code was the part that did not match.
  const rejected = () => json({ error: 'Verification failed' }, 401);

  let sessionClient: ReturnType<typeof createClient> | null = null;

  try {
    const body = await req.json().catch(() => null);
    const email = typeof body?.email === 'string' ? body.email.trim() : '';
    const password = typeof body?.password === 'string' ? body.password : '';
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    const useBackupCode = body?.useBackupCode === true;

    if (!email || !password || !code) {
      return rejected();
    }

    sessionClient = createClient(supabaseUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: signIn, error: signInError } = await sessionClient.auth.signInWithPassword({
      email,
      password,
    });

    if (signInError || !signIn.session || !signIn.user) {
      return rejected();
    }

    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: settings, error: settingsError } = await admin
      .from('user_2fa_settings')
      .select('secret, is_enabled, backup_codes')
      .eq('user_id', signIn.user.id)
      .maybeSingle();

    if (settingsError) {
      console.error('Error loading 2FA settings:', settingsError);
      await sessionClient.auth.signOut();
      return json({ error: 'Verification failed' }, 500);
    }

    if (!settings || settings.is_enabled !== true) {
      // Nothing to verify; the password alone is the full factor set.
      return json({
        access_token: signIn.session.access_token,
        refresh_token: signIn.session.refresh_token,
      });
    }

    let verified = false;

    if (useBackupCode) {
      const stored: string[] = Array.isArray(settings.backup_codes) ? settings.backup_codes : [];
      const normalized = code.toUpperCase().replace(/[^A-Z2-7]/g, '');

      let matchIndex = -1;
      for (let i = 0; i < stored.length; i++) {
        if (await matchesStoredCode(normalized, stored[i])) {
          matchIndex = i;
          break;
        }
      }

      if (matchIndex >= 0) {
        const matched = stored[matchIndex];
        const remaining = stored.filter((_, i) => i !== matchIndex);
        // Atomic claim: the update only lands while this exact hash is still
        // present in the array, so two concurrent callers cannot both spend it.
        const { data: claimed, error: claimError } = await admin
          .from('user_2fa_settings')
          .update({ backup_codes: remaining })
          .eq('user_id', signIn.user.id)
          .contains('backup_codes', [matched])
          .select('user_id');

        if (claimError) {
          console.error('Error claiming backup code:', claimError);
        }
        verified = !claimError && Array.isArray(claimed) && claimed.length === 1;
      }
    } else {
      try {
        verified = authenticator.check(code, settings.secret);
      } catch (error) {
        console.error('Error checking TOTP code:', error);
        verified = false;
      }
    }

    if (!verified) {
      await sessionClient.auth.signOut();
      return rejected();
    }

    return json({
      access_token: signIn.session.access_token,
      refresh_token: signIn.session.refresh_token,
    });
  } catch (error) {
    console.error('verify-2fa failure:', error);
    if (sessionClient) {
      await sessionClient.auth.signOut().catch(() => undefined);
    }
    return json({ error: 'Verification failed' }, 500);
  }
});
