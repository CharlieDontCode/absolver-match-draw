-- Match Draw · 0011: region, platform and game mod tags
-- Run this in Supabase Dashboard -> SQL Editor after 0010_auto_forfeit_on_leave.sql.

-- ============================================================ COLUMNS
alter table public.profiles add column if not exists region text;
alter table public.profiles add column if not exists platform text;
alter table public.profiles add column if not exists game_mod text;

alter table public.profiles drop constraint if exists profiles_region_check;
alter table public.profiles add constraint profiles_region_check
  check (region is null or region in ('NA', 'EU', 'ASIA', 'OCE', 'LATAM', 'RU'));
alter table public.profiles drop constraint if exists profiles_platform_check;
alter table public.profiles add constraint profiles_platform_check
  check (platform is null or platform in ('PC', 'PS', 'XBOX'));
alter table public.profiles drop constraint if exists profiles_game_mod_check;
alter table public.profiles add constraint profiles_game_mod_check
  check (game_mod is null or game_mod in ('REDUX', 'PLUS', 'VANILLA'));

alter table public.sessions add column if not exists region text not null default 'ALL';
alter table public.sessions add column if not exists platform text not null default 'PC';
alter table public.sessions add column if not exists game_mod text not null default 'VANILLA';
alter table public.sessions add column if not exists allow_cross_region boolean not null default false;

alter table public.sessions drop constraint if exists sessions_region_check;
alter table public.sessions add constraint sessions_region_check
  check (region in ('ALL', 'NA', 'EU', 'ASIA', 'OCE', 'LATAM', 'RU'));
alter table public.sessions drop constraint if exists sessions_platform_check;
alter table public.sessions add constraint sessions_platform_check
  check (platform in ('PC', 'PS', 'XBOX'));
alter table public.sessions drop constraint if exists sessions_game_mod_check;
alter table public.sessions add constraint sessions_game_mod_check
  check (game_mod in ('REDUX', 'PLUS', 'VANILLA'));

alter table public.session_players add column if not exists region text;
alter table public.session_players add column if not exists platform text;
alter table public.session_players add column if not exists game_mod text;

alter table public.session_players drop constraint if exists session_players_region_check;
alter table public.session_players add constraint session_players_region_check
  check (region is null or region in ('NA', 'EU', 'ASIA', 'OCE', 'LATAM', 'RU'));
alter table public.session_players drop constraint if exists session_players_platform_check;
alter table public.session_players add constraint session_players_platform_check
  check (platform is null or platform in ('PC', 'PS', 'XBOX'));
alter table public.session_players drop constraint if exists session_players_game_mod_check;
alter table public.session_players add constraint session_players_game_mod_check
  check (game_mod is null or game_mod in ('REDUX', 'PLUS', 'VANILLA'));

-- ============================================================ ELIGIBILITY HELPER
-- Returns null when the player may ready up in the room, or a human-readable
-- reason why they must stay in the break room.
create or replace function public._tag_mismatch_reason(
  p_user_id uuid,
  p_session public.sessions
)
returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_prof public.profiles%rowtype;
begin
  if p_user_id is null then
    return 'Set your region, platform and game mod in your player card before readying up.';
  end if;
  select * into v_prof from public.profiles where id = p_user_id;
  if v_prof.id is null or v_prof.region is null or v_prof.platform is null or v_prof.game_mod is null then
    return 'Set your region, platform and game mod in your player card before readying up.';
  end if;
  if p_session.region is not null and p_session.region <> 'ALL'
     and v_prof.region <> p_session.region
     and not coalesce(p_session.allow_cross_region, false) then
    return 'Your region (' || v_prof.region || ') does not match this ' || p_session.region ||
           ' room. The host can enable cross-region play.';
  end if;
  if p_session.platform is not null and v_prof.platform <> p_session.platform then
    return 'This room is ' || p_session.platform || ' only. ' || v_prof.platform ||
           ' players can stay in the break room but cannot ready up.';
  end if;
  if p_session.game_mod is not null and v_prof.game_mod <> p_session.game_mod then
    return 'This room is playing ' || p_session.game_mod || '. Set your game mod tag to ' ||
           p_session.game_mod || ' to ready up.';
  end if;
  return null;
end;
$$;

-- Copy existing profile tags onto seats (new profile columns are empty here,
-- so current seats fall back to the break room until players set their tags).
update public.session_players sp
   set region = p.region,
       platform = p.platform,
       game_mod = p.game_mod
  from public.profiles p
 where p.id = sp.user_id
   and sp.user_id is not null;

-- Any existing pool/ready seats without matching tags move to the break room.
do $$
declare
  v_sess public.sessions%rowtype;
  v_seat record;
begin
  for v_sess in select * from public.sessions where status = 'live' loop
    for v_seat in
      select sp.id, sp.user_id
        from public.session_players sp
       where sp.session_id = v_sess.id
         and sp.user_id is not null
         and sp.state in ('pool', 'ready')
    loop
      if public._tag_mismatch_reason(v_seat.user_id, v_sess) is not null then
        update public.session_players
           set state = 'break', ready_at = null, updated_at = now()
         where id = v_seat.id;
      end if;
    end loop;
    perform public._refresh_auto_queue(v_sess.id);
  end loop;
end;
$$;

-- ============================================================ PROFILE TAGS
drop function if exists public.api_save_profile_v2(text, text, text);

create or replace function public.api_save_profile_v2(
  p_display_name text,
  p_friend_code text default null,
  p_avatar text default null,
  p_region text default null,
  p_platform text default null,
  p_game_mod text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_name text;
  v_code text;
  v_avatar text;
  v_region text;
  v_platform text;
  v_game_mod text;
  v_row public.profiles%rowtype;
  v_seat record;
  v_sess public.sessions%rowtype;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  v_name := public._norm_text(p_display_name, 24, 'Display name');
  v_code := nullif(btrim(coalesce(p_friend_code, '')), '');
  if v_code is not null then
    v_code := replace(v_code, ' ', '');
    if v_code !~ '^[A-Za-z0-9-]{4,32}$' then
      raise exception 'Friend code must be 4-32 letters, digits or dashes.';
    end if;
  end if;
  v_avatar := nullif(btrim(coalesce(p_avatar, '')), '');
  if v_avatar is not null and v_avatar !~ '^[a-z0-9-]{1,64}$' then
    raise exception 'Invalid profile picture.';
  end if;
  v_region := nullif(upper(btrim(coalesce(p_region, ''))), '');
  if v_region is not null and v_region not in ('NA', 'EU', 'ASIA', 'OCE', 'LATAM', 'RU') then
    raise exception 'Choose a valid region tag.';
  end if;
  v_platform := nullif(upper(btrim(coalesce(p_platform, ''))), '');
  if v_platform is not null and v_platform not in ('PC', 'PS', 'XBOX') then
    raise exception 'Choose a valid platform tag.';
  end if;
  v_game_mod := nullif(upper(btrim(coalesce(p_game_mod, ''))), '');
  if v_game_mod is not null and v_game_mod not in ('REDUX', 'PLUS', 'VANILLA') then
    raise exception 'Choose a valid game mod tag.';
  end if;

  insert into public.profiles (id, display_name, friend_code, avatar, region, platform, game_mod)
  values (v_uid, v_name, v_code, v_avatar, v_region, v_platform, v_game_mod)
  on conflict (id) do update
    set display_name = excluded.display_name,
        friend_code = excluded.friend_code,
        avatar = excluded.avatar,
        region = excluded.region,
        platform = excluded.platform,
        game_mod = excluded.game_mod,
        updated_at = now()
  returning * into v_row;

  -- Keep live seat tags in sync and move mismatched pool/ready players to break.
  for v_seat in
    select sp.id, sp.session_id
      from public.session_players sp
      join public.sessions s on s.id = sp.session_id
     where sp.user_id = v_uid
       and sp.state in ('pool', 'ready', 'break', 'matched')
       and s.status = 'live'
  loop
    update public.session_players
       set region = v_region,
           platform = v_platform,
           game_mod = v_game_mod,
           updated_at = now()
     where id = v_seat.id;
    select * into v_sess from public.sessions where id = v_seat.session_id;
    if exists (
      select 1 from public.session_players where id = v_seat.id and state in ('pool', 'ready')
    ) and public._tag_mismatch_reason(v_uid, v_sess) is not null then
      update public.session_players
         set state = 'break', ready_at = null, updated_at = now()
       where id = v_seat.id;
      perform public._refresh_auto_queue(v_seat.session_id);
    end if;
  end loop;

  return jsonb_build_object(
    'id', v_row.id,
    'display_name', v_row.display_name,
    'friend_code', v_row.friend_code,
    'avatar', v_row.avatar,
    'region', v_row.region,
    'platform', v_row.platform,
    'game_mod', v_row.game_mod
  );
end;
$$;

-- ============================================================ CREATE ROOM
drop function if exists public.api_create_room(text, text, integer, boolean);

create or replace function public.api_create_room(
  p_name text,
  p_mode text default 'manual',
  p_race_to integer default 3,
  p_is_public boolean default false,
  p_region text default 'ALL',
  p_platform text default null,
  p_game_mod text default 'VANILLA'
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_prof public.profiles%rowtype;
  v_name text;
  v_code text;
  v_mode text := case when p_mode = 'auto' then 'auto' else 'manual' end;
  v_race_to integer := coalesce(p_race_to, 3);
  v_is_public boolean := coalesce(p_is_public, false);
  v_region text;
  v_platform text;
  v_game_mod text;
  v_sess public.sessions%rowtype;
  v_seat_state text;
  v_attempt integer := 0;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  if v_race_to < 1 or v_race_to > 10 then
    raise exception 'First-to target must be between 1 and 10.';
  end if;
  select * into v_prof from public.profiles where id = v_uid;
  if v_prof.id is null then raise exception 'Save your display name first.'; end if;
  v_name := public._norm_text(p_name, 40, 'Room name');

  v_region := upper(btrim(coalesce(p_region, '')));
  if v_region = '' then v_region := 'ALL'; end if;
  if v_region not in ('ALL', 'NA', 'EU', 'ASIA', 'OCE', 'LATAM', 'RU') then
    raise exception 'Choose a valid region tag for the room.';
  end if;
  v_platform := upper(btrim(coalesce(p_platform, '')));
  if v_platform = '' then v_platform := coalesce(v_prof.platform, 'PC'); end if;
  if v_platform not in ('PC', 'PS', 'XBOX') then
    raise exception 'Choose a valid platform tag for the room.';
  end if;
  v_game_mod := upper(btrim(coalesce(p_game_mod, '')));
  if v_game_mod = '' then v_game_mod := 'VANILLA'; end if;
  if v_game_mod not in ('REDUX', 'PLUS', 'VANILLA') then
    raise exception 'Choose a valid game mod tag for the room.';
  end if;

  if exists (
    select 1 from public.session_players sp
    join public.sessions s on s.id = sp.session_id
    where sp.user_id = v_uid
      and sp.state in ('pool', 'ready', 'break', 'matched')
      and s.status = 'live'
  ) then
    raise exception 'You are already in a live session. Leave it before creating another.';
  end if;

  loop
    v_attempt := v_attempt + 1;
    v_code := public._new_code(6);
    begin
      insert into public.sessions (
        code, name, host_id, matchmaking_mode, race_to, is_public,
        region, platform, game_mod, allow_cross_region, status
      )
      values (
        v_code, v_name, v_uid, v_mode, v_race_to, v_is_public,
        v_region, v_platform, v_game_mod, false, 'live'
      )
      returning * into v_sess;
      exit;
    exception when unique_violation then
      if v_attempt >= 8 then
        raise exception 'Could not allocate a room code. Try again.';
      end if;
    end;
  end loop;

  v_seat_state := case when public._tag_mismatch_reason(v_uid, v_sess) is null then 'pool' else 'break' end;
  insert into public.session_players (
    session_id, user_id, display_name, state, region, platform, game_mod
  )
  values (
    v_sess.id, v_uid, v_prof.display_name, v_seat_state,
    v_prof.region, v_prof.platform, v_prof.game_mod
  );
  return to_jsonb(v_sess) || jsonb_build_object('resumed', false);
end;
$$;

-- Host-only cross-region switch. Not used for ALL-REGIONS rooms.
create or replace function public.api_set_room_cross_region(
  p_session_id uuid,
  p_allow_cross_region boolean
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_sess public.sessions%rowtype;
  v_value boolean := coalesce(p_allow_cross_region, false);
  v_seat record;
  v_moved integer := 0;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then raise exception 'Room not found.'; end if;
  if v_sess.host_id <> v_uid then
    raise exception 'Only the host can change cross-region play.';
  end if;
  if v_sess.status <> 'live' then raise exception 'This room has ended.'; end if;
  if v_sess.region = 'ALL' then
    raise exception 'All-regions rooms already allow every region.';
  end if;
  update public.sessions
     set allow_cross_region = v_value
   where id = p_session_id
   returning * into v_sess;
  if not v_value then
    for v_seat in
      select sp.id, sp.user_id
        from public.session_players sp
       where sp.session_id = p_session_id
         and sp.user_id is not null
         and sp.state in ('pool', 'ready')
    loop
      if public._tag_mismatch_reason(v_seat.user_id, v_sess) is not null then
        update public.session_players
           set state = 'break', ready_at = null, updated_at = now()
         where id = v_seat.id;
        v_moved := v_moved + 1;
      end if;
    end loop;
    perform public._refresh_auto_queue(p_session_id);
  end if;
  return jsonb_build_object('ok', true, 'allow_cross_region', v_value, 'moved_to_break', v_moved);
end;
$$;

-- ============================================================ JOIN / CLAIM
create or replace function public.api_join_session(p_code text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_prof public.profiles%rowtype;
  v_code text;
  v_sess public.sessions%rowtype;
  v_existing public.session_players%rowtype;
  v_seat_name text;
  v_state text;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into v_prof from public.profiles where id = v_uid;
  if v_prof.id is null then raise exception 'Save your display name first.'; end if;
  v_code := upper(btrim(coalesce(p_code, '')));
  if v_code !~ '^[A-Z0-9]{6}$' then
    raise exception 'Enter a valid 6-character session code.';
  end if;
  select * into v_sess from public.sessions where code = v_code;
  if v_sess.id is null then raise exception 'Session not found.'; end if;
  select * into v_sess from public.sessions where id = v_sess.id for update;
  if v_sess.status <> 'live' then raise exception 'That session has ended.'; end if;
  if exists (
    select 1 from public.session_players
    where session_id = v_sess.id and user_id = v_uid and state = 'removed'
  ) then
    raise exception 'You were removed from this session. Ask the host for a new invite.';
  end if;
  select * into v_existing from public.session_players
   where session_id = v_sess.id and user_id = v_uid and state <> 'removed' limit 1;
  if v_existing.id is not null then
    v_state := case when public._tag_mismatch_reason(v_uid, v_sess) is null then 'pool' else 'break' end;
    if v_existing.state = 'left' then
      v_seat_name := public._unique_seat_name(v_sess.id, v_prof.display_name);
      update public.session_players
         set state = v_state, ready_at = null, display_name = v_seat_name,
             region = v_prof.region, platform = v_prof.platform, game_mod = v_prof.game_mod,
             updated_at = now()
       where id = v_existing.id;
    else
      v_seat_name := v_existing.display_name;
      update public.session_players
         set region = v_prof.region, platform = v_prof.platform, game_mod = v_prof.game_mod,
             updated_at = now()
       where id = v_existing.id;
      if v_existing.state in ('pool', 'ready')
         and public._tag_mismatch_reason(v_uid, v_sess) is not null then
        update public.session_players
           set state = 'break', ready_at = null, updated_at = now()
         where id = v_existing.id;
        perform public._refresh_auto_queue(v_sess.id);
      end if;
    end if;
    return to_jsonb(v_sess) || jsonb_build_object('resumed', true, 'seat_name', v_seat_name);
  end if;
  if exists (
    select 1 from public.session_players sp
    join public.sessions s on s.id = sp.session_id
    where sp.user_id = v_uid and sp.state in ('pool', 'ready', 'break', 'matched')
      and s.status = 'live' and sp.session_id <> v_sess.id
  ) then
    raise exception 'You are already in another live session. Leave it first.';
  end if;
  v_seat_name := public._unique_seat_name(v_sess.id, v_prof.display_name);
  v_state := case when public._tag_mismatch_reason(v_uid, v_sess) is null then 'pool' else 'break' end;
  insert into public.session_players (
    session_id, user_id, display_name, state, region, platform, game_mod
  )
  values (
    v_sess.id, v_uid, v_seat_name, v_state,
    v_prof.region, v_prof.platform, v_prof.game_mod
  );
  return to_jsonb(v_sess) || jsonb_build_object('resumed', false, 'seat_name', v_seat_name);
end;
$$;

create or replace function public.api_claim_invite(p_invite_code text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_prof public.profiles%rowtype;
  v_code text;
  v_inv public.session_players%rowtype;
  v_sess public.sessions%rowtype;
  v_existing public.session_players%rowtype;
  v_removed public.session_players%rowtype;
  v_name text;
  v_state text;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into v_prof from public.profiles where id = v_uid;
  if v_prof.id is null then raise exception 'Save your display name first.'; end if;
  v_code := upper(btrim(coalesce(p_invite_code, '')));
  if v_code !~ '^[A-Z0-9]{6}$' then
    raise exception 'Enter a valid 6-character invite code.';
  end if;
  select * into v_inv from public.session_players
   where invite_code = v_code and state = 'invited' and user_id is null limit 1;
  if v_inv.id is null then raise exception 'Invite not found or already claimed.'; end if;
  select * into v_sess from public.sessions where id = v_inv.session_id for update;
  if v_sess.id is null then raise exception 'Session not found.'; end if;
  if v_sess.status <> 'live' then raise exception 'That session has ended.'; end if;
  select * into v_inv from public.session_players where id = v_inv.id for update;
  if v_inv.state <> 'invited' or v_inv.user_id is not null then
    raise exception 'Invite not found or already claimed.';
  end if;
  v_name := v_inv.display_name;
  v_state := case when public._tag_mismatch_reason(v_uid, v_sess) is null then 'pool' else 'break' end;

  select * into v_existing from public.session_players
   where session_id = v_sess.id and user_id = v_uid and state <> 'removed' limit 1;
  if v_existing.id is not null then
    if v_existing.state = 'left' then
      delete from public.session_players where id = v_inv.id;
      begin
        update public.session_players
           set state = v_state, display_name = v_name, ready_at = null,
               region = v_prof.region, platform = v_prof.platform, game_mod = v_prof.game_mod,
               updated_at = now()
         where id = v_existing.id;
      exception when unique_violation then
        raise exception 'That name is already in use in this session.';
      end;
      return to_jsonb(v_sess) || jsonb_build_object('resumed', true);
    end if;
    raise exception 'You are already in this session.';
  end if;

  if exists (
    select 1 from public.session_players sp
    join public.sessions s on s.id = sp.session_id
    where sp.user_id = v_uid and sp.state in ('pool', 'ready', 'break', 'matched')
      and s.status = 'live' and sp.session_id <> v_sess.id
  ) then
    raise exception 'You are already in another live session. Leave it first.';
  end if;

  select * into v_removed from public.session_players
   where session_id = v_sess.id and user_id = v_uid and state = 'removed'
   order by updated_at desc limit 1;
  begin
    if v_removed.id is not null then
      delete from public.session_players where id = v_inv.id;
      update public.session_players
         set state = v_state, display_name = v_name, ready_at = null,
             region = v_prof.region, platform = v_prof.platform, game_mod = v_prof.game_mod,
             updated_at = now()
       where id = v_removed.id;
    else
      update public.session_players
         set user_id = v_uid, state = v_state, invite_code = null, ready_at = null,
             region = v_prof.region, platform = v_prof.platform, game_mod = v_prof.game_mod,
             updated_at = now()
       where id = v_inv.id;
    end if;
  exception when unique_violation then
    raise exception 'That name is already in use in this session.';
  end;

  return to_jsonb(v_sess) || jsonb_build_object('resumed', false);
end;
$$;

-- ============================================================ READY / BREAK
create or replace function public.api_set_ready(p_session_id uuid, p_ready boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_sess public.sessions%rowtype;
  v_seat public.session_players%rowtype;
  v_reason text;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then raise exception 'Session not found.'; end if;
  if v_sess.status <> 'live' then raise exception 'Session has ended.'; end if;
  select * into v_seat from public.session_players
   where session_id = p_session_id and user_id = v_uid and state <> 'removed' limit 1;
  if v_seat.id is null or v_seat.state = 'left' then
    raise exception 'You are not seated in this session.';
  end if;
  if v_seat.state = 'matched' then raise exception 'You are already in a match.'; end if;
  if v_seat.state = 'invited' then raise exception 'Claim your invite first.'; end if;
  if v_seat.state = 'break' then
    v_reason := public._tag_mismatch_reason(v_uid, v_sess);
    if v_reason is not null then
      return jsonb_build_object('ok', false, 'reason', 'tag_mismatch', 'message', v_reason, 'matchmaking_mode', v_sess.matchmaking_mode);
    end if;
    raise exception 'You are in the breakroom. Return to the pool first.';
  end if;
  if p_ready then
    v_reason := public._tag_mismatch_reason(v_uid, v_sess);
    if v_reason is not null then
      update public.session_players
         set state = 'break', ready_at = null, updated_at = now()
       where id = v_seat.id;
      perform public._refresh_auto_queue(p_session_id);
      return jsonb_build_object('ok', false, 'reason', 'tag_mismatch', 'message', v_reason, 'matchmaking_mode', v_sess.matchmaking_mode);
    end if;
    if v_seat.state <> 'ready' then
      update public.session_players
         set state = 'ready', ready_at = now(), updated_at = now()
       where id = v_seat.id;
    end if;
  elsif v_seat.state = 'ready' then
    update public.session_players
       set state = 'pool', ready_at = null, updated_at = now()
     where id = v_seat.id;
  end if;
  perform public._refresh_auto_queue(p_session_id);
  return jsonb_build_object('ok', true, 'matchmaking_mode', v_sess.matchmaking_mode);
end;
$$;

create or replace function public.api_set_break(p_session_id uuid, p_break boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_sess public.sessions%rowtype;
  v_seat public.session_players%rowtype;
  v_reason text;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then raise exception 'Session not found.'; end if;
  if v_sess.status <> 'live' then raise exception 'Session has ended.'; end if;
  select * into v_seat from public.session_players
   where session_id = p_session_id and user_id = v_uid and state <> 'removed' limit 1;
  if v_seat.id is null or v_seat.state in ('left', 'invited') then
    raise exception 'You are not seated in this session.';
  end if;
  if v_seat.state = 'matched' then
    raise exception 'You are in a match. Ask the host to void it first.';
  end if;
  if p_break then
    if v_seat.state in ('pool', 'ready') then
      update public.session_players
         set state = 'break', ready_at = null, updated_at = now()
       where id = v_seat.id;
    end if;
  elsif v_seat.state = 'break' then
    v_reason := public._tag_mismatch_reason(v_uid, v_sess);
    if v_reason is not null then
      perform public._refresh_auto_queue(p_session_id);
      return jsonb_build_object('ok', false, 'reason', 'tag_mismatch', 'message', v_reason);
    end if;
    update public.session_players
       set state = 'pool', ready_at = null, updated_at = now()
     where id = v_seat.id;
  end if;
  perform public._refresh_auto_queue(p_session_id);
  return jsonb_build_object('ok', true);
end;
$$;

-- ============================================================ PUBLIC ROOMS
create or replace function public.api_list_public_rooms()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(room order by created_at desc), '[]'::jsonb)
  from (
    select s.created_at,
      jsonb_build_object(
        'id', s.id,
        'code', s.code,
        'name', s.name,
        'host_name', coalesce(nullif(hp.display_name, ''), 'Host'),
        'first_to', s.race_to,
        'mode', s.matchmaking_mode,
        'region', s.region,
        'platform', s.platform,
        'game_mod', s.game_mod,
        'allow_cross_region', s.allow_cross_region,
        'player_count', (
          select count(*) from public.session_players sp
           where sp.session_id = s.id and sp.state in ('pool', 'ready', 'break', 'matched')
        ),
        'ready_count', (
          select count(*) from public.session_players sp
           where sp.session_id = s.id and sp.state = 'ready'
        )
      ) as room
    from public.sessions s
    left join public.profiles hp on hp.id = s.host_id
    where s.status = 'live' and s.is_public = true
    order by s.created_at desc
    limit 50
  ) q;
$$;

-- ============================================================ GRANTS
revoke all on function public._tag_mismatch_reason(uuid, public.sessions) from public, anon, authenticated;

revoke all on function public.api_save_profile_v2(text, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.api_save_profile_v2(text, text, text, text, text, text) to authenticated;

revoke all on function public.api_create_room(text, text, integer, boolean, text, text, text) from public, anon, authenticated;
grant execute on function public.api_create_room(text, text, integer, boolean, text, text, text) to authenticated;

revoke all on function public.api_set_room_cross_region(uuid, boolean) from public, anon, authenticated;
grant execute on function public.api_set_room_cross_region(uuid, boolean) to authenticated;

revoke all on function public.api_join_session(text) from public, anon, authenticated;
grant execute on function public.api_join_session(text) to authenticated;

revoke all on function public.api_claim_invite(text) from public, anon, authenticated;
grant execute on function public.api_claim_invite(text) to authenticated;

revoke all on function public.api_set_ready(uuid, boolean) from public, anon, authenticated;
grant execute on function public.api_set_ready(uuid, boolean) to authenticated;

revoke all on function public.api_set_break(uuid, boolean) from public, anon, authenticated;
grant execute on function public.api_set_break(uuid, boolean) to authenticated;

revoke all on function public.api_list_public_rooms() from public, anon, authenticated;
grant execute on function public.api_list_public_rooms() to authenticated;
