-- Match Draw · 0008: Discord Activity quit / resume helpers
-- Run this in Supabase Dashboard -> SQL Editor after 0007_discord_activity.sql.

-- Return the caller's current live room membership, if any. Used on Activity
-- launch when browser localStorage is unavailable/cleared so a player is never
-- stranded on the home screen while still seated in a live room.
create or replace function public.api_get_active_room()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(
    (select jsonb_build_object(
        'id', s.id,
        'code', s.code,
        'seat_state', sp.state
      )
       from public.session_players sp
       join public.sessions s on s.id = sp.session_id
      where sp.user_id = auth.uid()
        and sp.state in ('pool', 'ready', 'break', 'matched')
        and s.status = 'live'
      order by sp.updated_at desc nulls last, sp.joined_at desc
      limit 1),
    'null'::jsonb
  );
$$;

-- Best-effort leave called when an Activity page is closed/hidden. Keeps a seat
-- if the player is in an unresolved match (reopening resumes the match panel).
-- A host leaving hands off host to another active player, or ends an otherwise
-- empty room.
create or replace function public.api_quit_activity(p_session_id uuid)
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
  v_next public.session_players%rowtype;
begin
  if v_uid is null then
    return jsonb_build_object('left', false, 'reason', 'not_signed_in');
  end if;

  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null or v_sess.status <> 'live' then
    return jsonb_build_object('left', false, 'reason', 'no_live_session');
  end if;

  select * into v_seat from public.session_players
   where session_id = p_session_id and user_id = v_uid
     and state in ('pool', 'ready', 'break', 'matched')
   limit 1;
  if v_seat.id is null then
    return jsonb_build_object('left', false, 'reason', 'not_seated');
  end if;

  if exists (
    select 1 from public.matches m
     where m.session_id = p_session_id
       and m.status in ('active', 'disputed')
       and (m.a_user_id = v_uid or m.b_user_id = v_uid)
  ) then
    return jsonb_build_object('left', false, 'reason', 'active_match');
  end if;

  if v_sess.host_id = v_uid then
    select * into v_next from public.session_players
     where session_id = p_session_id
       and user_id is not null
       and user_id <> v_uid
       and state in ('pool', 'ready', 'break', 'matched')
     order by (state = 'matched'), joined_at asc
     limit 1;

    if v_next.id is null then
      perform public.api_end_session(p_session_id);
      update public.session_players
         set state = 'left', ready_at = null, updated_at = now()
       where id = v_seat.id;
      return jsonb_build_object('left', true, 'ended_room', true);
    end if;

    update public.sessions set host_id = v_next.user_id where id = p_session_id;
  end if;

  update public.session_players
     set state = 'left', ready_at = null, updated_at = now()
   where id = v_seat.id;

  return jsonb_build_object(
    'left', true,
    'host_transferred', (v_sess.host_id = v_uid)
  );
end;
$$;

revoke all on function public.api_get_active_room() from public, anon, authenticated;
grant execute on function public.api_get_active_room() to authenticated;
revoke all on function public.api_quit_activity(uuid) from public, anon, authenticated;
grant execute on function public.api_quit_activity(uuid) to authenticated;
