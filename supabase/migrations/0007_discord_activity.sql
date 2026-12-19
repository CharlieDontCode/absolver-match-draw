-- Match Draw · 0007: Discord Activity identity links
-- Run this in Supabase Dashboard -> SQL Editor after 0006_avatar_rooms_race.sql.
-- The discord-activity-token Edge Function uses the service role to read/write
-- this table; browsers never access it directly.

create table if not exists public.discord_activity_links (
  user_id uuid primary key references auth.users(id) on delete cascade,
  discord_user_id text not null unique check (discord_user_id ~ '^[0-9]{5,25}$'),
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

comment on table public.discord_activity_links is
  'Maps Discord user IDs (from the Match Draw Activity OAuth flow) to Supabase auth users. Server-only.';

alter table public.discord_activity_links enable row level security;
revoke all on table public.discord_activity_links from public, anon, authenticated;
grant all on table public.discord_activity_links to service_role;
