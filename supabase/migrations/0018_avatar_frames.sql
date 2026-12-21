-- ============================================================
-- 0018: Avatar frames (achievements + equip system)
-- ============================================================
-- Frames:
--   christmas_hat -> Christmas Hat (visible): wish someone a merry Christmas in chat
--   cat_ears      -> Cat Ears (mystery): type "meow" in chat 5 times
-- ============================================================

create table if not exists public.player_frames (
  user_id uuid not null references auth.users(id) on delete cascade,
  frame_key text not null check (frame_key in ('christmas_hat', 'cat_ears')),
  claimed_at timestamptz not null default now(),
  primary key (user_id, frame_key)
);
create index if not exists player_frames_key_idx on public.player_frames (frame_key, user_id);

create table if not exists public.player_frame_selection (
  user_id uuid primary key references auth.users(id) on delete cascade,
  frame_key text not null check (frame_key in ('christmas_hat', 'cat_ears')),
  updated_at timestamptz not null default now()
);

alter table public.player_frames enable row level security;
revoke all on public.player_frames from public, anon, authenticated;
grant all on public.player_frames to service_role;

alter table public.player_frame_selection enable row level security;
revoke all on public.player_frame_selection from public, anon, authenticated;
grant all on public.player_frame_selection to service_role;

-- 1. Helpers ------------------------------------------------------------------
create or replace function public._frame_title(p_key text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case p_key
    when 'christmas_hat' then 'Christmas Hat'
    when 'cat_ears' then 'Cat Ears'
    else null
  end;
$$;

create or replace function public._text_levenshtein(a text, b text)
returns integer
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  s text := coalesce(a, '');
  t text := coalesce(b, '');
  m integer;
  n integer;
  prev integer[];
  cur integer[];
  i integer;
  j integer;
  cost integer;
begin
  m := char_length(s);
  n := char_length(t);
  if m = 0 then return n; end if;
  if n = 0 then return m; end if;
  prev := array_fill(0, array[n + 1], 0);
  for j in 0..n loop
    prev[j + 1] := j;
  end loop;
  for i in 1..m loop
    cur := array_fill(0, array[n + 1], 0);
    cur[1] := i;
    for j in 1..n loop
      cost := case when substr(s, i, 1) = substr(t, j, 1) then 0 else 1 end;
      cur[j + 1] := least(prev[j + 1] + 1, cur[j] + 1, prev[j] + cost);
    end loop;
    prev := cur;
  end loop;
  return prev[n + 1];
end;
$$;

create or replace function public._is_christmas_wish(p_body text)
returns boolean
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  txt text;
  words text[];
  n integer;
  i integer;
  a text;
  b text;
begin
  txt := lower(coalesce(p_body, ''));
  txt := regexp_replace(txt, '[^a-z]+', ' ', 'g');
  txt := regexp_replace(txt, '\mx\s+mas\M', 'xmas', 'g');
  txt := btrim(txt);
  if txt = '' then return false; end if;
  words := regexp_split_to_array(txt, '\s+');
  n := array_length(words, 1);
  if n is null then return false; end if;
  if n = 1 then
    return public._text_levenshtein(words[1], 'merrychristmas') <= 3
        or public._text_levenshtein(words[1], 'merryxmas') <= 2
        or public._text_levenshtein(words[1], 'happyxmas') <= 2;
  end if;
  for i in 1..(n - 1) loop
    a := words[i];
    b := words[i + 1];
    if (public._text_levenshtein(a, 'merry') <= 2
        or public._text_levenshtein(a, 'happy') <= 1)
       and (public._text_levenshtein(b, 'christmas') <= 3
        or public._text_levenshtein(b, 'xmas') <= 2) then
      return true;
    end if;
  end loop;
  return false;
end;
$$;

create or replace function public._frame_eligible(p_uid uuid, p_key text)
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
  if p_key = 'christmas_hat' then
    return exists (
      select 1 from public.session_messages sm
       where sm.user_id = p_uid
         and public._is_christmas_wish(sm.body)
    );
  elsif p_key = 'cat_ears' then
    select count(*) into v_count
      from public.session_messages sm
     where sm.user_id = p_uid
       and lower(btrim(sm.body)) = 'meow';
    return v_count >= 5;
  end if;
  return false;
end;
$$;

create or replace function public._user_equipped_frame(p_uid uuid)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select s.frame_key
    from public.player_frame_selection s
    join public.player_frames f
      on f.user_id = s.user_id and f.frame_key = s.frame_key
   where s.user_id = p_uid
   limit 1;
$$;

create or replace function public._user_owned_frames(p_uid uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(
           jsonb_build_object(
             'key', f.frame_key,
             'text', public._frame_title(f.frame_key),
             'style', f.frame_key,
             'source', 'achievement'
           ) order by f.claimed_at asc, f.frame_key asc
         ), '[]'::jsonb)
    from public.player_frames f
   where f.user_id = p_uid;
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
    'frame', public._user_equipped_frame(p_uid),
    'titles', public._user_display_titles(p_uid)
  );
  if p_include_owned then
    v_out := v_out || jsonb_build_object(
      'owned_titles', public._user_owned_titles(p_uid),
      'display_titles', (
        select to_jsonb(t.titles) from public.player_title_selection t where t.user_id = p_uid
      ),
      'owned_frames', public._user_owned_frames(p_uid)
    );
  end if;
  return v_out;
end;
$$;

-- 2. Public frame RPCs --------------------------------------------------------
create or replace function public.api_get_frames()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_keys text[] := array['christmas_hat', 'cat_ears'];
  v_out jsonb := '[]'::jsonb;
  v_key text;
  v_claimed_at timestamptz;
  v_claimed boolean;
  v_eligible boolean;
  v_mystery boolean;
  v_revealed boolean;
  v_holders integer;
  v_equipped text;
begin
  if v_uid is null then
    raise exception 'Sign in required.';
  end if;
  v_equipped := public._user_equipped_frame(v_uid);
  foreach v_key in array v_keys loop
    select f.claimed_at into v_claimed_at
      from public.player_frames f
     where f.user_id = v_uid and f.frame_key = v_key;
    v_claimed := v_claimed_at is not null;
    if v_claimed then
      v_eligible := true;
    else
      v_eligible := public._frame_eligible(v_uid, v_key);
    end if;
    v_mystery := (v_key = 'cat_ears');
    v_revealed := (not v_mystery) or v_claimed or v_eligible;
    select count(*) into v_holders
      from public.player_frames f
     where f.frame_key = v_key
       and not public._is_admin_user(f.user_id);
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'key', v_key,
      'name', case when v_revealed then public._frame_title(v_key) else null end,
      'style', case when v_revealed then v_key else null end,
      'mystery', v_mystery,
      'revealed', v_revealed,
      'claimed', v_claimed,
      'claimed_at', v_claimed_at,
      'eligible', v_eligible,
      'equipped', (v_equipped = v_key),
      'holder_count', case when v_revealed then coalesce(v_holders, 0) else null end
    ));
  end loop;
  return v_out;
end;
$$;

create or replace function public.api_claim_frame(p_key text default null)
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
  v_frame text;
begin
  if v_uid is null then
    raise exception 'Sign in required.';
  end if;
  if public._frame_title(v_key) is null then
    raise exception 'Unknown frame.';
  end if;
  select f.claimed_at into v_claimed_at
    from public.player_frames f
   where f.user_id = v_uid and f.frame_key = v_key;
  if v_claimed_at is not null then
    v_already := true;
  else
    if not public._frame_eligible(v_uid, v_key) then
      raise exception 'Frame achievement not yet earned.';
    end if;
    insert into public.player_frames (user_id, frame_key, claimed_at)
    values (v_uid, v_key, now())
    on conflict (user_id, frame_key) do nothing;
    select f.claimed_at into v_claimed_at
      from public.player_frames f
     where f.user_id = v_uid and f.frame_key = v_key;
    if public._user_equipped_frame(v_uid) is null then
      insert into public.player_frame_selection (user_id, frame_key, updated_at)
      values (v_uid, v_key, now())
      on conflict (user_id) do update
        set frame_key = excluded.frame_key, updated_at = now();
    end if;
  end if;
  v_frame := public._user_equipped_frame(v_uid);
  return jsonb_build_object(
    'ok', true,
    'key', v_key,
    'already_claimed', v_already,
    'claimed_at', v_claimed_at,
    'frame', v_frame,
    'equipped_frame', v_frame,
    'owned_frames', public._user_owned_frames(v_uid)
  );
end;
$$;

create or replace function public.api_set_equipped_frame(p_frame text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_key text := nullif(lower(btrim(coalesce(p_frame, ''))), '');
begin
  if v_uid is null then
    raise exception 'Sign in required.';
  end if;
  if v_key is null then
    delete from public.player_frame_selection where user_id = v_uid;
  else
    if public._frame_title(v_key) is null or not exists (
      select 1 from public.player_frames f
       where f.user_id = v_uid and f.frame_key = v_key
    ) then
      raise exception 'You do not own that frame.';
    end if;
    insert into public.player_frame_selection (user_id, frame_key, updated_at)
    values (v_uid, v_key, now())
    on conflict (user_id) do update
      set frame_key = excluded.frame_key, updated_at = now();
  end if;
  return jsonb_build_object(
    'ok', true,
    'frame', v_key,
    'equipped_frame', v_key,
    'owned_frames', public._user_owned_frames(v_uid)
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
      or x.obj->>'avatar_frame_url' is not null
      or x.obj->>'frame' is not null;
  return coalesce(v_out, '{}'::jsonb);
end;
$$;

-- 3. Admin RPCs ---------------------------------------------------------------
create or replace function public.api_admin_set_frame_achievement(
  p_user_id uuid,
  p_key text,
  p_granted boolean default true
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_key text := lower(btrim(coalesce(p_key, '')));
  v_granted boolean := coalesce(p_granted, true);
  v_already boolean := false;
  v_frame text;
begin
  if v_uid is null or not public._is_admin() then
    raise exception 'Admin access required.';
  end if;
  if p_user_id is null or not exists (select 1 from public.profiles p where p.id = p_user_id) then
    raise exception 'Player not found.';
  end if;
  if public._frame_title(v_key) is null then
    raise exception 'Unknown frame.';
  end if;
  if v_granted then
    select exists (
      select 1 from public.player_frames f where f.user_id = p_user_id and f.frame_key = v_key
    ) into v_already;
    insert into public.player_frames (user_id, frame_key, claimed_at)
    values (p_user_id, v_key, now())
    on conflict (user_id, frame_key) do nothing;
    if public._user_equipped_frame(p_user_id) is null then
      insert into public.player_frame_selection (user_id, frame_key, updated_at)
      values (p_user_id, v_key, now())
      on conflict (user_id) do update
        set frame_key = excluded.frame_key, updated_at = now();
    end if;
  else
    delete from public.player_frames f
     where f.user_id = p_user_id and f.frame_key = v_key;
    delete from public.player_frame_selection s
     where s.user_id = p_user_id and s.frame_key = v_key;
  end if;
  v_frame := public._user_equipped_frame(p_user_id);
  return jsonb_build_object(
    'ok', true,
    'user_id', p_user_id,
    'key', v_key,
    'granted', v_granted,
    'already_had', v_already,
    'equipped_frame', v_frame,
    'owned_frames', public._user_owned_frames(p_user_id)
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
          'owned_titles', public._user_owned_titles(p.id),
          'equipped_frame', public._user_equipped_frame(p.id),
          'owned_frames', public._user_owned_frames(p.id)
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
         or exists (
           select 1 from public.player_frames pf
            where pf.user_id = p.id
              and (pf.frame_key ilike v_q or public._frame_title(pf.frame_key) ilike v_q)
         )
      order by p.updated_at desc nulls last, p.display_name asc
      limit 30
    ) x;
  return coalesce(v_out, '[]'::jsonb);
end;
$$;

-- 4. Permissions --------------------------------------------------------------
revoke all on function public._frame_title(text) from public, anon, authenticated;
revoke all on function public._text_levenshtein(text, text) from public, anon, authenticated;
revoke all on function public._is_christmas_wish(text) from public, anon, authenticated;
revoke all on function public._frame_eligible(uuid, text) from public, anon, authenticated;
revoke all on function public._user_equipped_frame(uuid) from public, anon, authenticated;
revoke all on function public._user_owned_frames(uuid) from public, anon, authenticated;
revoke all on function public._user_cosmetics_json(uuid, boolean) from public, anon, authenticated;

revoke all on function public.api_get_frames() from public, anon, authenticated;
grant execute on function public.api_get_frames() to authenticated;
revoke all on function public.api_claim_frame(text) from public, anon, authenticated;
grant execute on function public.api_claim_frame(text) to authenticated;
revoke all on function public.api_set_equipped_frame(text) from public, anon, authenticated;
grant execute on function public.api_set_equipped_frame(text) to authenticated;
revoke all on function public.api_admin_set_frame_achievement(uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.api_admin_set_frame_achievement(uuid, text, boolean) to authenticated;
revoke all on function public.api_get_room_cosmetics(uuid) from public, anon, authenticated;
grant execute on function public.api_get_room_cosmetics(uuid) to authenticated;
revoke all on function public.api_admin_search_users(text) from public, anon, authenticated;
grant execute on function public.api_admin_search_users(text) to authenticated;
