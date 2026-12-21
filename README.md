# Match Draw — Absolver community matchmaking

A shared, real-time matchmaking lobby for the Absolver community. It replaces the single-browser `match_draw.html` tool with a hosted lobby where players join from their own PCs, ready up, get paired, swap Steam friend codes and confirm the result together.

**Live site:** [charliedontcode.github.io/absolver-match-draw](https://charliedontcode.github.io/absolver-match-draw/)  
**Repository:** [github.com/CharlieDontCode/absolver-match-draw](https://github.com/CharlieDontCode/absolver-match-draw)

> Unofficial fan-made community tool. Not affiliated with or endorsed by Sloclap or Devolver Digital. Absolver is © Sloclap / Devolver Digital. Mask icons were extracted from the Absolver Wiki (Fextralife) for profile pictures; see Credits.

---

## What it does

- **Create or join a room** with a 6-character code or invite link. When creating, choose the room's **First to** target (1–10 wins, default 3), **Region** (defaults to **All regions**), **Platform** (defaults to your player-card platform), **Game mod** (defaults to **Vanilla**), and **Visibility**: **Public** (eye icon, the default) lists the room in the expandable **Public rooms** panel on the home page so anyone can join from there, while **Private** (slashed-eye icon) is code/invite only. Hosts can switch visibility at any time from the host controls. Scoring rules and host result checks follow that room's target.
- **Duplicate names get numbered automatically** — if `Alex` is already in the room, the next `Alex` joins as `Alex (1)`, then `Alex (2)`, and so on. This applies to players joining by code and to seats the host adds by invite.
- **Persistent local player profile** — display name, required **Region** (`NA`, `EU`, `ASIA`, `OCE`, `LATAM`, `RU`, `CN`), **Platform** (`PC`, `PS`, `XBOX`) and **Game mod** (`REDUX`, `PLUS`, `VANILLA`) tags, optional Steam friend code, and an optional **Absolver mask avatar** from the built-in mask picker (86 masks with search). Profiles are saved to your browser identity; no email or password. Mask choices persist once migration `0006_avatar_rooms_race.sql` is applied; tags are stored and enforced by `0011_region_platform_mod_tags.sql`, and `CN` is added by `0012_cn_region.sql`.
- **Status module & match alert:** your status card includes a queue clock: a large pairing countdown when automatic pairing is running, and **Waiting for a match** with an animated diamond loader while queued. When a match is found, a bottom-right **You got a match!** popup appears and a soft ping plays; the speaker toggle in the top bar or popup mutes/unmutes it (saved in localStorage). Active matches on the floor show their start time and a live elapsed timer that updates every second.
- **Two matchmaking modes** (rooms start in **Automatic**; host can switch):
  - **Manual** — players press **Ready**; the host selects two Ready players (including themselves) and presses **Pair selected**. There is no random draw.
  - **Automatic queue** (default) — Ready players collect for a 12-second window (host can press **Pair now** to run immediately), then the smart pairing engine pairs everyone it can.
- **Smart pairing options** (Automatic mode, host toggles, both ON by default):
  - **New opponents first** — strongly prefers pairs who have never played each other in this session; also prefers giving games to players with fewer matches.
  - **Balance by hidden Elo** — a private rating rebuilt from confirmed matches in this session only (starts at 1000, Elo K=24, voided matches excluded, host-confirmed results included). Other players never see ratings; the host can view every active player's Elo via the host-only `api_host_get_ratings` function, shown as small **Elo** chips next to player names and in active-match rows.
  - With both on, fresh opponents come first and hidden Elo breaks ties. With no options on, it falls back to FIFO Ready order.
  - For odd Ready counts, the player with the most games that session sits out; ties go to the latest Ready.
- **Ready means available to be matched now.** It is required in both modes, and every player must set their region, platform and game mod tags in the player card first.
- **Region / Platform / Game mod tags** appear as colored capsules to the right of each player's name. A player can only ready up when their tags match the room:
  - **Region:** `NA`, `EU`, `ASIA` (pink capsule), `OCE`, `LATAM`, `RU`, `CN` (China, red capsule). Rooms default to **ALL REGIONS** (any region accepted); otherwise mismatched players are automatically placed in the **Breakroom** and cannot ready up. On non-ALL rooms the host can enable **Cross-region** play to allow every region, and disabling it moves mismatched pool/ready players to the Breakroom.
  - **Platform:** `PC`, `PS`, `XBOX`. Platform must match the room (defaults to the host's platform); there is no cross-platform toggle, and mismatched players remain in the Breakroom.
  - **Game mod:** `REDUX`, `PLUS`, `VANILLA`. The room mod must match the player's mod tag (rooms default to `VANILLA`).
- **Host controls:** switch mode, pair Ready players, run Pair now / adjust smart-pairing toggles, toggle room visibility and cross-region play (non-ALL rooms), add a named invite seat with a claim code/link, move players to the Breakroom and back, remove players, make another player host, void matches (with an optional reason), end the session. Host **End room**, player **Leave room** and matched **Forfeit & leave** are solid red buttons with white text.
- **Your match panel:** opponent name, opponent's Steam friend code (only shown to the matched opponent while the match is active), score entry, and a **Forfeit & leave** button for non-host players.
- **Auto-forfeit on leave:** if a matched player leaves the room or closes the Discord Activity, their active/disputed match is completed as a **Forfeit** — the opponent is awarded the win and the result counts in standings and hidden Elo. Hosts can still alter a forfeit into a score or void it; closing the Activity as host also forfeits any active match, then hands off host or ends an otherwise empty room.
- **Connection check:** a **Check connection** button in the match panel runs a small WebRTC data-channel ping directly between the two matched browsers and shows average / min–max latency and jitter for both players. See caveats below.
- **Two-player score confirmation:** both players submit their own and the opponent's score. Matching entries confirm the match; different entries become **Score mismatch** so both can correct and resubmit. The room's **First to X** target sets the valid scores (winner has exactly X, opponent fewer than X; default 3).
- **Host result confirmation / override:** the host can click **Set result** (active match), **Confirm result** (score mismatch), or **Edit** (confirmed match in history) to enter or alter the final score. This resolves disputes, finalizes a match early, or corrects a confirmed score; standings recalculate immediately and the result is marked as confirmed by the host.
- **Voluntary breakroom:** any player can press **Take a break** to move themselves to the Breakroom and **I’m back** to return. The host can also move players to the Breakroom or bring them back.
- **History & standings:** current session standings, session history in the lobby, and past-session history from the home screen with match detail dialogs. Hosts can download a session CSV.
- **Lobby chat:** every seated player can message the lobby (up to 400 characters). Messages are stored per session and pushed live. Any message from the current host is visually highlighted with a gold-accented card and a **HOST** badge.
- **Announcements:** a dedicated live feed announces every match made in the session (“PingHost vs BrowserHost — New match”), newest first, visible to the whole lobby.
- **Live presence:** online count using Realtime Presence; lobby state updates over Postgres Changes, with a polling fallback.
- **Breakroom:** players on a break stay in the room and show in the Breakroom list but cannot be matched.

## How a typical night flows

1. Host opens the site, sets a display name, and creates a session.
2. Players open the link or enter the session code, set their profile, and join.
3. Everyone who wants to play presses **Ready** (or the host adds invite seats for players to claim).
4. Manual: host selects two Ready players and pairs them. Automatic: Ready players collect for 12 seconds (host may press Pair now), then the smart engine pairs them.
5. Both players see each other's Steam friend codes in the match panel, add each other on Steam, and play.
6. Each player submits the score. When both entries agree, the match is **Confirmed**, both return to the pool as not ready, and standings update.
7. Host ends the session when finished. Past sessions stay in each player's history.

## Stack

- **Frontend:** static `index.html`, `styles.css`, `app.js`, `masks.js`, `activity-bridge.js` on GitHub Pages. No build step. `@supabase/supabase-js` v2.120.1 is vendored in `vendor/supabase.js`; the Discord Embedded App SDK v2.5.0 is vendored in `vendor/discord-embedded-app-sdk.js`. Fonts (Manrope, Bodoni Moda, IBM Plex Mono, plus Instrument Serif only for the all-caps `DRAW A MATCH!` hero title), the logo, and the tiled triangle background texture are served locally. The site layout is uniformly scaled to 1.1×.
- **Discord Activity (optional):** the same site runs inside Discord via the Embedded App SDK. `activity-bridge.js` performs the handshake/OAuth and gets a Supabase session from the `discord-activity-token` Edge Function; the website remains anonymous-auth in a normal browser.
- **Backend:** Supabase free tier — Postgres, anonymous auth, Row Level Security, RPC functions and Realtime.
- **Config:** `config.js` holds the Supabase project URL and **publishable** key. That key is designed to be public; access control lives in RLS and RPCs. Never put the `service_role`/secret key or database password in this repo.

## Repository layout

```
index.html                         single-page app shell
privacy.html                       Privacy Policy page
terms.html                         Terms of Service page
styles.css                         responsive UI
app.js                             lobby, realtime, actions, dialogs
activity-bridge.js                 Discord Activity handshake, OAuth and session bridge
masks.js                           generated list of Absolver mask icons
config.js                          public Supabase URL + publishable key + public site URL + Discord client ID
vendor/supabase.js                 Supabase JS client (vendored)
vendor/discord-embedded-app-sdk.js Discord Embedded App SDK 2.5.0 (vendored, MIT)
assets/fonts/                      local web fonts (Manrope, Instrument Serif, IBM Plex Mono, Bodoni Moda)
assets/logo.png                    site brand mark (top bar)
assets/favicon.png                 favicon badge using the brand mark
assets/app-icon.png                512×512 square app/Activity icon (Discord upload)
assets/discord-background.png      1024×576 Discord Activity background overlay art
assets/discord-cover.png           1024×576 Discord Activity cover art
assets/masks/                      mask icons extracted from the Absolver Wiki (Fextralife) + manifest.json
assets/pattern-triangles.webp      faint tiled site/hero texture
supabase/migrations/0001_init.sql  tables, RLS, RPCs, realtime publication
supabase/migrations/0002_names_and_host_results.sql  numbered names, host result override, soft contact close
supabase/migrations/0003_lobby_chat.sql              chat table, RLS, send function, realtime publication
supabase/migrations/0004_smart_manual_pairing.sql    auto queue window, smart pairing options, host-only manual pairing
supabase/migrations/0005_host_elo.sql                host-only hidden Elo lookup function
supabase/migrations/0006_avatar_rooms_race.sql       profile mask avatar, room creation with first-to-X, room avatar lookup
supabase/migrations/0007_discord_activity.sql        server-only Discord user ↔ Supabase user links for the Activity
supabase/migrations/0008_activity_quit_resume.sql    Activity quit auto-leave and active-room resume helpers
supabase/migrations/0009_public_private_rooms.sql    public/private room visibility, public room directory and join
supabase/migrations/0010_auto_forfeit_on_leave.sql    auto-forfeit active match when a player leaves or closes the Activity
supabase/migrations/0011_region_platform_mod_tags.sql region/platform/game-mod tags, room tag rules, cross-region toggle
supabase/migrations/0012_cn_region.sql                 CN (China) region tag and updated profile/room validation
supabase/migrations/0013_admin_cosmetics.sql            admin allowlist, admin search/edit RPCs, titles, skins and reserved avatar frames
supabase/migrations/0014_titles_achievements.sql         achievement titles, two-title display picker, room stay tracking, admin rooms and auto-end
supabase/migrations/0015_reset_non_admin_titles.sql      one-off wipe of non-admin custom titles, achievement claims and title selections
supabase/migrations/0016_admin_grant_achievements.sql    admin RPC to grant or revoke achievement titles for players
supabase/migrations/0017_new_titles.sql                  three mystery + three visible achievements, new title styles and eligibility rules
supabase/migrations/0018_avatar_frames.sql                avatar frame achievements (Christmas Hat, Cat Ears), equip selection and admin frame grants
admin.html / admin.js / admin.css                       Discord Activity-only admin page for player cards, cosmetics, titles and rooms
assets/fonts/*.woff2 / OFL-*.txt / LICENSE-Ultra.txt    Self-hosted display fonts and licenses (Playball, Ultra, Almendra, Borel, Pirata One, Comic Neue, etc.)
supabase/functions/discord-activity-token/index.ts   Edge Function: Discord OAuth code exchange + Supabase session bridge
.nojekyll                          serve files as-is on GitHub Pages
```

## Supabase setup (already applied to this project)

1. Create a Supabase project.
2. Open **SQL Editor → New query**, paste [`supabase/migrations/0001_init.sql`](supabase/migrations/0001_init.sql), and run it.
3. Run [`supabase/migrations/0002_names_and_host_results.sql`](supabase/migrations/0002_names_and_host_results.sql), [`supabase/migrations/0003_lobby_chat.sql`](supabase/migrations/0003_lobby_chat.sql), [`supabase/migrations/0004_smart_manual_pairing.sql`](supabase/migrations/0004_smart_manual_pairing.sql), [`supabase/migrations/0005_host_elo.sql`](supabase/migrations/0005_host_elo.sql), [`supabase/migrations/0006_avatar_rooms_race.sql`](supabase/migrations/0006_avatar_rooms_race.sql), [`supabase/migrations/0007_discord_activity.sql`](supabase/migrations/0007_discord_activity.sql), [`supabase/migrations/0008_activity_quit_resume.sql`](supabase/migrations/0008_activity_quit_resume.sql), [`supabase/migrations/0009_public_private_rooms.sql`](supabase/migrations/0009_public_private_rooms.sql), [`supabase/migrations/0010_auto_forfeit_on_leave.sql`](supabase/migrations/0010_auto_forfeit_on_leave.sql) and [`supabase/migrations/0011_region_platform_mod_tags.sql`](supabase/migrations/0011_region_platform_mod_tags.sql) and [`supabase/migrations/0012_cn_region.sql`](supabase/migrations/0012_cn_region.sql) and [`supabase/migrations/0013_admin_cosmetics.sql`](supabase/migrations/0013_admin_cosmetics.sql) and [`supabase/migrations/0014_titles_achievements.sql`](supabase/migrations/0014_titles_achievements.sql) and [`supabase/migrations/0015_reset_non_admin_titles.sql`](supabase/migrations/0015_reset_non_admin_titles.sql) and [`supabase/migrations/0016_admin_grant_achievements.sql`](supabase/migrations/0016_admin_grant_achievements.sql) and [`supabase/migrations/0017_new_titles.sql`](supabase/migrations/0017_new_titles.sql) and [`supabase/migrations/0018_avatar_frames.sql`](supabase/migrations/0018_avatar_frames.sql) the same way. (Migrations 0001?0013 are already applied to this project; 0011 adds profile/room/seat region, platform and game-mod tags, enforces matching tags for readying up and auto-breaks mismatched players, adds the host cross-region toggle, and updates `api_save_profile_v2()`, `api_create_room()`, `api_join_session()`, `api_claim_invite()`, `api_set_ready()`, `api_set_break()` and `api_list_public_rooms()`. 0012 adds the `CN` (China) region tag to profile, room and seat checks and updates `api_save_profile_v2()` and `api_create_room()` validation. 0013 adds Discord username tracking on activity links, the `chrl1ee` admin allowlist, `admin_users`, `profile_cosmetics` (title, title style, avatar skin URL and reserved avatar frame URL), admin search/edit RPCs and cosmetic read RPCs. 0014 adds achievement titles and claims (`player_achievements`), the two-title display selection (`player_title_selection`), room stay tracking (`player_room_stays` + triggers), expanded title styles, `sessions.end_reason`, admin room listing/end RPCs, and automatic ending of empty live rooms older than 7 days (plus any live room older than 20 days, even if occupied) with the reason `Room ended automatically to save space` (best-effort pg_cron schedule every 15 minutes plus lazy sweeps on admin RPC calls). Run them in order for a fresh project.)
4. Enable **Authentication → Providers → Anonymous sign-ins**.
5. Put the project URL and **publishable key** into `config.js`.

If you deploy your own copy with a different Supabase project, do those steps; no other backend is required.

## Discord Activity setup

The Match Draw website can also run as a Discord Activity (embedded iframe). Normal browser visits still use anonymous auth; Activity visits use Discord OAuth identity mapped to a Supabase user.

1. **Database:** run [`supabase/migrations/0007_discord_activity.sql`](supabase/migrations/0007_discord_activity.sql), [`supabase/migrations/0008_activity_quit_resume.sql`](supabase/migrations/0008_activity_quit_resume.sql), [`supabase/migrations/0009_public_private_rooms.sql`](supabase/migrations/0009_public_private_rooms.sql) and [`supabase/migrations/0010_auto_forfeit_on_leave.sql`](supabase/migrations/0010_auto_forfeit_on_leave.sql) and [`supabase/migrations/0011_region_platform_mod_tags.sql`](supabase/migrations/0011_region_platform_mod_tags.sql) and [`supabase/migrations/0012_cn_region.sql`](supabase/migrations/0012_cn_region.sql) and [`supabase/migrations/0013_admin_cosmetics.sql`](supabase/migrations/0013_admin_cosmetics.sql) and [`supabase/migrations/0014_titles_achievements.sql`](supabase/migrations/0014_titles_achievements.sql) and [`supabase/migrations/0015_reset_non_admin_titles.sql`](supabase/migrations/0015_reset_non_admin_titles.sql) and [`supabase/migrations/0016_admin_grant_achievements.sql`](supabase/migrations/0016_admin_grant_achievements.sql) and [`supabase/migrations/0017_new_titles.sql`](supabase/migrations/0017_new_titles.sql) and [`supabase/migrations/0018_avatar_frames.sql`](supabase/migrations/0018_avatar_frames.sql) in SQL Editor. 0007 creates the server-only `discord_activity_links` table; 0008 adds `api_get_active_room()` (Activity launch restores a live seat even when local storage was cleared) and `api_quit_activity()` (auto-leave on Activity close; hosts hand off or empty rooms end); 0009 adds `is_public` rooms, `api_list_public_rooms()`, `api_join_public_room()` and the host-only `api_set_room_visibility()` toggle; 0010 adds auto-forfeit columns and helpers so leaving or closing the Activity during an active/disputed match completes it as a forfeit for the opponent. Active matches are no longer kept when a player quits the Activity; 0011 adds the tag columns, tag matching rules and host cross-region toggle; 0012 adds the CN (China) region tag to profile, room and seat constraints and validation. 0013 adds `discord_username` / `discord_global_name` to `discord_activity_links`, seeds the `chrl1ee` admin handle, creates the server-only `admin_users` and `profile_cosmetics` tables, and adds the admin and room-cosmetic RPCs. 0014 adds achievements, title selection, room-stay tracking, admin room listing/ending and the automatic room cleanup (`end_stale_sessions()`: empty rooms older than 7 days, and every room older than 20 days even if occupied); if pg_cron is available it schedules the cleanup every 15 minutes, otherwise admin RPCs still run the cleanup lazily. 0015 wipes all custom titles, achievement claims and title display selections for non-admin users (admins keep their titles; avatar skins/frames and progress stay intact) so the titles update starts clean. 0016 adds `api_admin_grant_achievement(p_user_id, p_key, p_granted)` so admins can grant or revoke any achievement title from the player editor (granting claims it immediately and auto-equips it when a display slot is free; revoking removes it from the collection and display list). 0017 adds three mystery achievements (`disciple` Grand Disciple, `lag` LAG, `prospect` Lost Prospect — title, condition and holder count stay hidden in `api_get_achievements()` until eligible or claimed) and three visible achievements (`friendly` Friendly, `noob` NOOB, `smile` :) ), expands card style checks to all 17 styles, and updates `_achievement_title`, `_achievement_eligible`, `api_get_achievements()` and `api_admin_update_user()`. 0018 adds avatar frame achievements and equipment (`player_frames`, `player_frame_selection`, `api_get_frames()`, `api_claim_frame()`, `api_set_equipped_frame()`, `api_admin_set_frame_achievement()`), adds the equipped frame and owned frames to cosmetics payloads, extends `api_admin_search_users()` with frame ownership, and adds the 6 new title styles already covered by 0017's admin checks (Christmas Hat and Cat Ears frames).
2. **Edge Function secrets:** in Supabase **Edge Functions → Secrets**, add `DISCORD_CLIENT_SECRET` (from Discord Developer Portal → OAuth2; regenerate if ever exposed). Optional: `DISCORD_CLIENT_ID` (defaults to the app client ID in the function; the public client ID also lives in `config.js`). Do **not** try to add `SUPABASE_SECRET_KEY`/`SUPABASE_SERVICE_ROLE_KEY` manually — Supabase reserves the `SUPABASE_` prefix. The function uses the automatically injected `SUPABASE_URL` and `SUPABASE_SECRET_KEYS` (JSON dictionary of secret API keys), with legacy `SUPABASE_SERVICE_ROLE_KEY` supported. If your project does not inject those, add a custom secret named `MATCH_DRAW_SERVICE_KEY` containing a secret API key. Never put the Discord client secret or Supabase secret key in this repo.
3. **Deploy the function:** `supabase functions deploy discord-activity-token --no-verify-jwt` (or create/deploy it from the Dashboard editor and turn off JWT verification). It must be named `discord-activity-token`, and the browser calls it as `/sb/functions/v1/discord-activity-token`. After running migration 0013, redeploy the updated function so existing links refresh `discord_username` and `discord_global_name` from Discord on the next Activity launch.
4. **Discord Developer Portal → your app:**
   - **OAuth2:** add redirect `https://127.0.0.1` (required placeholder for the Activity SDK flow).
   - **Activities → Settings:** enable Activities; check supported platforms (Web/Desktop first, mobile when tested).
   - **Activities → URL Mappings** (order matters; shorter prefix `/` last):
     | Prefix | Target |
     |---|---|
     | `/sb` | `wbkrtysorwsotuybnazx.supabase.co` |
     | `/` | `charliedontcode.github.io/absolver-match-draw/` |
     Targets have no `https://` or `wss://`. The `/sb` mapping proxies Supabase Auth/REST/Realtime and the Edge Function through Discord's Activity proxy. The root prefix `/` is fixed in the Root Mapping row; add `/sb` with **Add Another URL Mapping**.
5. **Test:** unverified Activities only launch for the app owner, App Testers (up to 50; invite via Developer Portal, then testers accept the email and enable Application Test Mode with the App ID), and in servers with fewer than 25 members. Create a private test server under 25 members, enable Discord Developer Mode, join a voice channel and launch Match Draw from the Activity shelf / App Launcher. Public launch requires Discord app verification.
6. **Deploy the site** to GitHub Pages (or the host in the `/` mapping) after changes. `config.js` must have `PUBLIC_SITE_URL` and `DISCORD_CLIENT_ID`.

Notes:
- The token endpoint disables Supabase JWT verification because it is called before a session exists; it validates the one-time Discord OAuth code and never exposes the client secret.
- Discord's Activity proxy supports WebSockets (Supabase Realtime) but not WebRTC, so the browser-to-browser **Check connection** ping panel is replaced with a short note inside Discord; it remains available on the normal website.
- **Rich Presence:** inside Discord, the Activity calls `setActivity()` (OAuth scope `rpc.activities.write`, requested by `activity-bridge.js`) whenever room state changes. The state line shows **Lurking** on the home screen or **In a room** while seated; the details line shows **Duking it out** during an active/disputed match, **Taking A break** when on break, and **Queuing for a match** otherwise.
- **Compact Activity view:** the status, **On the floor** and Players panels sit on the left with **Room chat** beside them on the right under the host controls (stacking below on narrow phone screens). Use **Full site** in the top bar for standings, announcements and the footer.
- The Activity URL keeps Discord's handshake query params while the user navigates rooms. Copied invite links use `PUBLIC_SITE_URL`, not the `discordsays.com` proxy origin.

## Admin page and community cosmetics

`admin.html` is a small Discord Activity-only admin page. It uses the same Discord OAuth bridge as the Activity, verifies the Supabase session and then calls `api_admin_me()`; non-admins and normal browser visits only see an access notice. The top-bar **Admin** link appears only for admins.

- **Admin access:** `admin_handles` is seeded with Discord username `chrl1ee`. On the first admin `api_admin_me()` call, the matching account is added to `admin_users` and receives the default **Founder** title (`founder` style) if it has no title yet. Add other admins by Discord username in `admin_handles` or by Supabase user UUID in `admin_users` (server-only tables).
- **Search:** admins can search players by display name, Supabase user ID, Discord username / numeric ID / global name, or title (including achievement titles); a blank search lists recent profiles. Results show player card details, Discord identity, displayed titles / skin and tags.
- **Manage player cards:** edit display name, friend code, avatar mask, region, platform and game mod. Changes sync the player's active live seats and re-check ready/break eligibility using the same rules as saving their own profile.
- **Titles and skins:** set a custom title (up to 32 characters) with any badge style (`founder`, `gold`, `ember`, `frost`, `neon`, `lion`, `emperor`, `sweater`, `overlord`, `fold`, `sixtyseven`, `disciple`, `lag`, `prospect`, `friendly`, `noob`, `smile`) and an optional avatar skin image URL (`https://?`, `/?` or `assets/?`). The custom title lives in `profile_cosmetics`; owned achievement titles live in `player_achievements` and players pick up to 2 owned titles to display in their profile dialog. Titles display to the right of the player's name in rooms, chat, standings, the floor and the home profile strip. Founder uses the Playball font (`assets/fonts/playball.woff2`, SIL OFL) with a seamless purple→pink shimmer; The Lion (Ultra, Apache 2.0), The Emperor (Almendra, SIL OFL), Ugly Sweater Gang (Borel, SIL OFL), OVERLORD (Instrument Serif, SIL OFL), Legend of the Fold (Pirata One, SIL OFL) and 67 (Comic Sans MS / Comic Neue, SIL OFL); Grand Disciple (Cherry Bomb One, SIL OFL), LAG (Danfo, SIL OFL), Lost Prospect (Special Elite, Apache 2.0), Friendly (Comic Neue), NOOB (Mochiy Pop One, SIL OFL) and :) (Prompt, SIL OFL) are bundled in `assets/fonts` with their license files.
- **Rooms:** the admin page lists all rooms (live and ended) with host, creation time, end time/reason, tags, player and active-match counts. Live rooms have **Join room** (opens the main app with Discord Activity handshake params + `?join=CODE`) and **End room** (asks for confirmation, calls `api_admin_end_session`, voids active matches and records the reason `Closed by admin`). Empty rooms older than 7 days are ended automatically with the reason `Room ended automatically to save space`, and any room still open after 20 days is ended even if occupied (occupied rooms stay alive between 7 and 20 days so a player can reach 420 hours in one room for The Lion); ended rooms show their end reason. `api_admin_list_rooms()` also runs a lazy cleanup sweep.
- **Achievements:** the top-bar **Achievements** button opens a page listing all achievement titles in their own style, a short italic description, and how many non-admin players currently hold each title. Claimed titles show a green tick; once eligible, players press **Claim title** and can then pick up to 2 owned titles to display. Admin can also grant or revoke any of the six achievements in the player editor; granting gives the achievement and its title immediately. Achievement keys and conditions: `lion` (420 hours in one room — tracked per room and reset when entering a new room), `emperor` (beat someone who holds The Emperor in a completed non-forfeit match; forfeits and voids do not count), `sweater` (host 67 rooms), `overlord` (99 REDUX wins vs Discord-linked opponents with a different friend code and a match longer than 3 minutes — forfeits and voids do not count; these anti-cheese conditions are hidden from the description), `fold` (host 99 VANILLA rooms), `sixtyseven` (send `67` in one room's chat 67 times), `disciple` (say `Grand Disciple` in chat 3 times — mystery), `lag` (complete 5 cross-region matches — mystery), `prospect` (return after 30+ days inactive with Discord linked and play a match — mystery), `friendly` (declare a Steam friend code), `noob` (lose the last 10 completed non-forfeit matches in a row against worthy opponents: opponent Discord linked, different non-empty friend codes, match over 3 minutes — those anti-cheese details are hidden from the card), `smile` (be in a room with 5 seated players). Mystery cards show `???`, only the italic description and `Title & condition hidden`; the styled title, condition and non-admin holder count reveal once eligible or claimed. Achievement descriptions are client-side flavor text in `ACHIEVEMENTS` at the top of `app.js` and can be edited there. The achievements header also shows the italic disclaimer “Some achievements require linking Discord ID.” under **Earn titles**.
- **Dark mode:** the top bar has a circular theme toggle using Material Symbols `light_mode` / `dark_mode` icons (sun icon in dark mode, moon icon in light mode). `theme.js` applies the saved `match-draw-theme` localStorage value before first paint (default light), updates the `theme-color` meta and syncs across tabs. The dark palette and component overrides are appended to `styles.css` under `html[data-theme=\"dark\"]`, and the toggle is available on the main app, admin page and legal pages.
- **Avatar frames:** the Achievements page now has **Titles** and **Avatar Frames** tabs. The Avatar Frames tab shows a large showcase of your current profile picture with your equipped frame, followed by frame cards with the current avatar preview, description, condition (for the mystery frame once revealed), non-admin holder count, and Claim / Equip / Unequip controls. Only one frame can be equipped at a time. **Christmas Hat** (visible achievement: say a Christmas wish such as `merry christmas`, `merry xmas`, `happy christmas` or close typos in chat) uses the user-provided `assets/frames/santa-hat.png` overlay rotated clockwise onto the upper-right of the avatar circle. **Cat Ears** (mystery achievement: type `meow` in chat 5 times) uses `assets/frames/cat-ears.png`; while locked, both its title box and its frame preview demo are covered with the striped `???` cover and only the italic description is shown. Admins can grant or revoke either frame achievement from the player editor, and frames are returned through room cosmetics so other players see them in seats, matches, standings and chat. Player avatars are now 1.5× larger across the app and display names are 1.3× larger, while title badge sizes stay unchanged.
- **Security:** admin tables are server-only (RLS enabled, no public/anon/authenticated privileges). Admin checks run inside `SECURITY DEFINER` RPCs against `auth.uid()` and the Discord link, so the browser cannot grant itself admin or cosmetics. The page needs the updated `discord-activity-token` Edge Function deployed after migration 0013; fully close and reopen the Activity, then use the **Admin** link. Admin and Back links carry Discord's Activity handshake query params (`frame_id`, `instance_id`, `launch_id`, etc.) so the embedded SDK stays signed in when moving between screens.

## Connection check: what it measures

- The **Check connection** button opens a WebRTC data channel between the two matched players' browsers, using public STUN servers only for discovery and the existing Supabase Realtime channel for signaling. It then sends 8 quick ping/pong packets each way and displays the average, min–max, and jitter in milliseconds on both sides.
- Both players need the match page open in a normal browser (Chrome, Edge, Firefox, Safari). It uses no camera or microphone permission.
- It is a **browser-to-browser latency estimate**, not the game's exact network path or in-game ping. Direct connections can fail when one player is behind a strict / symmetric NAT because there is no TURN relay on the free tier; the panel reports that instead of showing a number.
- WebRTC can expose connection candidates (including public IP information) to the peer as part of establishing the direct link, which is normal WebRTC behavior.

## Security model

- All tables have RLS enabled. Clients only have `SELECT` access to rows their session membership allows.
- Every state change goes through `SECURITY DEFINER` RPCs that check `auth.uid()`:
  - Host-only actions verify `sessions.host_id = auth.uid()`.
  - Ready / break / leave check the caller's own seat.
  - Only the two players in a match can submit its score.
  - A match completes only when both players' submitted scores agree, unless the session host confirms or alters the result through `api_host_set_result` (validated against the room's `sessions.race_to` first-to-X target).
  - Friend codes live in the private `profiles` table and are revealed only through `api_get_match_contact(match_id)`, which requires being one of the two players in an active/disputed match. The lookup returns nothing once the match closes. Friend codes are never broadcast or shown in history.
- Pairing uses row locks on the session row, so simultaneous Ready presses, ticks or host pair clicks cannot double-pair players.
- Manual pairing is host-only and requires both selected seat IDs; the old random-draw path was removed from `api_draw_match`. Automatic pairing runs only through the smart engine (`api_auto_tick` after the 12-second deadline, or host-only `api_pair_ready_now`); the queue deadline is stored in `sessions.auto_pair_at` so every client sees the same countdown.
- Smart pairing logic (fresh-opponent bonus, repeat penalty, hidden Elo, games-played preference) runs entirely inside the database function. Hidden Elo is never sent to non-host clients; only `api_host_get_ratings` exposes it, and it verifies `sessions.host_id = auth.uid()` before returning ratings. With both options off, Ready order (FIFO) is used.
- Seat names are made unique per session inside the same transaction: the first `Alex` stays `Alex`, the next becomes `Alex (1)`, then `Alex (2)`, trimming the base name when needed to stay within 24 characters.
- Chat messages can only be written through `api_send_message`, which requires the caller to be a seated player in a live session. Messages are 1–400 single-line characters; `session_messages` is readable only by session members. Host highlighting is derived from the current `sessions.host_id`, so a transferred host is highlighted automatically.
- Announcements are derived from the session's `matches` rows (each newly created match), so they stay consistent across reloads and require no extra table.
- Removed players remain blocked by `user_id`; they need a new invite to return. The host can add an invite by name and share its claim code or link.
- Anonymous identities are stored in browser localStorage. Clearing site data starts a fresh identity; Phase 2 adds Steam sign-in for cross-device identity.
- Admin and cosmetic tables (`admin_handles`, `admin_users`, `profile_cosmetics`, `player_achievements`, `player_title_selection`, `player_room_stays`, `player_frames`, `player_frame_selection`) have RLS enabled and no public/anon/authenticated privileges; admin RPCs re-check `admin_users` / `admin_handles` against `auth.uid()` and the Discord link, and cosmetic reads return only safe title/skin fields for room members. Achievement claims and title selection are validated server-side in `SECURITY DEFINER` RPCs, and holder counts exclude admin accounts.

## Data model (short)

| Table | Purpose |
|---|---|
| `profiles` | Private per-user display name, friend code, optional mask `avatar` id, and region/platform/game-mod tags. |
| `discord_activity_links` | Server-only mapping from Discord user ID (plus username/global name for admin search) to Supabase user. |
| `admin_handles` / `admin_users` | Server-only admin allowlist by Discord username and/or Supabase user UUID. |
| `profile_cosmetics` | Server-only per-user custom title, title style, avatar skin URL and reserved avatar frame URL. |
| `player_achievements` | Server-only claimed achievement titles (`achievement_key`, `claimed_at`); eligibility is checked from match, session, chat and room-stay history. |
| `player_title_selection` | Server-only ordered list of up to 2 owned title keys a player displays (tokens: `custom`, `lion`, `emperor`, `sweater`, `overlord`, `fold`, `sixtyseven`, `disciple`, `lag`, `prospect`, `friendly`, `noob`, `smile`). |
| `player_room_stays` | Server-only room-stay intervals tracked by triggers on `session_players` and `sessions` (used for the 420-hours-in-one-room The Lion achievement). |
| `player_frames` | Server-only claimed avatar frame achievements per player (`christmas_hat`, `cat_ears`) with claim timestamps. |
| `player_frame_selection` | Server-only equipped avatar frame per player (one frame at a time). |
| `sessions` | Live/ended room: code, name, host, mode, first-to target (default 3), pair-window options (`prefer_new_opponents`, `balance_elo`, `pair_window_seconds`, `auto_pair_at`), `status`, `ended_at` and `end_reason`. |
| `session_players` | Seats in a lobby: state (`pool`, `ready`, `break`, `matched`, `invited`, `left`, `removed`), invite code, ready timestamp. |
| `matches` | Match records: players, status (`active`, `disputed`, `completed`, `voided`), final score, winner, void fields, `confirmed_by` / `confirmed_at` when a host sets or alters the result, and `forfeit_by` / `forfeit_at` when a player left an unresolved match (completed with the opponent as winner). |
| `match_submissions` | Each player's private score entry while a match is active. |
| `session_messages` | Lobby chat messages scoped to a session (sender snapshot, 400-char body, timestamp). |

Session standings are computed from completed (confirmed or forfeit) matches only; voided matches stay visible in history but never count. Forfeit wins/losses count in standings and hidden Elo like any other completed match, while displaying as **Forfeit** with no score.

## Local development

```powershell
python -m http.server 8769 --bind 127.0.0.1 --directory .
# http://127.0.0.1:8769/
```

Anonymous auth is scoped to the origin, so `localhost:8769` and the live GitHub Pages site have separate local profiles. Use two browser profiles (or a private window) to test two players on one machine.

## Free tier notes

- Supabase Free includes 500 MB database, 50,000 MAU, 200 concurrent Realtime connections, 2M Realtime messages/month and 500,000 Edge Function calls/month. This text-only lobby fits comfortably.
- Free projects pause after a week of inactivity; unpause from the Supabase dashboard.
- No automatic backups on Free. Hosts can download session CSVs; add your own periodic database backup if history matters long-term.

## Phase 2 (planned)

- **Steam sign-in** using Steam OpenID 2.0 through a Supabase Edge Function: links a Steam ID to the player, no Steam password touched. Anonymous profiles continue to work.
- Optional richer profile data (Steam avatar/profile link) with a Steam Web API key.
- Any adjustments for larger community events.

## Credits

- Built for **Absolver** — © Sloclap / Devolver Digital.
- Original single-file `match_draw.html` rules (first to 3, session records) adapted into this room-based lobby; rooms can choose first to 1–10, manual pairing is now host-selected, and automatic pairing uses rematch-aware hidden-Elo matching.
- Backend by [Supabase](https://supabase.com/); client library `@supabase/supabase-js` 2.120.1 (MIT).
- Typefaces: Manrope, Bodoni Moda, Instrument Serif, IBM Plex Mono, Playball, Ultra (Apache License 2.0; `assets/fonts/LICENSE-Ultra.txt`), Almendra, Borel, Pirata One, Comic Neue and Ballet (SIL Open Font License; bundled in `assets/fonts` with `OFL-*.txt` license files).
- Site logo mark supplied by the project owner (`assets/logo.png`; favicon and 512×512 app icon derived from it).
- Legal pages (`privacy.html`, `terms.html`) list the Absolver Academy Discord and GitHub issues as privacy/abuse contact channels.
- Mask icons extracted from the [Absolver Wiki Armor/Masks list](https://absolver.wiki.fextralife.com/Armor) (Fextralife) for use as profile pictures in this unofficial fan project. Absolver is © Sloclap / Devolver Digital.
- Discord Activity cover artwork by **pin044io** on ArtStation: [https://www.artstation.com/pin044io](https://www.artstation.com/pin044io). Full artwork is kept uncropped in `assets/discord-cover.png` for upload cropping; all rights remain with the artist.
- Site visual direction inspired by [absolvergame.com](https://www.absolvergame.com/); footer icon strip links the Absolver Academy Discord (`https://discord.gg/tJBX997H5K`).
