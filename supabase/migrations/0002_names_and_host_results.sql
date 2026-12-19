-- Match Draw · 0002: unique session names, host-confirmed results, soft contact close
-- Run this in Supabase Dashboard -> SQL Editor after 0001_init.sql.

-- ============================================================ columns
alter table public.matches add column if not exists confirmed_by uuid references auth.users(id);
alter table public.matches add column if not exists confirmed_at timestamptz;

-- ============================================================ auto-suffix duplicate names
-- Returns p_base when free; otherwise "Name (1)", "Name (2)", ... within 24 chars.
create or replace function public._unique_seat_name(p_session_id uuid, p_base text)
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_base text := rtrim(left(btrim(coalesce(p_base, '')), 24));
  v_candidate text;
  v_suffix text;
  v_n integer := 0;
begin
  if v_base = '' then
    raise exception 'Player name is required.';
  end if;
  loop
    if v_n = 0 then
      v_candidate := v_base;
    else
      v_suffix := ' (' || v_n || ')';
      v_candidate := rtrim(left(v_base, greatest(1, 24 - char_length(v_suffix)))) || v_suffix;
    end if;
    if not exists (
      select 1 from public.session_players
      where session_id = p_session_id
        and lower(display_name) = lower(v_candidate)
        and state not in ('removed', 'left')
    ) then
      return v_candidate;
    end if;
    v_n := v_n + 1;
    if v_n > 999 then
      raise exception 'Could not allocate a unique player name.';
    end if;
  end loop;
end;
$$;

-- ============================================================ join with auto-suffix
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
begin
  if v_uid is null then
    raise exception 'Not signed in.';
  end if;
  select * into v_prof from public.profiles where id = v_uid;
  if v_prof.id is null then
    raise exception 'Save your display name first.';
  end if;
  v_code := upper(btrim(coalesce(p_code, '')));
  if v_code !~ '^[A-Z0-9]{6}$' then
    raise exception 'Enter a valid 6-character session code.';
  end if;
  select * into v_sess from public.sessions where code = v_code;
  if v_sess.id is null then
    raise exception 'Session not found.';
  end if;
  select * into v_sess from public.sessions where id = v_sess.id for update;
  if v_sess.status <> 'live' then
    raise exception 'That session has ended.';
  end if;
  if exists (
    select 1 from public.session_players
    where session_id = v_sess.id and user_id = v_uid and state = 'removed'
  ) then
    raise exception 'You were removed from this session. Ask the host for a new invite.';
  end if;
  select * into v_existing from public.session_players
   where session_id = v_sess.id and user_id = v_uid and state <> 'removed' limit 1;
  if v_existing.id is not null then
    if v_existing.state = 'left' then
      v_seat_name := public._unique_seat_name(v_sess.id, v_prof.display_name);
      update public.session_players
         set state = 'pool', ready_at = null, display_name = v_seat_name, updated_at = now()
       where id = v_existing.id;
    else
      v_seat_name := v_existing.display_name;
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
  insert into public.session_players (session_id, user_id, display_name, state)
  values (v_sess.id, v_uid, v_seat_name, 'pool');
  return to_jsonb(v_sess) || jsonb_build_object('resumed', false, 'seat_name', v_seat_name);
end;
$$;

-- ============================================================ invite with auto-suffix
create or replace function public.api_invite_player(p_session_id uuid, p_display_name text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_sess public.sessions%rowtype;
  v_name text;
  v_seat_name text;
  v_code text;
  v_pid uuid;
  v_attempt integer := 0;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then raise exception 'Session not found.'; end if;
  if v_sess.host_id <> v_uid then raise exception 'Only the host can add players.'; end if;
  if v_sess.status <> 'live' then raise exception 'Session has ended.'; end if;
  v_name := public._norm_text(p_display_name, 24, 'Player name');
  v_seat_name := public._unique_seat_name(p_session_id, v_name);
  loop
    v_attempt := v_attempt + 1;
    v_code := public._new_code(6);
    begin
      insert into public.session_players (session_id, display_name, state, invite_code)
      values (p_session_id, v_seat_name, 'invited', v_code)
      returning id into v_pid;
      exit;
    exception when unique_violation then
      if v_attempt >= 8 then raise exception 'Could not allocate an invite code. Try again.'; end if;
    end;
  end loop;
  return jsonb_build_object('player_id', v_pid, 'invite_code', v_code, 'display_name', v_seat_name);
end;
$$;

-- ============================================================ host confirms / alters a result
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

-- ============================================================ contact lookup: closed matches return null
create or replace function public.api_get_match_contact(p_match_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  m public.matches%rowtype;
  v_opp uuid;
  v_name text;
  v_code text;
  p public.profiles%rowtype;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into m from public.matches where id = p_match_id;
  if m.id is null then raise exception 'Match not found.'; end if;
  if v_uid <> m.a_user_id and v_uid <> m.b_user_id then
    raise exception 'Only the matched players can see contact details.';
  end if;
  if m.status not in ('active', 'disputed') then
    return null;
  end if;
  if not exists (select 1 from public.sessions s where s.id = m.session_id and s.status = 'live') then
    return null;
  end if;
  if v_uid = m.a_user_id then
    v_opp := m.b_user_id;
    v_name := m.b_name;
  else
    v_opp := m.a_user_id;
    v_name := m.a_name;
  end if;
  select * into p from public.profiles where id = v_opp;
  if p.id is not null then
    v_code := p.friend_code;
  else
    v_code := null;
  end if;
  return jsonb_build_object(
    'match_id', m.id,
    'opponent_user_id', v_opp,
    'opponent_name', v_name,
    'friend_code', v_code,
    'friend_code_saved', v_code is not null
  );
end;
$$;

-- ============================================================ grants for new / replaced functions
revoke all on function public._unique_seat_name(uuid, text) from public, anon, authenticated;

revoke all on function public.api_join_session(text) from public, anon, authenticated;
grant execute on function public.api_join_session(text) to authenticated;
revoke all on function public.api_invite_player(uuid, text) from public, anon, authenticated;
grant execute on function public.api_invite_player(uuid, text) to authenticated;
revoke all on function public.api_get_match_contact(uuid) from public, anon, authenticated;
grant execute on function public.api_get_match_contact(uuid) to authenticated;
revoke all on function public.api_host_set_result(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.api_host_set_result(uuid, integer, integer) to authenticated;
