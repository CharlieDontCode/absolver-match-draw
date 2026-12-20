// Match Draw — Discord Activity token exchange and session bridge.
// POST { code } -> exchanges Discord OAuth code, maps the Discord user to a
// Supabase auth user, and returns a magic-link token hash the Activity uses to
// create a normal Supabase session. No user secrets are stored server-side.
//
// Required Edge Function secrets:
//   DISCORD_CLIENT_SECRET (never commit / never expose to the browser)
// Optional:
//   DISCORD_CLIENT_ID (defaults to the Match Draw Activity application ID)
// Auto-injected by Supabase Edge Functions (no manual secret needed):
//   SUPABASE_URL, SUPABASE_SECRET_KEYS (JSON dictionary of secret API keys)
//   or legacy SUPABASE_SERVICE_ROLE_KEY. Optional custom fallback:
//   MATCH_DRAW_SERVICE_KEY (if the built-in keys are unavailable).
//
// Deploy with JWT verification disabled (browsers call this before they have a
// Supabase session): `supabase functions deploy discord-activity-token --no-verify-jwt`.

import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';

const DEFAULT_CLIENT_ID = '1583882819971846248';
const LINK_TABLE = 'discord_activity_links';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function resolveServerKey(): string | undefined {
  // Supabase reserves the SUPABASE_ prefix for built-in secrets. New projects
  // receive SUPABASE_SECRET_KEYS as a JSON dictionary of secret API keys;
  // legacy projects may still expose SUPABASE_SERVICE_ROLE_KEY or
  // SUPABASE_SECRET_KEY. A custom MATCH_DRAW_SERVICE_KEY is also supported.
  const direct = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ||
    Deno.env.get('SUPABASE_SECRET_KEY') ||
    Deno.env.get('MATCH_DRAW_SERVICE_KEY');
  if (direct) return direct;
  const raw = Deno.env.get('SUPABASE_SECRET_KEYS');
  if (!raw) return undefined;
  if (raw.trim().startsWith('sb_secret_')) return raw.trim();
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.default === 'string' && parsed.default) return parsed.default;
      const values = Object.values(parsed).filter((v): v is string => typeof v === 'string' && v.length > 0);
      if (values.length) return values[0];
    }
  } catch {
    // Fall through to the missing-key error below.
  }
  return undefined;
}

function cleanDisplayName(discordUser: Record<string, unknown>): string {
  const raw = String(discordUser.global_name || discordUser.username || '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  return raw.slice(0, 24) || 'Player';
}

function syntheticEmail(discordUserId: string): string {
  return `discord-${discordUserId}@users.example.com`;
}

async function findUserByEmail(admin: SupabaseClient, email: string) {
  const target = email.toLowerCase();
  // Normally the link table finds the user. This fallback only runs if a
  // previous first-run created the auth user but not the link row.
  for (let page = 1; page <= 10; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const users = data?.users || [];
    const found = users.find((u) => (u.email || '').toLowerCase() === target);
    if (found) return found;
    if (users.length < 1000) break;
  }
  return null;
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);

  let code = '';
  try {
    const body = await req.json();
    code = typeof body?.code === 'string' ? body.code.trim() : '';
  } catch {
    return json({ error: 'Invalid request body.' }, 400);
  }
  if (!code) return json({ error: 'Missing Discord authorization code.' }, 400);

  const clientId = Deno.env.get('DISCORD_CLIENT_ID') || DEFAULT_CLIENT_ID;
  const clientSecret = Deno.env.get('DISCORD_CLIENT_SECRET');
  if (!clientSecret) {
    return json({ error: 'DISCORD_CLIENT_SECRET is not configured on the server.' }, 500);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = resolveServerKey();
  if (!supabaseUrl || !serviceKey) {
    return json({ error: 'Supabase server credentials are not configured for this function.' }, 500);
  }

  try {
    // 1. Exchange the one-time code for a Discord access token.
    const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'authorization_code',
        code,
      }),
    });
    const tokenData = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenData.access_token) {
      console.error('Discord token exchange failed', tokenRes.status, tokenData);
      return json({ error: 'Discord authorization failed. Close and reopen the Activity to try again.' }, 401);
    }

    // 2. Read the Discord user tied to that token.
    const userRes = await fetch('https://discord.com/api/users/@me', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const discordUser = await userRes.json().catch(() => ({}));
    if (!userRes.ok || !discordUser.id) {
      console.error('Discord user lookup failed', userRes.status, discordUser);
      return json({ error: 'Could not read your Discord profile.' }, 401);
    }
    const discordUserId = String(discordUser.id);
    if (!/^[0-9]{5,25}$/.test(discordUserId)) {
      return json({ error: 'Unexpected Discord user id.' }, 400);
    }

    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    // 3. Find or create the linked Supabase user.
    const linkRes = await admin
      .from(LINK_TABLE)
      .select('user_id')
      .eq('discord_user_id', discordUserId)
      .maybeSingle();
    if (linkRes.error) throw linkRes.error;

    let userId: string | null = linkRes.data?.user_id || null;
    const email = syntheticEmail(discordUserId);

    if (!userId) {
      let existing = await findUserByEmail(admin, email);
      if (!existing) {
        const created = await admin.auth.admin.createUser({
          email,
          email_confirm: true,
          user_metadata: {
            discord_user_id: discordUserId,
            discord_username: discordUser.username || null,
            discord_display_name: cleanDisplayName(discordUser),
            discord_avatar: discordUser.avatar || null,
          },
        });
        if (created.error || !created.data?.user) {
          // A concurrent launch may have created it; retry by email/link.
          existing = await findUserByEmail(admin, email);
          if (!existing) {
            console.error('Supabase createUser failed', created.error);
            throw new Error('Could not create your player account.');
          }
        } else {
          existing = created.data.user;
        }
      }
      userId = existing.id;

      const discordUsername = String(discordUser.username || '').trim().toLowerCase() || null;
      const discordGlobalName = discordUser.global_name ? String(discordUser.global_name) : null;
      const insertRes = await admin
        .from(LINK_TABLE)
        .insert({
          discord_user_id: discordUserId,
          user_id: userId,
          discord_username: discordUsername,
          discord_global_name: discordGlobalName,
        });
      if (insertRes.error) {
        const retry = await admin
          .from(LINK_TABLE)
          .select('user_id')
          .eq('discord_user_id', discordUserId)
          .maybeSingle();
        if (retry.error) throw retry.error;
        if (!retry.data?.user_id) throw insertRes.error;
        userId = retry.data.user_id;
      }
    }

    const seen = await admin
      .from(LINK_TABLE)
      .update({
        last_seen_at: new Date().toISOString(),
        discord_username: String(discordUser.username || '').trim().toLowerCase() || null,
        discord_global_name: discordUser.global_name ? String(discordUser.global_name) : null,
      })
      .eq('discord_user_id', discordUserId);
    if (seen.error) console.warn('Could not update last_seen_at', seen.error);

    // 4. Mint a one-time magic-link token. The browser immediately exchanges
    //    it with supabase.auth.verifyOtp({ token_hash, type: 'magiclink' }).
    const link = await admin.auth.admin.generateLink({ type: 'magiclink', email });
    const props = link.data?.properties as { hashed_token?: string } | undefined;
    const hashedToken = props?.hashed_token;
    if (link.error || !hashedToken) {
      console.error('generateLink failed', link.error);
      throw new Error('Could not create your Match Draw session.');
    }

    return json({
      ok: true,
      token_hash: hashedToken,
      email,
      discord_user: {
        id: discordUserId,
        username: discordUser.username || '',
        global_name: discordUser.global_name || discordUser.username || '',
        display_name: cleanDisplayName(discordUser),
        avatar: discordUser.avatar || null,
      },
    });
  } catch (err) {
    console.error('discord-activity-token error', err);
    return json({ error: 'Could not start your Discord session. Try closing and reopening the Activity.' }, 500);
  }
});
