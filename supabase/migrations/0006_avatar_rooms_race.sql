-- Match Draw · 0006: mask avatar on profile, room creation with first-to-X, room avatar lookup
-- Run this in Supabase Dashboard -> SQL Editor after 0005_host_elo.sql.

alter table public.profiles add column if not exists avatar text;
alter table public.profiles drop constraint if exists profiles_avatar_check;
alter table public.profiles add constraint profiles_avatar_check
  check (avatar is null or avatar ~ '^[a-z0-9-]{1,64}$');

-- Save profile with optional mask avatar. Keeps the old 2-argument api_save_profile intact.
create or replace function public.api_save_profile_v2(
  p_display_name text,
  p_friend_code text default null,
  p_avatar text default null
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
  v_profile public.profiles%rowtype;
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
  insert into public.profiles (id, display_name, friend_code, avatar)
  values (v_uid, v_name, v_code, v_avatar)
  on conflict (id) do update
    set display_name = excluded.display_name,
        friend_code = excluded.friend_code,
        avatar = excluded.avatar,
        updated_at = now()
  returning * into v_profile;
  return jsonb_build_object(
    'id', v_profile.id,
    'display_name', v_profile.display_name,
    'friend_code', v_profile.friend_code,
    'avatar', v_profile.avatar
  );
end;
$$;

-- Create a room with a chosen first-to-X target (1-10, default 3).
create or replace function public.api_create_room(
  p_name text,
  p_mode text default 'manual',
  p_race_to integer default 3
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
  v_sess public.sessions%rowtype;
  v_attempt integer := 0;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  if v_race_to < 1 or v_race_to > 10 then
    raise exception 'First-to target must be between 1 and 10.';
  end if;
  select * into v_prof from public.profiles where id = v_uid;
  if v_prof.id is null then raise exception 'Save your display name first.'; end if;
  v_name := public._norm_text(p_name, 40, 'Room name');
  if exists (
    select 1 from public.session_players sp
    join public.sessions s on s.id = sp.session_id
    where sp.user_id = v_uid and sp.state in ('pool', 'ready', 'break', 'matched') and s.status = 'live'
  ) then
    raise exception 'You are already in a live session. Leave it before creating another.';
  end if;
  loop
    v_attempt := v_attempt + 1;
    v_code := public._new_code(6);
    begin
      insert into public.sessions (code, name, host_id, matchmaking_mode, race_to, status)
      values (v_code, v_name, v_uid, v_mode, v_race_to, 'live')
      returning * into v_sess;
      exit;
    exception when unique_violation then
      if v_attempt >= 8 then
        raise exception 'Could not allocate a room code. Try again.';
      end if;
    end;
  end loop;
  insert into public.session_players (session_id, user_id, display_name, state)
  values (v_sess.id, v_uid, v_prof.display_name, 'pool');
  return to_jsonb(v_sess) || jsonb_build_object('resumed', false);
end;
$$;

-- Avatars of active players in a room, readable only by room members.
create or replace function public.api_get_room_avatars(p_session_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_out jsonb := '{}'::jsonb;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  if not public._is_session_member(p_session_id) then
    raise exception 'Not a member of this room.';
  end if;
  select coalesce(jsonb_object_agg(sp.user_id::text, p.avatar), '{}'::jsonb)
    into v_out
    from public.session_players sp
    join public.profiles p on p.id = sp.user_id
   where sp.session_id = p_session_id
     and sp.user_id is not null
     and sp.state in ('pool', 'ready', 'break', 'matched')
     and p.avatar is not null;
  return v_out;
end;
$$;

revoke all on function public.api_save_profile_v2(text, text, text) from public, anon, authenticated;
grant execute on function public.api_save_profile_v2(text, text, text) to authenticated;
revoke all on function public.api_create_room(text, text, integer) from public, anon, authenticated;
grant execute on function public.api_create_room(text, text, integer) to authenticated;
revoke all on function public.api_get_room_avatars(uuid) from public, anon, authenticated;
grant execute on function public.api_get_room_avatars(uuid) to authenticated;
