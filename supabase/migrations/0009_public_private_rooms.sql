-- Match Draw · 0009: public / private rooms
-- Run this in Supabase Dashboard -> SQL Editor after 0008_activity_quit_resume.sql.

alter table public.sessions add column if not exists is_public boolean not null default false;

create index if not exists sessions_public_live_idx
  on public.sessions (created_at desc)
  where is_public and status = 'live';

-- Room creation now accepts visibility. Drop the old 3-argument signature so
-- PostgREST resolves api_create_room unambiguously.
drop function if exists public.api_create_room(text, text, integer);

create or replace function public.api_create_room(
  p_name text,
  p_mode text default 'manual',
  p_race_to integer default 3,
  p_is_public boolean default false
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
      insert into public.sessions (code, name, host_id, matchmaking_mode, race_to, is_public, status)
      values (v_code, v_name, v_uid, v_mode, v_race_to, v_is_public, 'live')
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

-- Host-only visibility switch.
create or replace function public.api_set_room_visibility(
  p_session_id uuid,
  p_is_public boolean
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
  v_value boolean := coalesce(p_is_public, false);
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then raise exception 'Room not found.'; end if;
  if v_sess.host_id <> v_uid then
    raise exception 'Only the host can change room visibility.';
  end if;
  if v_sess.status <> 'live' then
    raise exception 'This room has ended.';
  end if;
  update public.sessions set is_public = v_value where id = p_session_id;
  return jsonb_build_object('ok', true, 'is_public', v_value);
end;
$$;

-- Public room directory: only safe summary fields, never friend codes, Elo or chat.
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

-- Join a listed public room by id. Re-checks visibility at click time and then
-- uses the normal join flow (duplicate names, removed seats, other live rooms).
create or replace function public.api_join_public_room(p_session_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_sess public.sessions%rowtype;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into v_sess from public.sessions where id = p_session_id;
  if v_sess.id is null then raise exception 'Room not found.'; end if;
  if v_sess.status <> 'live' or not v_sess.is_public then
    raise exception 'This room is no longer public.';
  end if;
  return public.api_join_session(v_sess.code);
end;
$$;

revoke all on function public.api_create_room(text, text, integer, boolean) from public, anon, authenticated;
grant execute on function public.api_create_room(text, text, integer, boolean) to authenticated;
revoke all on function public.api_set_room_visibility(uuid, boolean) from public, anon, authenticated;
grant execute on function public.api_set_room_visibility(uuid, boolean) to authenticated;
revoke all on function public.api_list_public_rooms() from public, anon, authenticated;
grant execute on function public.api_list_public_rooms() to authenticated;
revoke all on function public.api_join_public_room(uuid) from public, anon, authenticated;
grant execute on function public.api_join_public_room(uuid) to authenticated;
