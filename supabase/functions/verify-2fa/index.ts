import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'npm:@supabase/supabase-js@2.49.1';
import { authenticator } from 'npm:otplib@12.0.1';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const admin = createClient(
  Deno.env.get('SUPABASE_URL') ?? '',
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
);

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405);
  }

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return json({ error: 'Not authenticated' }, 401);
    }

    const token = authHeader.slice('Bearer '.length);
    const { data: userData, error: userError } = await admin.auth.getUser(token);
    if (userError || !userData?.user) {
      return json({ error: 'Not authenticated' }, 401);
    }
    const userId = userData.user.id;

    let body: { code?: unknown; type?: unknown };
    try {
      body = await req.json();
    } catch {
      return json({ error: 'Invalid request' }, 400);
    }

    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const type = body.type === 'backup' ? 'backup' : 'totp';

    if (!code || code.length > 64) {
      return json({ error: 'Invalid request' }, 400);
    }

    const { data: settings, error: settingsError } = await admin
      .from('user_2fa_settings')
      .select('secret, is_enabled, backup_codes')
      .eq('user_id', userId)
      .maybeSingle();

    if (settingsError || !settings || !settings.is_enabled) {
      return json({ verified: false }, 200);
    }

    if (type === 'backup') {
      const hashed = await sha256Hex(code.toUpperCase());
      const existing: string[] = settings.backup_codes ?? [];
      if (!existing.includes(hashed)) {
        return json({ verified: false }, 200);
      }

      // Atomic claim: the row is only updated while it still contains the code,
      // so two concurrent redemptions cannot both succeed.
      const remaining = existing.filter((c) => c !== hashed);
      const { data: claimed, error: claimError } = await admin
        .from('user_2fa_settings')
        .update({ backup_codes: remaining })
        .eq('user_id', userId)
        .contains('backup_codes', [hashed])
        .select('user_id');

      if (claimError || !claimed || claimed.length === 0) {
        return json({ verified: false }, 200);
      }

      return json({ verified: true }, 200);
    }

    const verified = (() => {
      try {
        return authenticator.verify({ token: code, secret: settings.secret });
      } catch {
        return false;
      }
    })();

    return json({ verified }, 200);
  } catch (error) {
    console.error('verify-2fa error:', error);
    return json({ error: 'Verification failed' }, 500);
  }
});
