-- ============================================================
-- 0014: Achievement titles, title collection and display selection
-- ============================================================
-- Adds:
--   * Six earnable achievement titles (The Lion, The Emperor,
--     Ugly Sweater Gang, OVERLORD, Legend of the Fold, 67).
--   * A title collection per player (custom admin title + claimed titles).
--   * A selection of up to 2 titles shown at once.
--   * Server-side tracking of room stay time for The Lion.
--
-- Title style keys: founder, gold, ember, frost, neon,
--                   lion, emperor, sweater, overlord, fold, sixtyseven

-- 1. Allow the new title styles in profile_cosmetics -------------------------
alter table public.profile_cosmetics
  drop constraint if exists profile_cosmetics_title_style_check;
alter table public.profile_cosmetics
  add constraint profile_cosmetics_title_style_check
  check (title_style in (
    'founder', 'gold', 'ember', 'frost', 'neon',
    'lion', 'emperor', 'sweater', 'overlord', 'fold', 'sixtyseven'
  ));

-- 2. Tables ------------------------------------------------------------------
create table if not exists public.player_achievements (
  user_id uuid not null references auth.users(id) on delete cascade,
  achievement_key text not null
    check (achievement_key in ('lion', 'emperor', 'sweater', 'overlord', 'fold', 'sixtyseven')),
  claimed_at timestamptz not null default now(),
  primary key (user_id, achievement_key)
);
create index if not exists player_achievements_key_idx
  on public.player_achievements (achievement_key, user_id);

create table if not exists public.player_title_selection (
  user_id uuid primary key references auth.users(id) on delete cascade,
  titles text[] not null default '{}'::text[]
    check (cardinality(titles) <= 2),
  updated_at timestamptz not null default now()
);

create table if not exists public.player_room_stays (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  session_id uuid not null references public.sessions(id) on delete cascade,
  started_at timestamptz not null default now(),
  ended_at timestamptz
);
create unique index if not exists player_room_stays_one_open_idx
  on public.player_room_stays (user_id) where ended_at is null;
create index if not exists player_room_stays_user_idx
  on public.player_room_stays (user_id, ended_at);

alter table public.player_achievements enable row level security;
revoke all on public.player_achievements from public, anon, authenticated;
grant all on public.player_achievements to service_role;

alter table public.player_title_selection enable row level security;
revoke all on public.player_title_selection from public, anon, authenticated;
grant all on public.player_title_selection to service_role;

alter table public.player_room_stays enable row level security;
revoke all on public.player_room_stays from public, anon, authenticated;
grant all on public.player_room_stays to service_role;

-- 3. Internal helpers --------------------------------------------------------
create or replace function public._is_admin_user(p_uid uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select p_uid is not null and (
    exists (select 1 from public.admin_users a where a.user_id = p_uid)
    or exists (
      select 1
        from public.admin_handles h
       where exists (
               select 1 from public.discord_activity_links l
                where l.user_id = p_uid
                  and lower(coalesce(l.discord_username, '')) = h.handle
             )
          or exists (
               select 1 from auth.users u
                where u.id = p_uid
                  and lower(coalesce(u.raw_user_meta_data->>'discord_username', '')) = h.handle
             )
    )
  );
$$;

create or replace function public._achievement_title(p_key text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case p_key
    when 'lion' then 'The Lion'
    when 'emperor' then 'The Emperor'
    when 'sweater' then 'Ugly Sweater Gang'
    when 'overlord' then 'OVERLORD'
    when 'fold' then 'Legend of the Fold'
    when 'sixtyseven' then '67'
    else null
  end;
$$;

create or replace function public._achievement_eligible(p_uid uuid, p_key text)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_count integer;
begin
  if p_uid is null or p_key is null then
    return false;
  end if;

  if p_key = 'lion' then
    -- 420 hours in one room (per-room stay total; a new room starts from zero).
    return exists (
      select 1
        from public.player_room_stays
       where user_id = p_uid
       group by session_id
      having sum(extract(epoch from (coalesce(ended_at, now()) - started_at))) >= 420 * 3600
    );

  elsif p_key = 'sweater' then
    -- Hosted 67 rooms.
    select count(*) into v_count from public.sessions where host_id = p_uid;
    return v_count >= 67;

  elsif p_key = 'fold' then
    -- Hosted 99 rooms with the VANILLA tag.
    select count(*) into v_count
      from public.sessions
     where host_id = p_uid
       and upper(coalesce(game_mod, '')) = 'VANILLA';
    return v_count >= 99;

  elsif p_key = 'overlord' then
    -- 99 wins in REDUX rooms, where the defeated opponent:
    --   * has a linked Discord account,
    --   * has a different friend code than the winner,
    --   * played a match lasting longer than 3 minutes.
    -- Only completed results count; forfeits and voided matches never count.
    select count(*) into v_count
      from public.matches m
      join public.sessions s on s.id = m.session_id
      join public.profiles wp on wp.id = m.winner_user_id
      join public.profiles lp
        on lp.id = (case when m.winner_user_id = m.a_user_id then m.b_user_id else m.a_user_id end)
      join public.discord_activity_links dl
        on dl.user_id = lp.id and dl.discord_user_id is not null
     where m.status = 'completed'
       and m.forfeit_by is null
       and m.winner_user_id = p_uid
       and upper(coalesce(s.game_mod, '')) = 'REDUX'
       and m.created_at is not null
       and m.completed_at is not null
       and m.completed_at - m.created_at > interval '3 minutes'
       and nullif(btrim(coalesce(wp.friend_code, '')), '') is not null
       and nullif(btrim(coalesce(lp.friend_code, '')), '') is not null
       and lower(btrim(wp.friend_code)) <> lower(btrim(lp.friend_code))
       and (case when m.winner_user_id = m.a_user_id then m.b_user_id else m.a_user_id end) is not null
       and (case when m.winner_user_id = m.a_user_id then m.b_user_id else m.a_user_id end) <> p_uid;
    return v_count >= 99;

  elsif p_key = 'emperor' then
    -- Defeated someone holding The Emperor title (claimed achievement, or an
    -- admin-assigned custom title "The Emperor" in the Emperor style).
    -- Only completed results count; forfeits and voided matches never count.
    return exists (
      select 1
        from public.matches m
       where m.status = 'completed'
         and m.forfeit_by is null
         and m.winner_user_id = p_uid
         and (case when m.winner_user_id = m.a_user_id then m.b_user_id else m.a_user_id end) is not null
         and (case when m.winner_user_id = m.a_user_id then m.b_user_id else m.a_user_id end) <> p_uid
         and (
           exists (
             select 1 from public.player_achievements pa
              where pa.user_id = (case when m.winner_user_id = m.a_user_id then m.b_user_id else m.a_user_id end)
                and pa.achievement_key = 'emperor'
           )
           or exists (
             select 1 from public.profile_cosmetics pc
              where pc.user_id = (case when m.winner_user_id = m.a_user_id then m.b_user_id else m.a_user_id end)
                and pc.title_style = 'emperor'
                and lower(btrim(coalesce(pc.title, ''))) = 'the emperor'
           )
         )
    );

  elsif p_key = 'sixtyseven' then
    -- Typed "67" 67 times in one room's chat.
    return exists (
      select 1
        from public.session_messages sm
       where sm.user_id = p_uid
         and sm.body = '67'
       group by sm.session_id
      having count(*) >= 67
    );

  end if;

  return false;
end;
$$;

create or replace function public._user_owned_titles(p_uid uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_out jsonb := '[]'::jsonb;
  v_cos public.profile_cosmetics%rowtype;
begin
  if p_uid is null then
    return v_out;
  end if;

  select * into v_cos from public.profile_cosmetics where user_id = p_uid;
  if v_cos.title is not null then
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'key', 'custom',
      'text', v_cos.title,
      'style', v_cos.title_style,
      'source', 'custom'
    ));
  end if;

  select v_out || coalesce(jsonb_agg(
           jsonb_build_object(
             'key', pa.achievement_key,
             'text', public._achievement_title(pa.achievement_key),
             'style', pa.achievement_key,
             'source', 'achievement'
           ) order by pa.claimed_at asc, pa.achievement_key asc
         ), '[]'::jsonb)
    into v_out
    from public.player_achievements pa
   where pa.user_id = p_uid;

  return coalesce(v_out, '[]'::jsonb);
end;
$$;

create or replace function public._user_display_titles(p_uid uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_owned jsonb;
  v_sel text[];
  v_found boolean := false;
  v_out jsonb := '[]'::jsonb;
  v_obj jsonb;
  v_tok text;
  v_n integer;
begin
  if p_uid is null then
    return v_out;
  end if;

  v_owned := public._user_owned_titles(p_uid);
  select t.titles into v_sel
    from public.player_title_selection t
   where t.user_id = p_uid;
  v_found := found;

  if not v_found then
    -- Default before a player has chosen: show their custom title, if any.
    select elem into v_obj
      from jsonb_array_elements(v_owned) elem
     where elem->>'key' = 'custom'
     limit 1;
    if v_obj is not null then
      v_out := jsonb_build_array(v_obj);
    end if;
    return v_out;
  end if;

  v_n := 0;
  foreach v_tok in array coalesce(v_sel, '{}'::text[]) loop
    exit when v_n >= 2;
    v_obj := null;
    select elem into v_obj
      from jsonb_array_elements(v_owned) elem
     where elem->>'key' = v_tok
     limit 1;
    if v_obj is not null then
      v_out := v_out || jsonb_build_array(v_obj);
      v_n := v_n + 1;
    end if;
  end loop;

  return v_out;
end;
$$;

create or replace function public._user_cosmetics_json(p_uid uuid, p_include_owned boolean default false)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_cos public.profile_cosmetics%rowtype;
  v_out jsonb;
begin
  select * into v_cos from public.profile_cosmetics where user_id = p_uid;
  v_out := jsonb_build_object(
    'title', v_cos.title,
    'title_style', coalesce(v_cos.title_style, 'founder'),
    'avatar_skin_url', v_cos.avatar_skin_url,
    'avatar_frame_url', v_cos.avatar_frame_url,
    'titles', public._user_display_titles(p_uid)
  );
  if p_include_owned then
    v_out := v_out || jsonb_build_object(
      'owned_titles', public._user_owned_titles(p_uid),
      'display_titles', (
        select to_jsonb(t.titles) from public.player_title_selection t where t.user_id = p_uid
      )
    );
  end if;
  return v_out;
end;
$$;

-- 4. Room stay tracking ------------------------------------------------------
create or replace function public._track_room_stay_on_seat()
returns trigger
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_old_active boolean := false;
  v_new_active boolean := false;
begin
  if tg_op in ('UPDATE', 'DELETE') then
    v_old_active := old.user_id is not null
      and old.state in ('pool', 'ready', 'break', 'matched')
      and exists (select 1 from public.sessions s where s.id = old.session_id and s.status = 'live');
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    v_new_active := new.user_id is not null
      and new.state in ('pool', 'ready', 'break', 'matched')
      and exists (select 1 from public.sessions s where s.id = new.session_id and s.status = 'live');
  end if;

  if tg_op = 'DELETE' then
    if v_old_active then
      update public.player_room_stays
         set ended_at = now()
       where user_id = old.user_id and session_id = old.session_id and ended_at is null;
    end if;
    return old;
  end if;

  if tg_op = 'INSERT' then
    if v_new_active then
      insert into public.player_room_stays (user_id, session_id, started_at)
      values (new.user_id, new.session_id, now())
      on conflict (user_id) where ended_at is null do nothing;
    end if;
    return new;
  end if;

  -- UPDATE
  if old.user_id is distinct from new.user_id then
    if v_old_active then
      update public.player_room_stays
         set ended_at = now()
       where user_id = old.user_id and session_id = old.session_id and ended_at is null;
    end if;
    if v_new_active then
      insert into public.player_room_stays (user_id, session_id, started_at)
      values (new.user_id, new.session_id, now())
      on conflict (user_id) where ended_at is null do nothing;
    end if;
  elsif v_old_active and not v_new_active then
    update public.player_room_stays
       set ended_at = now()
     where user_id = new.user_id and session_id = new.session_id and ended_at is null;
  elsif not v_old_active and v_new_active then
    insert into public.player_room_stays (user_id, session_id, started_at)
    values (new.user_id, new.session_id, now())
    on conflict (user_id) where ended_at is null do nothing;
  end if;

  return new;
end;
$$;

create or replace function public._track_room_stay_on_session()
returns trigger
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
begin
  if old.status = 'live' and new.status <> 'live' then
    update public.player_room_stays
       set ended_at = now()
     where session_id = new.id and ended_at is null;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_track_room_stay_seat on public.session_players;
create trigger trg_track_room_stay_seat
  after insert or update or delete on public.session_players
  for each row execute function public._track_room_stay_on_seat();

drop trigger if exists trg_track_room_stay_session on public.sessions;
create trigger trg_track_room_stay_session
  after update of status on public.sessions
  for each row execute function public._track_room_stay_on_session();

-- Begin tracking players who are already seated in a live room.
insert into public.player_room_stays (user_id, session_id, started_at)
select distinct sp.user_id, sp.session_id, now()
  from public.session_players sp
  join public.sessions s on s.id = sp.session_id
 where s.status = 'live'
   and sp.user_id is not null
   and sp.state in ('pool', 'ready', 'break', 'matched')
on conflict (user_id) where ended_at is null do nothing;

-- 5. Public player RPCs ------------------------------------------------------
create or replace function public.api_get_my_cosmetics()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    return 'null'::jsonb;
  end if;
  return public._user_cosmetics_json(v_uid, true);
end;
$$;

create or replace function public.api_set_display_titles(p_titles text[] default '{}')
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_in text[] := coalesce(p_titles, '{}'::text[]);
  v_out text[] := '{}'::text[];
  v_tok text;
  i integer;
begin
  if v_uid is null then
    raise exception 'Sign in required.';
  end if;
  if cardinality(v_in) > 2 then
    raise exception 'You can display at most 2 titles.';
  end if;

  for i in 1..coalesce(cardinality(v_in), 0) loop
    v_tok := lower(btrim(coalesce(v_in[i], '')));
    if v_tok = '' then
      raise exception 'Unknown title.';
    end if;
    if v_tok = any(v_out) then
      raise exception 'Choose two different titles.';
    end if;
    if v_tok = 'custom' then
      if not exists (
        select 1 from public.profile_cosmetics c
         where c.user_id = v_uid and c.title is not null
      ) then
        raise exception 'You do not own that title.';
      end if;
    else
      if public._achievement_title(v_tok) is null or not exists (
        select 1 from public.player_achievements pa
         where pa.user_id = v_uid and pa.achievement_key = v_tok
      ) then
        raise exception 'You do not own that title.';
      end if;
    end if;
    v_out := array_append(v_out, v_tok);
  end loop;

  insert into public.player_title_selection (user_id, titles, updated_at)
  values (v_uid, v_out, now())
  on conflict (user_id) do update
    set titles = excluded.titles, updated_at = now();

  return jsonb_build_object(
    'ok', true,
    'display_titles', to_jsonb(v_out),
    'titles', public._user_display_titles(v_uid),
    'owned_titles', public._user_owned_titles(v_uid)
  );
end;
$$;

create or replace function public.api_get_achievements()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_keys text[] := array['lion', 'emperor', 'sweater', 'overlord', 'fold', 'sixtyseven'];
  v_out jsonb := '[]'::jsonb;
  v_key text;
  v_claimed_at timestamptz;
  v_claimed boolean;
  v_eligible boolean;
  v_holders integer;
begin
  if v_uid is null then
    raise exception 'Sign in required.';
  end if;

  foreach v_key in array v_keys loop
    select pa.claimed_at into v_claimed_at
      from public.player_achievements pa
     where pa.user_id = v_uid and pa.achievement_key = v_key;
    v_claimed := v_claimed_at is not null;
    if v_claimed then
      v_eligible := true;
    else
      v_eligible := public._achievement_eligible(v_uid, v_key);
    end if;
    select count(*) into v_holders
      from public.player_achievements pa
     where pa.achievement_key = v_key
       and not public._is_admin_user(pa.user_id);
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'key', v_key,
      'name', public._achievement_title(v_key),
      'style', v_key,
      'claimed', v_claimed,
      'claimed_at', v_claimed_at,
      'eligible', v_eligible,
      'holder_count', coalesce(v_holders, 0)
    ));
  end loop;

  return v_out;
end;
$$;

create or replace function public.api_claim_achievement(p_key text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_key text := lower(btrim(coalesce(p_key, '')));
  v_claimed_at timestamptz;
  v_already boolean := false;
  v_sel text[];
  v_has_sel boolean := false;
begin
  if v_uid is null then
    raise exception 'Sign in required.';
  end if;
  if public._achievement_title(v_key) is null then
    raise exception 'Unknown achievement.';
  end if;

  select pa.claimed_at into v_claimed_at
    from public.player_achievements pa
   where pa.user_id = v_uid and pa.achievement_key = v_key;

  if v_claimed_at is not null then
    v_already := true;
  else
    if not public._achievement_eligible(v_uid, v_key) then
      raise exception 'Achievement not yet earned.';
    end if;
    insert into public.player_achievements (user_id, achievement_key, claimed_at)
    values (v_uid, v_key, now())
    on conflict (user_id, achievement_key) do nothing;
    select pa.claimed_at into v_claimed_at
      from public.player_achievements pa
     where pa.user_id = v_uid and pa.achievement_key = v_key;
  end if;

  -- Auto-equip the newly claimed title when there is room for it.
  if not v_already then
    select t.titles into v_sel
      from public.player_title_selection t
     where t.user_id = v_uid;
    v_has_sel := found;
    if not v_has_sel then
      v_sel := '{}'::text[];
      if exists (select 1 from public.profile_cosmetics c where c.user_id = v_uid and c.title is not null) then
        v_sel := array_append(v_sel, 'custom');
      end if;
      if cardinality(v_sel) < 2 then
        v_sel := array_append(v_sel, v_key);
      end if;
      insert into public.player_title_selection (user_id, titles, updated_at)
      values (v_uid, v_sel, now())
      on conflict (user_id) do update set titles = excluded.titles, updated_at = now();
    elsif cardinality(v_sel) < 2 and not (v_key = any(v_sel)) then
      v_sel := array_append(v_sel, v_key);
      update public.player_title_selection
         set titles = v_sel, updated_at = now()
       where user_id = v_uid;
    end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'key', v_key,
    'already_claimed', v_already,
    'claimed_at', v_claimed_at,
    'titles', public._user_display_titles(v_uid),
    'display_titles', (
      select to_jsonb(t.titles) from public.player_title_selection t where t.user_id = v_uid
    ),
    'owned_titles', public._user_owned_titles(v_uid)
  );
end;
$$;

create or replace function public.api_get_room_cosmetics(p_session_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_out jsonb;
begin
  if auth.uid() is null or not public._is_session_member(p_session_id) then
    return '{}'::jsonb;
  end if;
  select coalesce(jsonb_object_agg(x.uid, x.obj), '{}'::jsonb)
    into v_out
    from (
      select distinct sp.user_id::text as uid,
             public._user_cosmetics_json(sp.user_id, false) as obj
        from public.session_players sp
       where sp.session_id = p_session_id
         and sp.user_id is not null
         and sp.state in ('pool', 'ready', 'break', 'matched')
    ) x
   where x.obj->'titles' <> '[]'::jsonb
      or x.obj->>'avatar_skin_url' is not null
      or x.obj->>'avatar_frame_url' is not null;
  return coalesce(v_out, '{}'::jsonb);
end;
$$;

-- 6. Admin RPCs --------------------------------------------------------------
create or replace function public.api_admin_me()
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_prof public.profiles%rowtype;
  v_cos public.profile_cosmetics%rowtype;
begin
  if v_uid is null then
    return jsonb_build_object('is_admin', false);
  end if;
  if not public._is_admin() then
    return jsonb_build_object('is_admin', false);
  end if;
  perform public.end_stale_sessions();
  insert into public.profile_cosmetics (user_id, title, title_style)
  values (v_uid, 'Founder', 'founder')
  on conflict (user_id) do update
    set title = coalesce(public.profile_cosmetics.title, 'Founder'),
        title_style = case when public.profile_cosmetics.title is null then 'founder' else public.profile_cosmetics.title_style end,
        updated_at = case when public.profile_cosmetics.title is null then now() else public.profile_cosmetics.updated_at end;
  select * into v_cos from public.profile_cosmetics where user_id = v_uid;
  select * into v_prof from public.profiles where id = v_uid;
  return jsonb_build_object(
    'is_admin', true,
    'user_id', v_uid,
    'display_name', coalesce(v_prof.display_name, ''),
    'title', v_cos.title,
    'title_style', v_cos.title_style,
    'avatar_skin_url', v_cos.avatar_skin_url,
    'avatar_frame_url', v_cos.avatar_frame_url,
    'titles', public._user_display_titles(v_uid),
    'owned_titles', public._user_owned_titles(v_uid),
    'display_titles', (
      select to_jsonb(t.titles) from public.player_title_selection t where t.user_id = v_uid
    )
  );
end;
$$;

create or replace function public.api_admin_search_users(p_query text default '')
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_q text := '%' || btrim(coalesce(p_query, '')) || '%';
  v_out jsonb;
begin
  if auth.uid() is null or not public._is_admin() then
    raise exception 'Admin access required.';
  end if;
  select coalesce(jsonb_agg(x.row_obj order by x.updated_at desc nulls last, x.display_name asc), '[]'::jsonb)
    into v_out
    from (
      select jsonb_build_object(
          'user_id', p.id,
          'display_name', p.display_name,
          'friend_code', p.friend_code,
          'avatar', p.avatar,
          'region', p.region,
          'platform', p.platform,
          'game_mod', p.game_mod,
          'discord_user_id', l.discord_user_id,
          'discord_username', l.discord_username,
          'discord_global_name', l.discord_global_name,
          'title', c.title,
          'title_style', c.title_style,
          'avatar_skin_url', c.avatar_skin_url,
          'avatar_frame_url', c.avatar_frame_url,
          'titles', public._user_display_titles(p.id),
          'owned_titles', public._user_owned_titles(p.id)
        ) as row_obj,
        p.updated_at,
        p.display_name
      from public.profiles p
      left join public.discord_activity_links l on l.user_id = p.id
      left join public.profile_cosmetics c on c.user_id = p.id
      where btrim(coalesce(p_query, '')) = ''
         or p.display_name ilike v_q
         or p.id::text ilike v_q
         or coalesce(l.discord_username, '') ilike v_q
         or coalesce(l.discord_user_id, '') ilike v_q
         or coalesce(l.discord_global_name, '') ilike v_q
         or coalesce(c.title, '') ilike v_q
         or exists (
           select 1 from public.player_achievements pa
            where pa.user_id = p.id
              and (pa.achievement_key ilike v_q or public._achievement_title(pa.achievement_key) ilike v_q)
         )
      order by p.updated_at desc nulls last, p.display_name asc
      limit 30
    ) x;
  return coalesce(v_out, '[]'::jsonb);
end;
$$;

create or replace function public.api_admin_update_user(
  p_user_id uuid,
  p_display_name text,
  p_friend_code text default null,
  p_avatar text default null,
  p_region text default null,
  p_platform text default null,
  p_game_mod text default null,
  p_title text default null,
  p_title_style text default null,
  p_avatar_skin_url text default null,
  p_avatar_frame_url text default null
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
  v_title text;
  v_title_style text;
  v_skin text;
  v_frame text;
  v_prof public.profiles%rowtype;
  v_cos public.profile_cosmetics%rowtype;
  v_link public.discord_activity_links%rowtype;
  v_seat record;
  v_sess public.sessions%rowtype;
begin
  if v_uid is null or not public._is_admin() then
    raise exception 'Admin access required.';
  end if;
  if p_user_id is null or not exists (select 1 from auth.users where id = p_user_id) then
    raise exception 'Player not found.';
  end if;

  v_name := public._norm_text(p_display_name, 24, 'Display name');

  v_code := nullif(btrim(coalesce(p_friend_code, '')), '');
  if v_code is not null then
    v_code := regexp_replace(v_code, '\s+', '', 'g');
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

  v_title := nullif(btrim(coalesce(p_title, '')), '');
  if v_title is not null and char_length(v_title) > 32 then
    raise exception 'Title must be 32 characters or fewer.';
  end if;
  v_title_style := lower(nullif(btrim(coalesce(p_title_style, '')), ''));
  if v_title_style is null then v_title_style := 'founder'; end if;
  if v_title_style not in (
    'founder', 'gold', 'ember', 'frost', 'neon',
    'lion', 'emperor', 'sweater', 'overlord', 'fold', 'sixtyseven'
  ) then
    raise exception 'Choose a valid title style.';
  end if;

  v_skin := nullif(btrim(coalesce(p_avatar_skin_url, '')), '');
  if v_skin is not null and (char_length(v_skin) > 500 or v_skin !~* '^(https?://|/|assets/)') then
    raise exception 'Skin image must be an http(s) URL or an assets path.';
  end if;
  v_frame := nullif(btrim(coalesce(p_avatar_frame_url, '')), '');
  if v_frame is not null and (char_length(v_frame) > 500 or v_frame !~* '^(https?://|/|assets/)') then
    raise exception 'Avatar frame must be an http(s) URL or an assets path.';
  end if;

  insert into public.profiles (id, display_name, friend_code, avatar, region, platform, game_mod, updated_at)
  values (p_user_id, v_name, v_code, v_avatar, v_region, v_platform, v_game_mod, now())
  on conflict (id) do update
    set display_name = excluded.display_name,
        friend_code = excluded.friend_code,
        avatar = excluded.avatar,
        region = excluded.region,
        platform = excluded.platform,
        game_mod = excluded.game_mod,
        updated_at = now();

  if v_title is not null or v_skin is not null or v_frame is not null then
    insert into public.profile_cosmetics (user_id, title, title_style, avatar_skin_url, avatar_frame_url, updated_at, updated_by)
    values (p_user_id, v_title, v_title_style, v_skin, v_frame, now(), v_uid)
    on conflict (user_id) do update
      set title = excluded.title,
          title_style = excluded.title_style,
          avatar_skin_url = excluded.avatar_skin_url,
          avatar_frame_url = excluded.avatar_frame_url,
          updated_at = now(),
          updated_by = v_uid;
  else
    delete from public.profile_cosmetics where user_id = p_user_id;
  end if;

  for v_seat in
    select sp.id, sp.session_id
      from public.session_players sp
      join public.sessions s on s.id = sp.session_id
     where sp.user_id = p_user_id
       and sp.state in ('pool', 'ready', 'break', 'matched')
       and s.status = 'live'
  loop
    update public.session_players
       set region = v_region, platform = v_platform, game_mod = v_game_mod, updated_at = now()
     where id = v_seat.id;
    select * into v_sess from public.sessions where id = v_seat.session_id;
    if exists (select 1 from public.session_players where id = v_seat.id and state in ('pool', 'ready'))
       and public._tag_mismatch_reason(p_user_id, v_sess) is not null then
      update public.session_players
         set state = 'break', ready_at = null, updated_at = now()
       where id = v_seat.id;
      perform public._refresh_auto_queue(v_seat.session_id);
    end if;
  end loop;

  select * into v_prof from public.profiles where id = p_user_id;
  select * into v_cos from public.profile_cosmetics where user_id = p_user_id;
  select * into v_link from public.discord_activity_links where user_id = p_user_id;
  return jsonb_build_object(
    'ok', true,
    'user', jsonb_build_object(
      'user_id', v_prof.id,
      'display_name', v_prof.display_name,
      'friend_code', v_prof.friend_code,
      'avatar', v_prof.avatar,
      'region', v_prof.region,
      'platform', v_prof.platform,
      'game_mod', v_prof.game_mod,
      'discord_user_id', v_link.discord_user_id,
      'discord_username', v_link.discord_username,
      'discord_global_name', v_link.discord_global_name,
      'title', v_cos.title,
      'title_style', v_cos.title_style,
      'avatar_skin_url', v_cos.avatar_skin_url,
      'avatar_frame_url', v_cos.avatar_frame_url,
      'titles', public._user_display_titles(p_user_id),
      'owned_titles', public._user_owned_titles(p_user_id)
    )
  );
end;
$$;

-- 7. Permissions -------------------------------------------------------------
revoke all on function public._is_admin_user(uuid) from public, anon, authenticated;
revoke all on function public._achievement_title(text) from public, anon, authenticated;
revoke all on function public._achievement_eligible(uuid, text) from public, anon, authenticated;
revoke all on function public._user_owned_titles(uuid) from public, anon, authenticated;
revoke all on function public._user_display_titles(uuid) from public, anon, authenticated;
revoke all on function public._user_cosmetics_json(uuid, boolean) from public, anon, authenticated;
revoke all on function public._track_room_stay_on_seat() from public, anon, authenticated;
revoke all on function public._track_room_stay_on_session() from public, anon, authenticated;

revoke all on function public.api_get_my_cosmetics() from public, anon, authenticated;
grant execute on function public.api_get_my_cosmetics() to authenticated;
revoke all on function public.api_set_display_titles(text[]) from public, anon, authenticated;
grant execute on function public.api_set_display_titles(text[]) to authenticated;
revoke all on function public.api_get_achievements() from public, anon, authenticated;
grant execute on function public.api_get_achievements() to authenticated;
revoke all on function public.api_claim_achievement(text) from public, anon, authenticated;
grant execute on function public.api_claim_achievement(text) to authenticated;
revoke all on function public.api_get_room_cosmetics(uuid) from public, anon, authenticated;
grant execute on function public.api_get_room_cosmetics(uuid) to authenticated;
revoke all on function public.api_admin_me() from public, anon, authenticated;
grant execute on function public.api_admin_me() to authenticated;
revoke all on function public.api_admin_search_users(text) from public, anon, authenticated;
grant execute on function public.api_admin_search_users(text) to authenticated;
revoke all on function public.api_admin_update_user(uuid, text, text, text, text, text, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.api_admin_update_user(uuid, text, text, text, text, text, text, text, text, text, text) to authenticated;

-- 8. Admin rooms: end reasons, manual close and automatic stale-room cleanup ----
alter table public.sessions add column if not exists end_reason text;

create or replace function public._end_session_internal(p_session_id uuid, p_by uuid, p_reason text)
returns boolean
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_sess public.sessions%rowtype;
  v_match public.matches%rowtype;
  v_reason text;
begin
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then
    raise exception 'Session not found.';
  end if;
  if v_sess.status = 'ended' then
    return false;
  end if;
  v_reason := left(coalesce(nullif(btrim(coalesce(p_reason, '')), ''), 'Session ended'), 200);
  for v_match in
    select * from public.matches
     where session_id = p_session_id and status in ('active', 'disputed')
     order by created_at
  loop
    perform public._void_match_internal(v_match.id, coalesce(p_by, v_sess.host_id), v_reason);
  end loop;
  update public.sessions
     set status = 'ended',
         ended_at = now(),
         end_reason = v_reason
   where id = p_session_id;
  return true;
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
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then raise exception 'Session not found.'; end if;
  if v_sess.host_id <> v_uid then raise exception 'Only the host can end the session.'; end if;
  if v_sess.status = 'ended' then
    return jsonb_build_object('ok', true, 'status', 'ended', 'end_reason', v_sess.end_reason);
  end if;
  perform public._end_session_internal(p_session_id, v_uid, 'Ended by host');
  return jsonb_build_object('ok', true, 'status', 'ended', 'end_reason', 'Ended by host');
end;
$$;

-- Rooms empty for over 7 days end to save space; any live room older than 20 days ends even if occupied.
-- Both use the same end reason: 'Room ended automatically to save space'.
create or replace function public.end_stale_sessions(p_older_than interval default interval '7 days')
returns integer
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_sess record;
  v_count integer := 0;
begin
  for v_sess in
    select id from public.sessions s
     where s.status = 'live'
       and (
         s.created_at < now() - interval '20 days'
         or (
           s.created_at < now() - p_older_than
           and not exists (
             select 1 from public.session_players sp
              where sp.session_id = s.id
                and sp.state in ('pool', 'ready', 'break', 'matched')
           )
         )
       )
     order by s.created_at
     for update skip locked
  loop
    if public._end_session_internal(v_sess.id, null, 'Room ended automatically to save space') then
      v_count := v_count + 1;
    end if;
  end loop;
  return v_count;
end;
$$;

create or replace function public.api_admin_end_session(p_session_id uuid, p_reason text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_sess public.sessions%rowtype;
  v_reason text;
begin
  if v_uid is null or not public._is_admin() then
    raise exception 'Admin access required.';
  end if;
  select * into v_sess from public.sessions where id = p_session_id for update;
  if v_sess.id is null then
    raise exception 'Room not found.';
  end if;
  if v_sess.status = 'ended' then
    return jsonb_build_object('ok', true, 'session_id', v_sess.id, 'status', 'ended',
                              'already_ended', true, 'reason', v_sess.end_reason);
  end if;
  v_reason := coalesce(nullif(btrim(coalesce(p_reason, '')), ''), 'Closed by admin');
  perform public._end_session_internal(p_session_id, v_uid, v_reason);
  return jsonb_build_object('ok', true, 'session_id', v_sess.id, 'status', 'ended',
                            'already_ended', false, 'reason', left(v_reason, 200));
end;
$$;

create or replace function public.api_admin_list_rooms(
  p_query text default '',
  p_status text default 'all',
  p_limit integer default 100
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_status text := lower(btrim(coalesce(p_status, 'all')));
  v_q text := '%' || btrim(coalesce(p_query, '')) || '%';
  v_limit integer := least(200, greatest(1, coalesce(p_limit, 100)));
  v_out jsonb;
begin
  if v_uid is null or not public._is_admin() then
    raise exception 'Admin access required.';
  end if;
  if v_status not in ('all', 'live', 'ended') then
    raise exception 'Invalid room status filter.';
  end if;
  perform public.end_stale_sessions();
  select coalesce(jsonb_agg(x.row_obj order by x.created_at desc), '[]'::jsonb)
    into v_out
    from (
      select jsonb_build_object(
          'id', s.id,
          'code', s.code,
          'name', s.name,
          'host_id', s.host_id,
          'host_name', coalesce(hp.display_name, ''),
          'status', s.status,
          'created_at', s.created_at,
          'ended_at', s.ended_at,
          'end_reason', s.end_reason,
          'matchmaking_mode', s.matchmaking_mode,
          'race_to', s.race_to,
          'is_public', s.is_public,
          'region', s.region,
          'platform', s.platform,
          'game_mod', s.game_mod,
          'is_host', s.host_id = v_uid,
          'player_count', (
            select count(*) from public.session_players sp
             where sp.session_id = s.id and sp.state in ('pool', 'ready', 'break', 'matched')
          ),
          'match_count', (
            select count(*) from public.matches m
             where m.session_id = s.id and m.status in ('active', 'disputed')
          ),
          'my_seat', (
            select sp.state from public.session_players sp
             where sp.session_id = s.id and sp.user_id = v_uid and sp.state <> 'removed'
             order by sp.joined_at desc limit 1
          )
        ) as row_obj,
        s.created_at
      from public.sessions s
      left join public.profiles hp on hp.id = s.host_id
      where (v_status = 'all' or s.status = v_status)
        and (
          btrim(coalesce(p_query, '')) = ''
          or s.name ilike v_q
          or s.code ilike v_q
          or s.id::text ilike v_q
          or coalesce(hp.display_name, '') ilike v_q
          or coalesce(s.end_reason, '') ilike v_q
        )
      order by s.created_at desc
      limit v_limit
    ) x;
  return coalesce(v_out, '[]'::jsonb);
end;
$$;

-- Best-effort pg_cron schedule: sweep stale rooms every 15 minutes.
do $$
declare
  v_schema text;
  v_jobid bigint;
begin
  begin
    if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
      create extension if not exists pg_cron;
    end if;
  exception when others then
    raise notice 'pg_cron not available: %', sqlerrm;
  end;

  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      select n.nspname into v_schema
        from pg_extension e join pg_namespace n on n.oid = e.extnamespace
       where e.extname = 'pg_cron';
      if v_schema is not null then
        execute format('select jobid from %I.job where jobname = $1', v_schema)
           into v_jobid using 'match-draw-end-stale-rooms';
        if v_jobid is not null then
          execute format('select %I.unschedule($1)', v_schema) using v_jobid;
        end if;
        execute format('select %I.schedule($1, $2, $3)', v_schema)
          using 'match-draw-end-stale-rooms', '*/15 * * * *', 'select public.end_stale_sessions()';
      end if;
    exception when others then
      raise notice 'pg_cron schedule skipped: %', sqlerrm;
    end;
  end if;
end;
$$;

revoke all on function public._end_session_internal(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.end_stale_sessions(interval) from public, anon, authenticated;
grant execute on function public.end_stale_sessions(interval) to service_role;
revoke all on function public.api_end_session(uuid) from public, anon, authenticated;
grant execute on function public.api_end_session(uuid) to authenticated;
revoke all on function public.api_admin_end_session(uuid, text) from public, anon, authenticated;
grant execute on function public.api_admin_end_session(uuid, text) to authenticated;
revoke all on function public.api_admin_list_rooms(text, text, integer) from public, anon, authenticated;
grant execute on function public.api_admin_list_rooms(text, text, integer) to authenticated;
