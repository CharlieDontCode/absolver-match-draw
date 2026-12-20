/* Match Draw — Discord Activity bootstrap.
   Runs before app.js. In a normal browser it resolves { active: false } and
   does nothing. Inside a Discord Activity it performs the Embedded App SDK
   handshake and OAuth code flow, exchanges the code through the Supabase Edge
   Function, and hands app.js the magic-link token + Discord identity.

   Client ID is public. The Discord client secret lives only in Supabase Edge
   Function secrets (DISCORD_CLIENT_SECRET). */
(function () {
  'use strict';
  var params = new URLSearchParams(location.search || '');
  var inDiscord = /\.discordsays\.com$/i.test(location.hostname) ||
    params.has('frame_id') || params.has('instance_id') || params.has('launch_id');

  window.MATCH_DRAW_ACTIVITY_ACTIVE = inDiscord;

  if (!inDiscord) {
    window.MATCH_DRAW_ACTIVITY_READY = Promise.resolve({ active: false });
    return;
  }

  // Preserve Discord's handshake query params (frame_id, instance_id, launch_id, ...)
  // because app.js updates the URL while joining rooms.
  window.MATCH_DRAW_ACTIVITY_PARAMS = location.search || '';

  var cfg = window.MATCH_DRAW_CONFIG || {};
  var clientId = cfg.DISCORD_CLIENT_ID || '1583882819971846248';

  window.MATCH_DRAW_ACTIVITY_READY = (async function () {
    var sdkUrl = new URL('vendor/discord-embedded-app-sdk.js', document.baseURI).href;
    var mod = await import(sdkUrl);
    var DiscordSDK = mod.DiscordSDK;
    if (!DiscordSDK) throw new Error('Discord Activity SDK failed to load.');

    var sdk = new DiscordSDK(clientId);
    await sdk.ready();

    var auth = await sdk.commands.authorize({
      client_id: clientId,
      response_type: 'code',
      state: '',
      prompt: 'none',
      scope: ['identify', 'applications.commands', 'rpc.activities.write']
    });
    if (!auth || !auth.code) throw new Error('Discord authorization was not completed.');

    // /sb is mapped to the Supabase project in the Discord Developer Portal.
    var res = await fetch('/sb/functions/v1/discord-activity-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': cfg.SUPABASE_KEY || '' },
      body: JSON.stringify({ code: auth.code })
    });
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok || !data || !data.token_hash) {
      throw new Error((data && data.error) || 'Could not start your Discord session. Try closing and reopening the Activity.');
    }

    window.MATCH_DRAW_DISCORD_SDK = sdk;
    return {
      active: true,
      tokenHash: data.token_hash,
      email: data.email || '',
      discordUser: data.discord_user || null,
      supabaseUrl: location.origin + '/sb'
    };
  })();
})();
