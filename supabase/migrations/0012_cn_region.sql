-- Match Draw · 0012: add CN (China) region tag
-- Run this in Supabase Dashboard -> SQL Editor after 0011_region_platform_mod_tags.sql.

alter table public.profiles drop constraint if exists profiles_region_check;
alter table public.profiles add constraint profiles_region_check
  check (region is null or region in ('NA', 'EU', 'ASIA', 'OCE', 'LATAM', 'RU', 'CN'));

alter table public.sessions drop constraint if exists sessions_region_check;
alter table public.sessions add constraint sessions_region_check
  check (region in ('ALL', 'NA', 'EU', 'ASIA', 'OCE', 'LATAM', 'RU', 'CN'));

alter table public.session_players drop constraint if exists session_players_region_check;
alter table public.session_players add constraint session_players_region_check
  check (region is null or region in ('NA', 'EU', 'ASIA', 'OCE', 'LATAM', 'RU', 'CN'));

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
  if v_region is not null and v_region not in ('NA', 'EU', 'ASIA', 'OCE', 'LATAM', 'RU', 'CN') then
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
  if v_region not in ('ALL', 'NA', 'EU', 'ASIA', 'OCE', 'LATAM', 'RU', 'CN') then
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

revoke all on function public.api_save_profile_v2(text, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.api_save_profile_v2(text, text, text, text, text, text) to authenticated;
revoke all on function public.api_create_room(text, text, integer, boolean, text, text, text) from public, anon, authenticated;
grant execute on function public.api_create_room(text, text, integer, boolean, text, text, text) to authenticated;
