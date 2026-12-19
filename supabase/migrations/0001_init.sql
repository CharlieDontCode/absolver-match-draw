-- Absolver Match Draw · Supabase schema, RLS and atomic lobby functions
-- Paste this whole file into Supabase Dashboard -> SQL Editor -> Run.
-- Safe to run once on a fresh project. It does not drop existing tables.

-- ============================================================ tables
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null check (char_length(display_name) between 1 and 24),
  friend_code text check (friend_code is null or friend_code ~ '^[A-Za-z0-9-]{4,32}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.sessions (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[A-Z0-9]{6}$'),
  name text not null check (char_length(name) between 1 and 40),
  host_id uuid not null references auth.users(id),
  matchmaking_mode text not null default 'manual' check (matchmaking_mode in ('manual', 'auto')),
  race_to integer not null default 3 check (race_to between 1 and 10),
  status text not null default 'live' check (status in ('live', 'ended')),
  created_at timestamptz not null default now(),
  ended_at timestamptz
);
create index if not exists sessions_host_idx on public.sessions(host_id);
create index if not exists sessions_status_idx on public.sessions(status);

create table if not exists public.session_players (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  user_id uuid references auth.users(id) on delete set null,
  display_name text not null check (char_length(display_name) between 1 and 24),
  state text not null default 'pool' check (state in ('invited', 'pool', 'ready', 'break', 'matched', 'left', 'removed')),
  invite_code text check (invite_code is null or invite_code ~ '^[A-Z0-9]{6}$'),
  ready_at timestamptz,
  joined_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists session_players_session_idx on public.session_players(session_id);
create index if not exists session_players_user_idx on public.session_players(user_id);
create unique index if not exists session_players_invite_code_idx
  on public.session_players(invite_code) where invite_code is not null;
create unique index if not exists session_players_user_seat_idx
  on public.session_players(session_id, user_id) where user_id is not null and state <> 'removed';
create unique index if not exists session_players_name_idx
  on public.session_players(session_id, lower(display_name)) where state not in ('removed', 'left');

create table if not exists public.matches (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  status text not null default 'active' check (status in ('active', 'disputed', 'completed', 'voided')),
  a_user_id uuid not null references auth.users(id),
  b_user_id uuid not null references auth.users(id),
  a_name text not null,
  b_name text not null,
  score_a integer check (score_a is null or score_a between 0 and 99),
  score_b integer check (score_b is null or score_b between 0 and 99),
  winner_user_id uuid references auth.users(id),
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  voided_at timestamptz,
  voided_by uuid references auth.users(id),
  void_reason text check (void_reason is null or char_length(void_reason) <= 200),
  check (a_user_id <> b_user_id)
);
create index if not exists matches_session_idx on public.matches(session_id, created_at desc);
create index if not exists matches_a_idx on public.matches(a_user_id);
create index if not exists matches_b_idx on public.matches(b_user_id);

create table if not exists public.match_submissions (
  match_id uuid not null references public.matches(id) on delete cascade,
  user_id uuid not null references auth.users(id),
  score_for integer not null check (score_for between 0 and 99),
  score_against integer not null check (score_against between 0 and 99),
  submitted_at timestamptz not null default now(),
  primary key (match_id, user_id)
);

-- ============================================================ helpers
create or replace function public._norm_text(p_text text, p_max integer, p_label text)
returns text
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v text := btrim(coalesce(p_text, ''));
begin
  if char_length(v) < 1 or char_length(v) > p_max then
    raise exception '% must be 1-% characters.', p_label, p_max;
  end if;
  if v ~ '[[:cntrl:]]' then
    raise exception '% contains invalid characters.', p_label;
  end if;
  return v;
end;
$$;

create or replace function public._new_code(p_len integer default 6)
returns text
language plpgsql
volatile
set search_path = public, pg_temp
as $$
declare
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_out text := '';
  i integer;
begin
  for i in 1..p_len loop
    v_out := v_out || substr(alphabet, 1 + floor(random() * length(alphabet))::integer, 1);
  end loop;
  return v_out;
end;
$$;

create or replace function public._is_session_member(p_session_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
      select 1 from public.sessions s
      where s.id = p_session_id and s.host_id = auth.uid()
    )
    or exists (
      select 1 from public.session_players sp
      where sp.session_id = p_session_id and sp.user_id = auth.uid() and sp.state <> 'removed'
    );
$$;

create or replace function public._match_submissions_visible(p_match_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.matches m
    where m.id = p_match_id
      and (m.a_user_id = auth.uid() or m.b_user_id = auth.uid())
      and m.status in ('disputed', 'completed', 'voided')
  );
$$;

-- ============================================================ internal game functions
create or replace function public._make_match(p_session_id uuid, p_a_id uuid, p_b_id uuid)
returns uuid
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  va public.session_players%rowtype;
  vb public.session_players%rowtype;
  v_id uuid;
begin
  if p_a_id is null or p_b_id is null or p_a_id = p_b_id then
    raise exception 'Choose two different ready players.';
  end if;
  select * into va from public.session_players where id = p_a_id and session_id = p_session_id for update;
  select * into vb from public.session_players where id = p_b_id and session_id = p_session_id for update;
  if va.id is null or vb.id is null then
    raise exception 'Player seat not found in this session.';
  end if;
  if va.state <> 'ready' or vb.state <> 'ready' then
    raise exception 'Both players must press Ready before a match starts.';
  end if;
  if va.user_id is null or vb.user_id is null then
    raise exception 'Both seats must be claimed by players.';
  end if;
  insert into public.matches (session_id, a_user_id, b_user_id, a_name, b_name, status)
  values (p_session_id, va.user_id, vb.user_id, va.display_name, vb.display_name, 'active')
  returning id into v_id;
  update public.session_players
     set state = 'matched', ready_at = null, updated_at = now()
   where id in (va.id, vb.id);
  return v_id;
end;
$$;

create or replace function public._pair_ready(p_session_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_sess public.sessions%rowtype;
  v_a uuid;
  v_b uuid;
  v_match uuid;
begin
  select * into v_sess from public.sessions where id = p_session_id;
  if v_sess.id is null or v_sess.status <> 'live' or v_sess.matchmaking_mode <> 'auto' then
    return;
  end if;
  loop
    select id into v_a
      from public.session_players
     where session_id = p_session_id and state = 'ready' and user_id is not null
     order by ready_at nulls last, joined_at, id
     limit 1;
    exit when v_a is null;
    select id into v_b
      from public.session_players
     where session_id = p_session_id and state = 'ready' and user_id is not null and id <> v_a
     order by ready_at nulls last, joined_at, id
     limit 1;
    exit when v_b is null;
    v_match := public._make_match(p_session_id, v_a, v_b);
  end loop;
end;
$$;

create or replace function public._void_match_internal(p_match_id uuid, p_by uuid, p_reason text)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  m public.matches%rowtype;
  v_reason text;
begin
  select * into m from public.matches where id = p_match_id for update;
  if m.id is null then
    raise exception 'Match not found.';
  end if;
  if m.status = 'voided' then
    return;
  end if;
  v_reason := nullif(btrim(coalesce(p_reason, '')), '');
  if v_reason is not null then
    v_reason := left(v_reason, 200);
  end if;
  update public.matches
     set status = 'voided', voided_at = now(), voided_by = p_by, void_reason = v_reason,
         score_a = case when m.status in ('active', 'disputed') then null else m.score_a end,
         score_b = case when m.status in ('active', 'disputed') then null else m.score_b end,
         winner_user_id = case when m.status in ('active', 'disputed') then null else m.winner_user_id end,
         completed_at = case when m.status in ('active', 'disputed') then null else m.completed_at end
   where id = p_match_id;
  if m.status in ('active', 'disputed') then
    update public.session_players
       set state = 'pool', ready_at = null, updated_at = now()
     where session_id = m.session_id
       and state = 'matched'
       and user_id in (m.a_user_id, m.b_user_id);
  end if;
end;
$$;

-- ============================================================ player / profile API
create or replace function public.api_save_profile(p_display_name text, p_friend_code text default null)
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
  v_profile public.profiles%rowtype;
begin
  if v_uid is null then
    raise exception 'Not signed in.';
  end if;
  v_name := public._norm_text(p_display_name, 24, 'Display name');
  v_code := nullif(btrim(coalesce(p_friend_code, '')), '');
  if v_code is not null then
    v_code := replace(v_code, ' ', '');
    if v_code !~ '^[A-Za-z0-9-]{4,32}$' then
      raise exception 'Friend code must be 4-32 letters, digits or dashes.';
    end if;
  end if;
  insert into public.profiles (id, display_name, friend_code)
  values (v_uid, v_name, v_code)
  on conflict (id) do update
    set display_name = excluded.display_name,
        friend_code = excluded.friend_code,
        updated_at = now()
  returning * into v_profile;
  return jsonb_build_object(
    'id', v_profile.id,
    'display_name', v_profile.display_name,
    'friend_code', v_profile.friend_code
  );
end;
$$;

create or replace function public.api_create_session(p_name text, p_mode text default 'manual')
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
  v_sess public.sessions%rowtype;
  v_attempt integer := 0;
begin
  if v_uid is null then
    raise exception 'Not signed in.';
  end if;
  select * into v_prof from public.profiles where id = v_uid;
  if v_prof.id is null then
    raise exception 'Save your display name first.';
  end if;
  v_name := public._norm_text(p_name, 40, 'Session name');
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
      values (v_code, v_name, v_uid, v_mode, 3, 'live')
      returning * into v_sess;
      exit;
    exception when unique_violation then
      if v_attempt >= 8 then
        raise exception 'Could not allocate a session code. Try again.';
      end if;
    end;
  end loop;
  insert into public.session_players (session_id, user_id, display_name, state)
  values (v_sess.id, v_uid, v_prof.display_name, 'pool');
  return to_jsonb(v_sess) || jsonb_build_object('resumed', false);
end;
$$;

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
      if exists (
        select 1 from public.session_players
        where session_id = v_sess.id and lower(display_name) = lower(v_prof.display_name)
          and state not in ('removed', 'left') and id <> v_existing.id
      ) then
        raise exception 'Your display name is already in use in this session. Change it or use an invite.';
      end if;
      update public.session_players
         set state = 'pool', ready_at = null, display_name = v_prof.display_name, updated_at = now()
       where id = v_existing.id;
    end if;
    return to_jsonb(v_sess) || jsonb_build_object('resumed', true);
  end if;
  if exists (
    select 1 from public.session_players sp
    join public.sessions s on s.id = sp.session_id
    where sp.user_id = v_uid and sp.state in ('pool', 'ready', 'break', 'matched')
      and s.status = 'live' and sp.session_id <> v_sess.id
  ) then
    raise exception 'You are already in another live session. Leave it first.';
  end if;
  if exists (
    select 1 from public.session_players
    where session_id = v_sess.id and lower(display_name) = lower(v_prof.display_name)
      and state not in ('removed', 'left')
  ) then
    raise exception 'That display name is already in use here. Change your display name or ask the host for an invite.';
  end if;
  begin
    insert into public.session_players (session_id, user_id, display_name, state)
    values (v_sess.id, v_uid, v_prof.display_name, 'pool');
  exception when unique_violation then
    raise exception 'Could not join: that seat or display name is already in use.';
  end;
  return to_jsonb(v_sess) || jsonb_build_object('resumed', false);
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
  v_code text;
  v_inv public.session_players%rowtype;
  v_sess public.sessions%rowtype;
  v_existing public.session_players%rowtype;
  v_removed public.session_players%rowtype;
  v_name text;
begin
  if v_uid is null then
    raise exception 'Not signed in.';
  end if;
  v_code := upper(btrim(coalesce(p_invite_code, '')));
  if v_code !~ '^[A-Z0-9]{6}$' then
    raise exception 'Enter a valid 6-character invite code.';
  end if;
  select * into v_inv from public.session_players
   where invite_code = v_code and state = 'invited' and user_id is null limit 1;
  if v_inv.id is null then
    raise exception 'Invite not found or already claimed.';
  end if;
  select * into v_sess from public.sessions where id = v_inv.session_id for update;
  if v_sess.id is null then
    raise exception 'Session not found.';
  end if;
  if v_sess.status <> 'live' then
    raise exception 'That session has ended.';
  end if;
  select * into v_inv from public.session_players where id = v_inv.id for update;
  if v_inv.state <> 'invited' or v_inv.user_id is not null then
    raise exception 'Invite not found or already claimed.';
  end if;
  v_name := v_inv.display_name;

  select * into v_existing from public.session_players
   where session_id = v_sess.id and user_id = v_uid and state <> 'removed' limit 1;
  if v_existing.id is not null then
    if v_existing.state = 'left' then
      delete from public.session_players where id = v_inv.id;
      begin
        update public.session_players
           set state = 'pool', display_name = v_name, ready_at = null, updated_at = now()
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
         set state = 'pool', display_name = v_name, ready_at = null, updated_at = now()
       where id = v_removed.id;
    else
      update public.session_players
         set user_id = v_uid, state = 'pool', invite_code = null, ready_at = null, updated_at = now()
       where id = v_inv.id;
    end if;
  exception when unique_violation then
    raise exception 'That name is already in use in this session.';
  end;

  return to_jsonb(v_sess) || jsonb_build_object('resumed', false);
end;
$$;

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
  if v_uid is null then
    raise exception 'Not signed in.';
  end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then
    raise exception 'Session not found.';
  end if;
  if v_sess.status <> 'live' then
    raise exception 'Session has ended.';
  end if;
  select * into v_seat from public.session_players
   where session_id = p_session_id and user_id = v_uid and state <> 'removed' limit 1;
  if v_seat.id is null or v_seat.state = 'left' then
    raise exception 'You are not seated in this session.';
  end if;
  if v_seat.state = 'matched' then
    raise exception 'You are already in a match.';
  end if;
  if v_seat.state = 'invited' then
    raise exception 'Claim your invite first.';
  end if;
  if v_seat.state = 'break' then
    raise exception 'You are in the breakroom. Return to the pool first.';
  end if;
  if p_ready then
    if v_seat.state <> 'ready' then
      update public.session_players
         set state = 'ready', ready_at = now(), updated_at = now()
       where id = v_seat.id;
    end if;
    if v_sess.matchmaking_mode = 'auto' then
      perform public._pair_ready(p_session_id);
    end if;
  else
    if v_seat.state = 'ready' then
      update public.session_players
         set state = 'pool', ready_at = null, updated_at = now()
       where id = v_seat.id;
    end if;
  end if;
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
  if v_uid is null then
    raise exception 'Not signed in.';
  end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then
    raise exception 'Session not found.';
  end if;
  if v_sess.status <> 'live' then
    raise exception 'Session has ended.';
  end if;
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
  if v_uid is null then
    raise exception 'Not signed in.';
  end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then
    raise exception 'Session not found.';
  end if;
  if v_sess.host_id = v_uid then
    raise exception 'Hosts must end the session or transfer host before leaving.';
  end if;
  select * into v_seat from public.session_players
   where session_id = p_session_id and user_id = v_uid and state not in ('left', 'removed') limit 1;
  if v_seat.id is null then
    raise exception 'You are not in this session.';
  end if;
  if v_seat.state = 'matched' then
    raise exception 'Finish your active match or ask the host to void it before leaving.';
  end if;
  update public.session_players
     set state = 'left', ready_at = null, updated_at = now()
   where id = v_seat.id;
  return jsonb_build_object('ok', true);
end;
$$;

-- ============================================================ host API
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
  update public.sessions set matchmaking_mode = p_mode where id = p_session_id;
  v_sess.matchmaking_mode := p_mode;
  if p_mode = 'auto' then
    perform public._pair_ready(p_session_id);
  end if;
  return to_jsonb(v_sess);
end;
$$;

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
  v_a uuid := p_player_a;
  v_b uuid := p_player_b;
  v_match uuid;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then raise exception 'Session not found.'; end if;
  if v_sess.host_id <> v_uid then raise exception 'Only the host can draw a match.'; end if;
  if v_sess.status <> 'live' then raise exception 'Session has ended.'; end if;
  if v_sess.matchmaking_mode <> 'manual' then
    raise exception 'Switch to manual matchmaking to draw manually.';
  end if;
  if (p_player_a is null) <> (p_player_b is null) then
    raise exception 'Choose both players or leave both blank for a random draw.';
  end if;
  if v_a is null then
    select id into v_a from public.session_players
     where session_id = p_session_id and state = 'ready' and user_id is not null
     order by random() limit 1;
    if v_a is null then raise exception 'Need at least two ready players.'; end if;
    select id into v_b from public.session_players
     where session_id = p_session_id and state = 'ready' and user_id is not null and id <> v_a
     order by random() limit 1;
    if v_b is null then raise exception 'Need at least two ready players.'; end if;
  end if;
  v_match := public._make_match(p_session_id, v_a, v_b);
  return v_match;
end;
$$;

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
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.api_return_to_pool(p_session_id uuid, p_player_id uuid)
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
  if v_sess.host_id <> v_uid then raise exception 'Only the host can return players to the pool.'; end if;
  if v_sess.status <> 'live' then raise exception 'Session has ended.'; end if;
  select * into v_seat from public.session_players
   where id = p_player_id and session_id = p_session_id for update;
  if v_seat.id is null then raise exception 'Player not found in this session.'; end if;
  if v_seat.state = 'break' then
    update public.session_players
       set state = 'pool', ready_at = null, updated_at = now()
     where id = v_seat.id;
  elsif v_seat.state in ('matched', 'invited', 'removed', 'left') then
    raise exception 'That player cannot be returned to the pool right now.';
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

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
  if exists (
    select 1 from public.session_players
    where session_id = p_session_id and lower(display_name) = lower(v_name)
      and state not in ('removed', 'left')
  ) then
    raise exception 'That name is already in this session.';
  end if;
  loop
    v_attempt := v_attempt + 1;
    v_code := public._new_code(6);
    begin
      insert into public.session_players (session_id, display_name, state, invite_code)
      values (p_session_id, v_name, 'invited', v_code)
      returning id into v_pid;
      exit;
    exception when unique_violation then
      if v_attempt >= 8 then raise exception 'Could not allocate an invite code. Try again.'; end if;
    end;
  end loop;
  return jsonb_build_object('player_id', v_pid, 'invite_code', v_code, 'display_name', v_name);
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
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.api_void_match(p_match_id uuid, p_reason text default null)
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
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select session_id into v_sid from public.matches where id = p_match_id;
  if v_sid is null then raise exception 'Match not found.'; end if;
  select * into v_sess from public.sessions where id = v_sid for update;
  if v_sess.host_id <> v_uid then raise exception 'Only the host can void a match.'; end if;
  if v_sess.status <> 'live' then raise exception 'Session has ended.'; end if;
  perform public._void_match_internal(p_match_id, v_uid, p_reason);
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.api_transfer_host(p_session_id uuid, p_new_host_id uuid)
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
  if v_sess.host_id <> v_uid then raise exception 'Only the host can transfer host.'; end if;
  if v_sess.status <> 'live' then raise exception 'Session has ended.'; end if;
  if p_new_host_id = v_uid then raise exception 'You are already the host.'; end if;
  select * into v_seat from public.session_players
   where session_id = p_session_id and user_id = p_new_host_id
     and state in ('pool', 'ready', 'break', 'matched') limit 1;
  if v_seat.id is null then
    raise exception 'Choose an active player in this lobby.';
  end if;
  update public.sessions set host_id = p_new_host_id where id = p_session_id;
  return jsonb_build_object('ok', true, 'host_id', p_new_host_id);
end;
$$;

create or replace function public.api_end_session(p_session_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_sess public.sessions%rowtype;
  v_match public.matches%rowtype;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then raise exception 'Session not found.'; end if;
  if v_sess.host_id <> v_uid then raise exception 'Only the host can end the session.'; end if;
  if v_sess.status = 'ended' then
    return jsonb_build_object('ok', true, 'status', 'ended');
  end if;
  for v_match in
    select * from public.matches
     where session_id = p_session_id and status in ('active', 'disputed')
     order by created_at
  loop
    perform public._void_match_internal(v_match.id, v_uid, 'Session ended');
  end loop;
  update public.sessions
     set status = 'ended', ended_at = now()
   where id = p_session_id;
  return jsonb_build_object('ok', true, 'status', 'ended');
end;
$$;

-- ============================================================ score API
create or replace function public.api_submit_score(p_match_id uuid, p_my_score integer, p_opp_score integer)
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
  v_a integer;
  v_b integer;
  v_sub_a public.match_submissions%rowtype;
  v_sub_b public.match_submissions%rowtype;
  v_has_a boolean;
  v_has_b boolean;
  v_ca_a integer;
  v_ca_b integer;
  v_cb_a integer;
  v_cb_b integer;
  v_status text;
  v_winner uuid;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  if p_my_score is null or p_opp_score is null then
    raise exception 'Enter both scores.';
  end if;
  if p_my_score < 0 or p_my_score > 99 or p_opp_score < 0 or p_opp_score > 99 then
    raise exception 'Scores must be whole numbers between 0 and 99.';
  end if;
  select session_id into v_sid from public.matches where id = p_match_id;
  if v_sid is null then raise exception 'Match not found.'; end if;
  select * into v_sess from public.sessions where id = v_sid for update;
  if v_sess.status <> 'live' then raise exception 'Session has ended.'; end if;
  select * into v_match from public.matches where id = p_match_id for update;
  if v_match.id is null then raise exception 'Match not found.'; end if;
  if v_match.status not in ('active', 'disputed') then
    raise exception 'This match is already closed.';
  end if;
  if v_uid = v_match.a_user_id then
    v_a := p_my_score;
    v_b := p_opp_score;
  elsif v_uid = v_match.b_user_id then
    v_a := p_opp_score;
    v_b := p_my_score;
  else
    raise exception 'Only the two matched players can submit this score.';
  end if;
  if not (
    (v_a = v_sess.race_to and v_b >= 0 and v_b < v_sess.race_to)
    or (v_b = v_sess.race_to and v_a >= 0 and v_a < v_sess.race_to)
  ) then
    raise exception 'First to %: the winner needs exactly % and the opponent fewer than %.', v_sess.race_to, v_sess.race_to, v_sess.race_to;
  end if;
  insert into public.match_submissions (match_id, user_id, score_for, score_against, submitted_at)
  values (p_match_id, v_uid, p_my_score, p_opp_score, now())
  on conflict (match_id, user_id) do update
    set score_for = excluded.score_for,
        score_against = excluded.score_against,
        submitted_at = excluded.submitted_at;

  select * into v_sub_a from public.match_submissions
   where match_id = p_match_id and user_id = v_match.a_user_id;
  select * into v_sub_b from public.match_submissions
   where match_id = p_match_id and user_id = v_match.b_user_id;
  v_has_a := v_sub_a.user_id is not null;
  v_has_b := v_sub_b.user_id is not null;

  if v_has_a and v_has_b then
    v_ca_a := v_sub_a.score_for;
    v_ca_b := v_sub_a.score_against;
    v_cb_a := v_sub_b.score_against;
    v_cb_b := v_sub_b.score_for;
    if v_ca_a = v_cb_a and v_ca_b = v_cb_b then
      v_winner := case when v_ca_a > v_ca_b then v_match.a_user_id else v_match.b_user_id end;
      update public.matches
         set status = 'completed', score_a = v_ca_a, score_b = v_ca_b,
             winner_user_id = v_winner, completed_at = now()
       where id = p_match_id;
      update public.session_players
         set state = 'pool', ready_at = null, updated_at = now()
       where session_id = v_match.session_id
         and state = 'matched'
         and user_id in (v_match.a_user_id, v_match.b_user_id);
      v_status := 'completed';
    else
      update public.matches
         set status = 'disputed', score_a = null, score_b = null,
             winner_user_id = null, completed_at = null
       where id = p_match_id;
      v_status := 'disputed';
    end if;
  else
    v_status := 'active';
  end if;
  return jsonb_build_object('ok', true, 'status', v_status, 'match_id', p_match_id);
end;
$$;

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
  if m.status not in ('active', 'disputed') then
    raise exception 'Contact details are only available while the match is active.';
  end if;
  if v_uid = m.a_user_id then
    v_opp := m.b_user_id;
    v_name := m.b_name;
  elsif v_uid = m.b_user_id then
    v_opp := m.a_user_id;
    v_name := m.a_name;
  else
    raise exception 'Only the matched players can see contact details.';
  end if;
  if not exists (select 1 from public.sessions s where s.id = m.session_id and s.status = 'live') then
    raise exception 'Session has ended.';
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

-- ============================================================ RLS
alter table public.profiles enable row level security;
alter table public.sessions enable row level security;
alter table public.session_players enable row level security;
alter table public.matches enable row level security;
alter table public.match_submissions enable row level security;

drop policy if exists profiles_select_own on public.profiles;
create policy profiles_select_own on public.profiles
  for select to authenticated
  using (id = auth.uid());

drop policy if exists sessions_select_member on public.sessions;
create policy sessions_select_member on public.sessions
  for select to authenticated
  using (public._is_session_member(id));

drop policy if exists session_players_select_member on public.session_players;
create policy session_players_select_member on public.session_players
  for select to authenticated
  using (public._is_session_member(session_id));

drop policy if exists matches_select_member on public.matches;
create policy matches_select_member on public.matches
  for select to authenticated
  using (public._is_session_member(session_id));

drop policy if exists match_submissions_select on public.match_submissions;
create policy match_submissions_select on public.match_submissions
  for select to authenticated
  using (user_id = auth.uid() or public._match_submissions_visible(match_id));

-- ============================================================ grants
grant usage on schema public to authenticated;

revoke all on table public.profiles, public.sessions, public.session_players, public.matches, public.match_submissions
  from public, anon, authenticated;
grant select on table public.profiles, public.sessions, public.session_players, public.matches, public.match_submissions
  to authenticated;

-- helpers: not callable by API clients except the two used inside RLS policies
revoke all on function public._norm_text(text, integer, text) from public, anon, authenticated;
revoke all on function public._new_code(integer) from public, anon, authenticated;
revoke all on function public._make_match(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public._pair_ready(uuid) from public, anon, authenticated;
revoke all on function public._void_match_internal(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public._is_session_member(uuid) from public, anon, authenticated;
grant execute on function public._is_session_member(uuid) to authenticated;
revoke all on function public._match_submissions_visible(uuid) from public, anon, authenticated;
grant execute on function public._match_submissions_visible(uuid) to authenticated;

-- public API functions: authenticated users only
revoke all on function public.api_save_profile(text, text) from public, anon, authenticated;
grant execute on function public.api_save_profile(text, text) to authenticated;
revoke all on function public.api_create_session(text, text) from public, anon, authenticated;
grant execute on function public.api_create_session(text, text) to authenticated;
revoke all on function public.api_join_session(text) from public, anon, authenticated;
grant execute on function public.api_join_session(text) to authenticated;
revoke all on function public.api_claim_invite(text) from public, anon, authenticated;
grant execute on function public.api_claim_invite(text) to authenticated;
revoke all on function public.api_set_ready(uuid, boolean) from public, anon, authenticated;
grant execute on function public.api_set_ready(uuid, boolean) to authenticated;
revoke all on function public.api_set_break(uuid, boolean) from public, anon, authenticated;
grant execute on function public.api_set_break(uuid, boolean) to authenticated;
revoke all on function public.api_leave_session(uuid) from public, anon, authenticated;
grant execute on function public.api_leave_session(uuid) to authenticated;
revoke all on function public.api_set_mode(uuid, text) from public, anon, authenticated;
grant execute on function public.api_set_mode(uuid, text) to authenticated;
revoke all on function public.api_draw_match(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.api_draw_match(uuid, uuid, uuid) to authenticated;
revoke all on function public.api_move_to_break(uuid, uuid) from public, anon, authenticated;
grant execute on function public.api_move_to_break(uuid, uuid) to authenticated;
revoke all on function public.api_return_to_pool(uuid, uuid) from public, anon, authenticated;
grant execute on function public.api_return_to_pool(uuid, uuid) to authenticated;
revoke all on function public.api_invite_player(uuid, text) from public, anon, authenticated;
grant execute on function public.api_invite_player(uuid, text) to authenticated;
revoke all on function public.api_remove_player(uuid, uuid) from public, anon, authenticated;
grant execute on function public.api_remove_player(uuid, uuid) to authenticated;
revoke all on function public.api_void_match(uuid, text) from public, anon, authenticated;
grant execute on function public.api_void_match(uuid, text) to authenticated;
revoke all on function public.api_transfer_host(uuid, uuid) from public, anon, authenticated;
grant execute on function public.api_transfer_host(uuid, uuid) to authenticated;
revoke all on function public.api_end_session(uuid) from public, anon, authenticated;
grant execute on function public.api_end_session(uuid) to authenticated;
revoke all on function public.api_submit_score(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.api_submit_score(uuid, integer, integer) to authenticated;
revoke all on function public.api_get_match_contact(uuid) from public, anon, authenticated;
grant execute on function public.api_get_match_contact(uuid) to authenticated;

-- ============================================================ realtime publication
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'sessions') then
      alter publication supabase_realtime add table public.sessions;
    end if;
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'session_players') then
      alter publication supabase_realtime add table public.session_players;
    end if;
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'matches') then
      alter publication supabase_realtime add table public.matches;
    end if;
  end if;
end;
$$;

alter table public.session_players replica identity full;
alter table public.matches replica identity full;
alter table public.sessions replica identity full;
