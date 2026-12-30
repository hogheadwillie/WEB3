import { createClient } from 'npm:@supabase/supabase-js@2.39.7';
import { authenticator } from 'npm:otplib@12.0.1';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Client-Info, Apikey',
};

const PBKDF2_ITERATIONS = 210000;
const CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const CODE_LENGTH = 10;
const CODE_COUNT = 10;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function generateBackupCode(): string {
  const bytes = new Uint8Array(CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

async function hashBackupCode(code: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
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
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toBase64(salt)}$${toBase64(new Uint8Array(bits))}`;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405);
  }

  try {
    const authHeader = req.headers.get('Authorization') ?? '';
    const token = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      return json({ error: 'Authentication required' }, 401);
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: userData, error: userError } = await admin.auth.getUser(token);
    if (userError || !userData.user) {
      return json({ error: 'Authentication required' }, 401);
    }
    const user = userData.user;

    const body = await req.json().catch(() => null);
    const action = typeof body?.action === 'string' ? body.action : '';

    if (action === 'start') {
      const secret = authenticator.generateSecret();
      const otpauthUrl = authenticator.keyuri(user.email ?? user.id, 'QuantumSecure', secret);

      const { error } = await admin
        .from('user_2fa_settings')
        .upsert(
          { user_id: user.id, secret, is_enabled: false, backup_codes: [] },
          { onConflict: 'user_id' },
        );

      if (error) {
        console.error('Error starting 2FA enrollment:', error);
        return json({ error: 'Could not start two-factor setup' }, 500);
      }

      // The provisioning URI is returned once, so the authenticator app can be
      // enrolled. It is never readable again afterwards.
      return json({ otpauthUrl });
    }

    if (action === 'confirm') {
      const code = typeof body?.code === 'string' ? body.code.trim() : '';
      if (!code) {
        return json({ error: 'Invalid verification code' }, 400);
      }

      const { data: settings, error: readError } = await admin
        .from('user_2fa_settings')
        .select('secret')
        .eq('user_id', user.id)
        .maybeSingle();

      if (readError || !settings?.secret) {
        return json({ error: 'Start two-factor setup first' }, 400);
      }

      let valid = false;
      try {
        valid = authenticator.check(code, settings.secret);
      } catch (error) {
        console.error('Error checking TOTP code:', error);
      }

      if (!valid) {
        return json({ error: 'Invalid verification code' }, 400);
      }

      const codes = Array.from({ length: CODE_COUNT }, () => generateBackupCode());
      const hashed = await Promise.all(codes.map(hashBackupCode));

      const { error: enableError } = await admin
        .from('user_2fa_settings')
        .update({ is_enabled: true, backup_codes: hashed })
        .eq('user_id', user.id);

      if (enableError) {
        console.error('Error enabling 2FA:', enableError);
        return json({ error: 'Could not enable two-factor sign-in' }, 500);
      }

      // Plaintext codes are shown once and only ever stored as salted hashes.
      return json({ backupCodes: codes });
    }

    if (action === 'regenerate') {
      const { data: settings } = await admin
        .from('user_2fa_settings')
        .select('is_enabled')
        .eq('user_id', user.id)
        .maybeSingle();

      if (settings?.is_enabled !== true) {
        return json({ error: 'Two-factor sign-in is not enabled' }, 400);
      }

      const codes = Array.from({ length: CODE_COUNT }, () => generateBackupCode());
      const hashed = await Promise.all(codes.map(hashBackupCode));

      const { error } = await admin
        .from('user_2fa_settings')
        .update({ backup_codes: hashed })
        .eq('user_id', user.id);

      if (error) {
        console.error('Error regenerating backup codes:', error);
        return json({ error: 'Could not create new backup codes' }, 500);
      }

      return json({ backupCodes: codes });
    }

    if (action === 'disable') {
      const { error } = await admin
        .from('user_2fa_settings')
        .delete()
        .eq('user_id', user.id);

      if (error) {
        console.error('Error disabling 2FA:', error);
        return json({ error: 'Could not turn off two-factor sign-in' }, 500);
      }

      return json({ disabled: true });
    }

    return json({ error: 'Unknown action' }, 400);
  } catch (error) {
    console.error('setup-2fa failure:', error);
    return json({ error: 'Two-factor setup failed' }, 500);
  }
});
