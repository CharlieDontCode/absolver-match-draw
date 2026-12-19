-- Match Draw · 0004: host-only manual pairing + smart automatic pairing
-- Run this in Supabase Dashboard -> SQL Editor after 0003_lobby_chat.sql.

-- ============================================================ session options / queue deadline
alter table public.sessions add column if not exists prefer_new_opponents boolean not null default true;
alter table public.sessions add column if not exists balance_elo boolean not null default true;
alter table public.sessions add column if not exists auto_pair_at timestamptz;
alter table public.sessions add column if not exists pair_window_seconds integer not null default 12
  check (pair_window_seconds between 5 and 60);

-- ============================================================ smart pairing engine
create or replace function public._run_smart_pairing(p_session_id uuid)
returns integer
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_sess public.sessions%rowtype;
  v_seats uuid[];
  v_users uuid[];
  v_ready_at timestamptz[];
  v_joined timestamptz[];
  v_n integer;
  v_i integer;
  v_j integer;
  v_round integer;
  v_sit integer;
  v_used boolean[];
  v_ratings jsonb := '{}'::jsonb;
  v_played jsonb := '{}'::jsonb;
  v_m record;
  v_ra numeric;
  v_rb numeric;
  v_ea numeric;
  v_met integer;
  v_score numeric;
  v_best_score numeric;
  v_best_i integer;
  v_best_j integer;
  v_pairs integer := 0;
  v_match_id uuid;
  v_p integer;
  v_t timestamptz;
  v_best_p integer;
  v_best_t timestamptz;
begin
  select * into v_sess from public.sessions where id = p_session_id;
  if v_sess.id is null then return 0; end if;
  if v_sess.status <> 'live' or v_sess.matchmaking_mode <> 'auto' then
    update public.sessions set auto_pair_at = null where id = p_session_id and auto_pair_at is not null;
    return 0;
  end if;

  select array_agg(id order by ready_at nulls last, joined_at, id),
         array_agg(user_id order by ready_at nulls last, joined_at, id),
         array_agg(ready_at order by ready_at nulls last, joined_at, id),
         array_agg(joined_at order by ready_at nulls last, joined_at, id)
    into v_seats, v_users, v_ready_at, v_joined
    from public.session_players
   where session_id = p_session_id and state = 'ready' and user_id is not null;

  v_n := coalesce(array_length(v_seats, 1), 0);
  if v_n < 2 then
    update public.sessions set auto_pair_at = null where id = p_session_id and auto_pair_at is not null;
    return 0;
  end if;

  -- Hidden Elo: rebuilt only from confirmed matches in this session. Never exposed.
  for v_m in
    select * from public.matches
     where session_id = p_session_id and status = 'completed' and winner_user_id is not null
     order by completed_at nulls last, created_at, id
  loop
    v_ra := coalesce((v_ratings ->> v_m.a_user_id::text)::numeric, 1000);
    v_rb := coalesce((v_ratings ->> v_m.b_user_id::text)::numeric, 1000);
    v_ea := 1.0 / (1.0 + power(10.0, (v_rb - v_ra) / 400.0));
    if v_m.winner_user_id = v_m.a_user_id then
      v_ra := v_ra + 24.0 * (1.0 - v_ea);
      v_rb := v_rb + 24.0 * (0.0 - (1.0 - v_ea));
    else
      v_ra := v_ra + 24.0 * (0.0 - v_ea);
      v_rb := v_rb + 24.0 * (1.0 - (1.0 - v_ea));
    end if;
    v_ratings := jsonb_set(v_ratings, array[v_m.a_user_id::text], to_jsonb(round(v_ra, 4)));
    v_ratings := jsonb_set(v_ratings, array[v_m.b_user_id::text], to_jsonb(round(v_rb, 4)));
    v_played := jsonb_set(v_played, array[v_m.a_user_id::text],
      to_jsonb(coalesce((v_played ->> v_m.a_user_id::text)::integer, 0) + 1));
    v_played := jsonb_set(v_played, array[v_m.b_user_id::text],
      to_jsonb(coalesce((v_played ->> v_m.b_user_id::text)::integer, 0) + 1));
  end loop;

  v_used := array_fill(false, ARRAY[v_n]);

  -- Odd ready count: the player with the most games sits out; ties go to the latest Ready.
  if (v_n % 2) = 1 then
    v_sit := 1;
    v_best_p := -1;
    v_best_t := null;
    for v_i in 1..v_n loop
      v_p := coalesce((v_played ->> v_users[v_i]::text)::integer, 0);
      v_t := coalesce(v_ready_at[v_i], v_joined[v_i]);
      if v_p > v_best_p or (v_p = v_best_p and v_best_t is not null and v_t > v_best_t) then
        v_sit := v_i;
        v_best_p := v_p;
        v_best_t := v_t;
      end if;
    end loop;
    v_used[v_sit] := true;
  end if;

  -- Best-pair greedy matching.
  for v_round in 1..floor(v_n / 2.0)::integer loop
    v_best_score := null;
    v_best_i := null;
    v_best_j := null;
    for v_i in 1..v_n loop
      continue when v_used[v_i];
      continue when v_i = v_n;
      for v_j in (v_i + 1)..v_n loop
        continue when v_used[v_j];
        v_score := 0;
        if v_sess.prefer_new_opponents then
          select count(*) into v_met from public.matches
           where session_id = p_session_id and status = 'completed'
             and ((a_user_id = v_users[v_i] and b_user_id = v_users[v_j])
               or (a_user_id = v_users[v_j] and b_user_id = v_users[v_i]));
          if v_met = 0 then
            v_score := v_score + 1000;
          else
            v_score := v_score - (v_met * 100);
          end if;
        end if;
        if v_sess.balance_elo then
          v_ra := coalesce((v_ratings ->> v_users[v_i]::text)::numeric, 1000);
          v_rb := coalesce((v_ratings ->> v_users[v_j]::text)::numeric, 1000);
          v_score := v_score - abs(v_ra - v_rb) * 1.5;
        end if;
        if v_sess.prefer_new_opponents then
          v_score := v_score - (
            coalesce((v_played ->> v_users[v_i]::text)::integer, 0) +
            coalesce((v_played ->> v_users[v_j]::text)::integer, 0)
          ) * 4.0;
        end if;
        if v_best_score is null or v_score > v_best_score + 0.000001 then
          v_best_score := v_score;
          v_best_i := v_i;
          v_best_j := v_j;
        end if;
      end loop;
    end loop;
    exit when v_best_i is null or v_best_j is null;
    v_match_id := public._make_match(p_session_id, v_seats[v_best_i], v_seats[v_best_j]);
    v_used[v_best_i] := true;
    v_used[v_best_j] := true;
    v_pairs := v_pairs + 1;
  end loop;

  update public.sessions set auto_pair_at = null where id = p_session_id;
  return v_pairs;
end;
$$;

-- ============================================================ queue window helper
create or replace function public._refresh_auto_queue(p_session_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_sess public.sessions%rowtype;
  v_count integer;
begin
  select * into v_sess from public.sessions where id = p_session_id;
  if v_sess.id is null then return; end if;
  if v_sess.status <> 'live' or v_sess.matchmaking_mode <> 'auto' then
    update public.sessions set auto_pair_at = null where id = p_session_id and auto_pair_at is not null;
    return;
  end if;
  select count(*) into v_count
    from public.session_players
   where session_id = p_session_id and state = 'ready' and user_id is not null;
  if v_count < 2 then
    update public.sessions set auto_pair_at = null where id = p_session_id and auto_pair_at is not null;
  elsif v_sess.auto_pair_at is null then
    update public.sessions
       set auto_pair_at = now() + make_interval(secs => v_sess.pair_window_seconds)
     where id = p_session_id;
  end if;
end;
$$;

-- ============================================================ manual pairing: host-selected only
create or replace function public.api_draw_match(p_session_id uuid, p_player_a uuid default null, p_player_b uuid default null)
returns uuid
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
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then raise exception 'Session not found.'; end if;
  if v_sess.host_id <> v_uid then raise exception 'Only the host can pair players.'; end if;
  if v_sess.status <> 'live' then raise exception 'Session has ended.'; end if;
  if v_sess.matchmaking_mode <> 'manual' then
    raise exception 'Switch to manual matchmaking to pair players by hand.';
  end if;
  if p_player_a is null or p_player_b is null then
    raise exception 'Select two Ready players to pair.';
  end if;
  return public._make_match(p_session_id, p_player_a, p_player_b);
end;
$$;

-- ============================================================ ready / break / leave with queue refresh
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
  if v_seat.state = 'break' then raise exception 'You are in the breakroom. Return to the pool first.'; end if;
  if p_ready then
    if v_seat.state <> 'ready' then
      update public.session_players
         set state = 'ready', ready_at = now(), updated_at = now()
       where id = v_seat.id;
    end if;
  else
    if v_seat.state = 'ready' then
      update public.session_players
         set state = 'pool', ready_at = null, updated_at = now()
       where id = v_seat.id;
    end if;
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
  else
    if v_seat.state = 'break' then
      update public.session_players
         set state = 'pool', ready_at = null, updated_at = now()
       where id = v_seat.id;
    end if;
  end if;
  perform public._refresh_auto_queue(p_session_id);
  return jsonb_build_object('ok', true);
end;
$$;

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
  if v_seat.state = 'matched' then
    raise exception 'Finish your active match or ask the host to void it before leaving.';
  end if;
  update public.session_players
     set state = 'left', ready_at = null, updated_at = now()
   where id = v_seat.id;
  perform public._refresh_auto_queue(p_session_id);
  return jsonb_build_object('ok', true);
end;
$$;

-- ============================================================ mode / options
create or replace function public.api_set_mode(p_session_id uuid, p_mode text)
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
  if p_mode not in ('auto', 'manual') then raise exception 'Invalid matchmaking mode.'; end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then raise exception 'Session not found.'; end if;
  if v_sess.host_id <> v_uid then raise exception 'Only the host can change matchmaking.'; end if;
  if v_sess.status <> 'live' then raise exception 'Session has ended.'; end if;
  if v_sess.matchmaking_mode <> p_mode then
    update public.sessions set matchmaking_mode = p_mode where id = p_session_id;
  end if;
  perform public._refresh_auto_queue(p_session_id);
  select * into v_sess from public.sessions where id = p_session_id;
  return to_jsonb(v_sess);
end;
$$;

create or replace function public.api_set_matchmaking_options(p_session_id uuid, p_prefer_new boolean default null, p_balance_elo boolean default null)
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
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then raise exception 'Session not found.'; end if;
  if v_sess.host_id <> v_uid then raise exception 'Only the host can change pairing options.'; end if;
  if v_sess.status <> 'live' then raise exception 'Session has ended.'; end if;
  update public.sessions
     set prefer_new_opponents = coalesce(p_prefer_new, prefer_new_opponents),
         balance_elo = coalesce(p_balance_elo, balance_elo)
   where id = p_session_id;
  select * into v_sess from public.sessions where id = p_session_id;
  return to_jsonb(v_sess);
end;
$$;

-- ============================================================ host pairing actions + auto tick
create or replace function public.api_pair_ready_now(p_session_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_sess public.sessions%rowtype;
  v_pairs integer := 0;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then raise exception 'Session not found.'; end if;
  if v_sess.host_id <> v_uid then raise exception 'Only the host can start pairing.'; end if;
  if v_sess.status <> 'live' then raise exception 'Session has ended.'; end if;
  if v_sess.matchmaking_mode <> 'auto' then
    raise exception 'Pairing now is only for automatic matchmaking.';
  end if;
  v_pairs := public._run_smart_pairing(p_session_id);
  select * into v_sess from public.sessions where id = p_session_id;
  return jsonb_build_object('ok', true, 'paired', v_pairs, 'auto_pair_at', v_sess.auto_pair_at);
end;
$$;

create or replace function public.api_auto_tick(p_session_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_sess public.sessions%rowtype;
  v_pairs integer := 0;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then raise exception 'Session not found.'; end if;
  if not exists (
    select 1 from public.session_players
    where session_id = p_session_id and user_id = v_uid and state in ('pool', 'ready', 'break', 'matched')
  ) then
    raise exception 'You are not seated in this session.';
  end if;
  if v_sess.status <> 'live' or v_sess.matchmaking_mode <> 'auto' then
    return jsonb_build_object('ok', true, 'paired', 0, 'auto_pair_at', null);
  end if;
  if v_sess.auto_pair_at is null then
    perform public._refresh_auto_queue(p_session_id);
  elsif v_sess.auto_pair_at <= now() then
    v_pairs := public._run_smart_pairing(p_session_id);
  end if;
  select * into v_sess from public.sessions where id = p_session_id;
  return jsonb_build_object('ok', true, 'paired', v_pairs, 'auto_pair_at', v_sess.auto_pair_at);
end;
$$;

-- ============================================================ host moving / removing players
create or replace function public.api_move_to_break(p_session_id uuid, p_player_id uuid)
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
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then raise exception 'Session not found.'; end if;
  if v_sess.host_id <> v_uid then raise exception 'Only the host can move players to the breakroom.'; end if;
  if v_sess.status <> 'live' then raise exception 'Session has ended.'; end if;
  select * into v_seat from public.session_players
   where id = p_player_id and session_id = p_session_id for update;
  if v_seat.id is null then raise exception 'Player not found in this session.'; end if;
  if v_seat.state in ('matched', 'invited', 'removed', 'left') then
    raise exception 'Only players in the pool or ready list can be moved to the breakroom.';
  end if;
  if v_seat.state in ('pool', 'ready') then
    update public.session_players
       set state = 'break', ready_at = null, updated_at = now()
     where id = v_seat.id;
  end if;
  perform public._refresh_auto_queue(p_session_id);
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.api_remove_player(p_session_id uuid, p_player_id uuid)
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
  v_match public.matches%rowtype;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then raise exception 'Session not found.'; end if;
  if v_sess.host_id <> v_uid then raise exception 'Only the host can remove players.'; end if;
  if v_sess.status <> 'live' then raise exception 'Session has ended.'; end if;
  select * into v_seat from public.session_players
   where id = p_player_id and session_id = p_session_id for update;
  if v_seat.id is null then raise exception 'Player not found in this session.'; end if;
  if v_seat.user_id = v_uid then
    raise exception 'You cannot remove yourself as host. Transfer host or end the session.';
  end if;
  if v_seat.state = 'removed' then
    return jsonb_build_object('ok', true);
  end if;
  if v_seat.state = 'invited' or v_seat.user_id is null then
    delete from public.session_players where id = v_seat.id;
    perform public._refresh_auto_queue(p_session_id);
    return jsonb_build_object('ok', true);
  end if;
  if v_seat.state = 'matched' then
    select * into v_match from public.matches
     where session_id = p_session_id and status in ('active', 'disputed')
       and (a_user_id = v_seat.user_id or b_user_id = v_seat.user_id)
     order by created_at desc limit 1;
    if v_match.id is not null then
      perform public._void_match_internal(v_match.id, v_uid, 'Player removed by host');
    end if;
  end if;
  update public.session_players
     set state = 'removed', ready_at = null, invite_code = null, updated_at = now()
   where id = v_seat.id;
  perform public._refresh_auto_queue(p_session_id);
  return jsonb_build_object('ok', true);
end;
$$;

-- ============================================================ cleanup old internals and grants
drop function if exists public._pair_ready(uuid);

revoke all on function public._run_smart_pairing(uuid) from public, anon, authenticated;
revoke all on function public._refresh_auto_queue(uuid) from public, anon, authenticated;

revoke all on function public.api_draw_match(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.api_draw_match(uuid, uuid, uuid) to authenticated;
revoke all on function public.api_set_ready(uuid, boolean) from public, anon, authenticated;
grant execute on function public.api_set_ready(uuid, boolean) to authenticated;
revoke all on function public.api_set_break(uuid, boolean) from public, anon, authenticated;
grant execute on function public.api_set_break(uuid, boolean) to authenticated;
revoke all on function public.api_leave_session(uuid) from public, anon, authenticated;
grant execute on function public.api_leave_session(uuid) to authenticated;
revoke all on function public.api_set_mode(uuid, text) from public, anon, authenticated;
grant execute on function public.api_set_mode(uuid, text) to authenticated;
revoke all on function public.api_move_to_break(uuid, uuid) from public, anon, authenticated;
grant execute on function public.api_move_to_break(uuid, uuid) to authenticated;
revoke all on function public.api_remove_player(uuid, uuid) from public, anon, authenticated;
grant execute on function public.api_remove_player(uuid, uuid) to authenticated;
revoke all on function public.api_set_matchmaking_options(uuid, boolean, boolean) from public, anon, authenticated;
grant execute on function public.api_set_matchmaking_options(uuid, boolean, boolean) to authenticated;
revoke all on function public.api_pair_ready_now(uuid) from public, anon, authenticated;
grant execute on function public.api_pair_ready_now(uuid) to authenticated;
revoke all on function public.api_auto_tick(uuid) from public, anon, authenticated;
grant execute on function public.api_auto_tick(uuid) to authenticated;
