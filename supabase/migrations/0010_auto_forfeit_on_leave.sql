-- Match Draw · 0010: auto-forfeit when a player leaves an active match
-- Run this in Supabase Dashboard -> SQL Editor after 0009_public_private_rooms.sql.

alter table public.matches
  add column if not exists forfeit_by uuid references auth.users(id) on delete set null;
alter table public.matches
  add column if not exists forfeit_at timestamptz;

-- Internal helper: end an active/disputed match as a forfeit. The opponent is
-- awarded the win, scores are cleared, submissions are dropped, and both
-- players return to the pool (the caller then decides the leaver's seat state).
create or replace function public._forfeit_match_internal(
  p_match_id uuid,
  p_forfeit_by uuid
)
returns uuid
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_match public.matches%rowtype;
  v_winner uuid;
begin
  if p_match_id is null or p_forfeit_by is null then return null; end if;

  select * into v_match from public.matches where id = p_match_id for update;
  if v_match.id is null then return null; end if;
  if v_match.status not in ('active', 'disputed') then return null; end if;
  if p_forfeit_by not in (v_match.a_user_id, v_match.b_user_id) then return null; end if;

  v_winner := case
    when p_forfeit_by = v_match.a_user_id then v_match.b_user_id
    else v_match.a_user_id
  end;

  update public.matches
     set status = 'completed',
         score_a = null,
         score_b = null,
         winner_user_id = v_winner,
         completed_at = now(),
         forfeit_by = p_forfeit_by,
         forfeit_at = now(),
         confirmed_by = null,
         confirmed_at = null,
         voided_at = null,
         voided_by = null,
         void_reason = null
   where id = p_match_id;

  delete from public.match_submissions where match_id = p_match_id;

  update public.session_players
     set state = 'pool', ready_at = null, updated_at = now()
   where session_id = v_match.session_id
     and state = 'matched'
     and user_id in (v_match.a_user_id, v_match.b_user_id);

  return v_winner;
end;
$$;

-- Leaving a room while matched now forfeits that match to the opponent instead
-- of blocking the leave. Hosts still end the room (or quit the Activity, which
-- hands off host in api_quit_activity).
create or replace function public.api_leave_session(p_session_id uuid)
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
  v_match_id uuid;
  v_forfeited boolean := false;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then raise exception 'Session not found.'; end if;
  if v_sess.host_id = v_uid then
    raise exception 'Hosts must end the session or transfer host before leaving.';
  end if;
  select * into v_seat from public.session_players
   where session_id = p_session_id and user_id = v_uid and state not in ('left', 'removed') limit 1;
  if v_seat.id is null then raise exception 'You are not in this session.'; end if;

  -- Forfeit any unresolved match for this player, regardless of seat state,
  -- so leaving can never strand an opponent.
  for v_match_id in
    select m.id from public.matches m
     where m.session_id = p_session_id
       and m.status in ('active', 'disputed')
       and (m.a_user_id = v_uid or m.b_user_id = v_uid)
     order by m.created_at desc
  loop
    if public._forfeit_match_internal(v_match_id, v_uid) is not null then
      v_forfeited := true;
    end if;
  end loop;

  update public.session_players
     set state = 'left', ready_at = null, updated_at = now()
   where id = v_seat.id;
  perform public._refresh_auto_queue(p_session_id);
  return jsonb_build_object('ok', true, 'forfeited', v_forfeited);
end;
$$;

-- Closing the Activity is a leave too: any active/disputed match is forfeited
-- first, then the normal host handoff / empty-room end / seat release runs.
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
  v_match_id uuid;
  v_forfeited boolean := false;
  v_was_host boolean;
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

  for v_match_id in
    select m.id from public.matches m
     where m.session_id = p_session_id
       and m.status in ('active', 'disputed')
       and (m.a_user_id = v_uid or m.b_user_id = v_uid)
     order by m.created_at desc
  loop
    if public._forfeit_match_internal(v_match_id, v_uid) is not null then
      v_forfeited := true;
    end if;
  end loop;

  v_was_host := (v_sess.host_id = v_uid);

  if v_was_host then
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
      return jsonb_build_object('left', true, 'ended_room', true, 'forfeited', v_forfeited);
    end if;

    update public.sessions set host_id = v_next.user_id where id = p_session_id;
  end if;

  update public.session_players
     set state = 'left', ready_at = null, updated_at = now()
   where id = v_seat.id;

  perform public._refresh_auto_queue(p_session_id);

  return jsonb_build_object(
    'left', true,
    'host_transferred', v_was_host,
    'forfeited', v_forfeited
  );
end;
$$;

-- Host entering a real score result replaces a forfeit result (clears the
-- forfeit marker and confirmation fields).
create or replace function public.api_host_set_result(p_match_id uuid, p_score_a integer, p_score_b integer)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_sid uuid;
  v_sess public.sessions%rowtype;
  v_match public.matches%rowtype;
  v_winner uuid;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  if p_score_a is null or p_score_b is null then
    raise exception 'Enter both scores.';
  end if;
  if p_score_a < 0 or p_score_a > 99 or p_score_b < 0 or p_score_b > 99 then
    raise exception 'Scores must be whole numbers between 0 and 99.';
  end if;
  select session_id into v_sid from public.matches where id = p_match_id;
  if v_sid is null then raise exception 'Match not found.'; end if;
  select * into v_sess from public.sessions where id = v_sid for update;
  if v_sess.id is null then raise exception 'Match not found.'; end if;
  if v_sess.host_id <> v_uid then
    raise exception 'Only the host can confirm or alter match results.';
  end if;
  if v_sess.status <> 'live' then raise exception 'Session has ended.'; end if;
  select * into v_match from public.matches where id = p_match_id for update;
  if v_match.id is null then raise exception 'Match not found.'; end if;
  if v_match.status = 'voided' then
    raise exception 'Voided matches cannot be edited.';
  end if;
  if not (
    (p_score_a = v_sess.race_to and p_score_b >= 0 and p_score_b < v_sess.race_to)
    or (p_score_b = v_sess.race_to and p_score_a >= 0 and p_score_a < v_sess.race_to)
  ) then
    raise exception 'First to %: the winner needs exactly % and the opponent fewer than %.', v_sess.race_to, v_sess.race_to, v_sess.race_to;
  end if;
  v_winner := case when p_score_a > p_score_b then v_match.a_user_id else v_match.b_user_id end;
  update public.matches
     set status = 'completed',
         score_a = p_score_a,
         score_b = p_score_b,
         winner_user_id = v_winner,
         completed_at = coalesce(v_match.completed_at, now()),
         confirmed_by = v_uid,
         confirmed_at = now(),
         forfeit_by = null,
         forfeit_at = null,
         voided_at = null,
         voided_by = null,
         void_reason = null
   where id = p_match_id;
  if v_match.status in ('active', 'disputed') then
    update public.session_players
       set state = 'pool', ready_at = null, updated_at = now()
     where session_id = v_match.session_id
       and state = 'matched'
       and user_id in (v_match.a_user_id, v_match.b_user_id);
  end if;
  return jsonb_build_object(
    'ok', true, 'status', 'completed', 'match_id', p_match_id,
    'score_a', p_score_a, 'score_b', p_score_b, 'winner_user_id', v_winner
  );
end;
$$;

revoke all on function public._forfeit_match_internal(uuid, uuid) from public, anon, authenticated;
revoke all on function public.api_leave_session(uuid) from public, anon, authenticated;
grant execute on function public.api_leave_session(uuid) to authenticated;
revoke all on function public.api_quit_activity(uuid) from public, anon, authenticated;
grant execute on function public.api_quit_activity(uuid) to authenticated;
revoke all on function public.api_host_set_result(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.api_host_set_result(uuid, integer, integer) to authenticated;
