-- Match Draw · 0013: admin page, community titles/skins, admin allowlist
-- Run this in Supabase Dashboard -> SQL Editor after 0012_cn_region.sql.
-- Seed admin Discord username: chrl1ee. Redeploy discord-activity-token after
-- this migration so linked rows keep discord_username up to date.

alter table public.discord_activity_links add column if not exists discord_username text;
alter table public.discord_activity_links add column if not exists discord_global_name text;

update public.discord_activity_links l
   set discord_username = lower(nullif(btrim(u.raw_user_meta_data->>'discord_username'), '')),
       discord_global_name = nullif(btrim(u.raw_user_meta_data->>'discord_display_name'), '')
  from auth.users u
 where u.id = l.user_id
   and (l.discord_username is null or l.discord_global_name is null);

create table if not exists public.admin_handles (
  handle text primary key check (handle = lower(btrim(handle)) and char_length(handle) between 1 and 64),
  created_at timestamptz not null default now()
);
insert into public.admin_handles (handle) values ('chrl1ee') on conflict (handle) do nothing;
alter table public.admin_handles enable row level security;
revoke all on public.admin_handles from public, anon, authenticated;
grant all on public.admin_handles to service_role;

create table if not exists public.admin_users (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.admin_users enable row level security;
revoke all on public.admin_users from public, anon, authenticated;
grant all on public.admin_users to service_role;

create table if not exists public.profile_cosmetics (
  user_id uuid primary key references auth.users(id) on delete cascade,
  title text check (title is null or (char_length(btrim(title)) between 1 and 32)),
  title_style text not null default 'founder' check (title_style in ('founder', 'gold', 'ember', 'frost', 'neon')),
  avatar_skin_url text check (avatar_skin_url is null or char_length(avatar_skin_url) <= 500),
  avatar_frame_url text check (avatar_frame_url is null or char_length(avatar_frame_url) <= 500),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id) on delete set null
);
alter table public.profile_cosmetics enable row level security;
revoke all on public.profile_cosmetics from public, anon, authenticated;
grant all on public.profile_cosmetics to service_role;

create or replace function public._is_admin()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.admin_users a where a.user_id = auth.uid()
  ) or exists (
    select 1
      from public.admin_handles h
     where exists (
             select 1 from public.discord_activity_links l
              where l.user_id = auth.uid()
                and lower(coalesce(l.discord_username, '')) = h.handle
           )
        or exists (
             select 1 from auth.users u
              where u.id = auth.uid()
                and lower(coalesce(u.raw_user_meta_data->>'discord_username', '')) = h.handle
           )
  );
$$;

-- Admin page bootstrap. Admins get a Founder title automatically if they do not
-- already have a title assigned.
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
    'avatar_frame_url', v_cos.avatar_frame_url
  );
end;
$$;

create or replace function public.api_get_my_cosmetics()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(
    (select jsonb_build_object(
       'title', c.title,
       'title_style', c.title_style,
       'avatar_skin_url', c.avatar_skin_url,
       'avatar_frame_url', c.avatar_frame_url
     )
     from public.profile_cosmetics c
     where c.user_id = auth.uid()),
    'null'::jsonb
  );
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
  select coalesce(jsonb_object_agg(sp.user_id::text, jsonb_build_object(
           'title', c.title,
           'title_style', c.title_style,
           'avatar_skin_url', c.avatar_skin_url,
           'avatar_frame_url', c.avatar_frame_url
         )), '{}'::jsonb)
    into v_out
    from public.session_players sp
    join public.profile_cosmetics c on c.user_id = sp.user_id
   where sp.session_id = p_session_id
     and sp.user_id is not null
     and sp.state in ('pool', 'ready', 'break', 'matched')
     and (c.title is not null or c.avatar_skin_url is not null or c.avatar_frame_url is not null);
  return coalesce(v_out, '{}'::jsonb);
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
          'avatar_frame_url', c.avatar_frame_url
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
  if v_title_style not in ('founder', 'gold', 'ember', 'frost', 'neon') then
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
      'avatar_frame_url', v_cos.avatar_frame_url
    )
  );
end;
$$;

revoke all on function public._is_admin() from public, anon, authenticated;
revoke all on function public.api_admin_me() from public, anon, authenticated;
grant execute on function public.api_admin_me() to authenticated;
revoke all on function public.api_get_my_cosmetics() from public, anon, authenticated;
grant execute on function public.api_get_my_cosmetics() to authenticated;
revoke all on function public.api_get_room_cosmetics(uuid) from public, anon, authenticated;
grant execute on function public.api_get_room_cosmetics(uuid) to authenticated;
revoke all on function public.api_admin_search_users(text) from public, anon, authenticated;
grant execute on function public.api_admin_search_users(text) to authenticated;
revoke all on function public.api_admin_update_user(uuid, text, text, text, text, text, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.api_admin_update_user(uuid, text, text, text, text, text, text, text, text, text, text) to authenticated;
