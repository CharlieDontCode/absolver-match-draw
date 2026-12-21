-- ============================================================
-- 0017: New achievement titles (three mystery + three visible)
-- ============================================================
-- Adds:
--   * Mystery titles (title + condition hidden until eligible/claimed):
--       disciple  -> Grand Disciple  (say "Grand Disciple" in chat 3 times)
--       lag       -> LAG             (5 completed cross-region matches)
--       prospect  -> Lost Prospect   (return after 30+ days away, Discord linked, play a match)
--   * Visible titles:
--       friendly  -> Friendly        (set a Steam friend code)
--       noob      -> NOOB            (lose 10 in a row vs worthy opponents)
--       smile     -> :)              (be in a room with 5 players)
--   * New title styles: disciple, lag, prospect, friendly, noob, smile
-- ============================================================

-- 1. Expand allowed title styles and achievement keys -------------------------
alter table public.profile_cosmetics
  drop constraint if exists profile_cosmetics_title_style_check;
alter table public.profile_cosmetics
  add constraint profile_cosmetics_title_style_check
  check (title_style in (
    'founder', 'gold', 'ember', 'frost', 'neon',
    'lion', 'emperor', 'sweater', 'overlord', 'fold', 'sixtyseven',
    'disciple', 'lag', 'prospect', 'friendly', 'noob', 'smile'
  ));

alter table public.player_achievements
  drop constraint if exists player_achievements_achievement_key_check;
alter table public.player_achievements
  add constraint player_achievements_achievement_key_check
  check (achievement_key in (
    'lion', 'emperor', 'sweater', 'overlord', 'fold', 'sixtyseven',
    'disciple', 'lag', 'prospect', 'friendly', 'noob', 'smile'
  ));

-- 2. Achievement title names --------------------------------------------------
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
    when 'disciple' then 'Grand Disciple'
    when 'lag' then 'LAG'
    when 'prospect' then 'Lost Prospect'
    when 'friendly' then 'Friendly'
    when 'noob' then 'NOOB'
    when 'smile' then ':)'
    else null
  end;
$$;

-- 3. Eligibility rules --------------------------------------------------------
create or replace function public._achievement_eligible(p_uid uuid, p_key text)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_count integer;
  v_ok boolean;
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
    -- 99 completed non-forfeit wins in REDUX rooms, where the defeated opponent:
    --   * has a linked Discord account,
    --   * has a different friend code than the winner,
    --   * played a match lasting longer than 3 minutes.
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

  elsif p_key = 'disciple' then
    -- Grand Disciple: say "Grand Disciple" in chat 3 times.
    select count(*) into v_count
      from public.session_messages sm
     where sm.user_id = p_uid
       and sm.body = 'Grand Disciple';
    return v_count >= 3;

  elsif p_key = 'lag' then
    -- LAG: complete 5 non-forfeit matches between players from different regions.
    select count(*) into v_count
      from public.matches m
      left join lateral (
        select sp.region from public.session_players sp
         where sp.session_id = m.session_id and sp.user_id = m.a_user_id
         order by sp.joined_at desc limit 1
      ) ra on true
      left join lateral (
        select sp.region from public.session_players sp
         where sp.session_id = m.session_id and sp.user_id = m.b_user_id
         order by sp.joined_at desc limit 1
      ) rb on true
     where m.status = 'completed'
       and m.forfeit_by is null
       and (m.a_user_id = p_uid or m.b_user_id = p_uid)
       and nullif(btrim(coalesce(ra.region, '')), '') is not null
       and nullif(btrim(coalesce(rb.region, '')), '') is not null
       and upper(btrim(ra.region)) <> upper(btrim(rb.region));
    return v_count >= 5;

  elsif p_key = 'prospect' then
    -- Lost Prospect: Discord linked, and a completed match played after 30+ days
    -- with no other recorded app activity (previous matches, room joins, chat or
    -- rooms hosted). Activity from the returning match's own room is excluded.
    if not exists (
      select 1 from public.discord_activity_links dl
       where dl.user_id = p_uid and dl.discord_user_id is not null
    ) then
      return false;
    end if;
    return exists (
      select 1
        from public.matches m
        cross join lateral (
          select max(acts.ts) as prev_ts
            from (
              select m2.created_at as ts
                from public.matches m2
               where (m2.a_user_id = p_uid or m2.b_user_id = p_uid)
                 and m2.id <> m.id
                 and m2.created_at < m.created_at
              union all
              select sp.joined_at
                from public.session_players sp
               where sp.user_id = p_uid
                 and sp.session_id <> m.session_id
                 and sp.joined_at < m.created_at
              union all
              select sm.created_at
                from public.session_messages sm
               where sm.user_id = p_uid
                 and sm.session_id <> m.session_id
                 and sm.created_at < m.created_at
              union all
              select s.created_at
                from public.sessions s
               where s.host_id = p_uid
                 and s.id <> m.session_id
                 and s.created_at < m.created_at
            ) acts
        ) prev
       where m.status = 'completed'
         and m.forfeit_by is null
         and (m.a_user_id = p_uid or m.b_user_id = p_uid)
         and prev.prev_ts is not null
         and m.created_at - prev.prev_ts >= interval '30 days'
    );

  elsif p_key = 'friendly' then
    -- Friendly: declared a Steam friend code on the profile.
    return exists (
      select 1 from public.profiles p
       where p.id = p_uid
         and nullif(btrim(coalesce(p.friend_code, '')), '') is not null
    );

  elsif p_key = 'noob' then
    -- NOOB: lost the last 10 completed non-forfeit matches in a row, each
    -- against a worthy opponent (Discord linked, both profiles have a friend
    -- code and they differ, match lasted over 3 minutes).
    with recent as (
      select m.id, m.winner_user_id, m.created_at, m.completed_at,
             case when m.a_user_id = p_uid then m.b_user_id else m.a_user_id end as opp_id
        from public.matches m
       where m.status = 'completed'
         and m.forfeit_by is null
         and (m.a_user_id = p_uid or m.b_user_id = p_uid)
       order by coalesce(m.completed_at, m.created_at) desc, m.created_at desc, m.id desc
       limit 10
    )
    select count(*) = 10 and coalesce(bool_and(
        r.winner_user_id = r.opp_id
        and r.created_at is not null
        and r.completed_at is not null
        and r.completed_at - r.created_at > interval '3 minutes'
        and exists (
          select 1 from public.discord_activity_links dl
           where dl.user_id = r.opp_id and dl.discord_user_id is not null
        )
        and exists (
          select 1 from public.profiles lp
           where lp.id = p_uid
             and nullif(btrim(coalesce(lp.friend_code, '')), '') is not null
        )
        and exists (
          select 1 from public.profiles op
           where op.id = r.opp_id
             and nullif(btrim(coalesce(op.friend_code, '')), '') is not null
             and lower(btrim(op.friend_code)) <> (
               select lower(btrim(lp.friend_code)) from public.profiles lp where lp.id = p_uid
             )
        )
      ), false)
      into v_ok
      from recent r;
    return coalesce(v_ok, false);

  elsif p_key = 'smile' then
    -- :): joined a room where at least 5 distinct players were seated.
    return exists (
      select 1
        from public.session_players mine
        join public.session_players other on other.session_id = mine.session_id
       where mine.user_id = p_uid
         and mine.state in ('pool', 'ready', 'break', 'matched', 'left')
         and other.user_id is not null
         and other.state in ('pool', 'ready', 'break', 'matched', 'left')
       group by mine.session_id
      having count(distinct other.user_id) >= 5
    );

  end if;

  return false;
end;
$$;

-- 4. Achievements listing (hides mystery title/style/holders until revealed) ---
create or replace function public.api_get_achievements()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_keys text[] := array[
    'lion', 'emperor', 'sweater', 'overlord', 'fold', 'sixtyseven',
    'disciple', 'lag', 'prospect', 'friendly', 'noob', 'smile'
  ];
  v_out jsonb := '[]'::jsonb;
  v_key text;
  v_claimed_at timestamptz;
  v_claimed boolean;
  v_eligible boolean;
  v_mystery boolean;
  v_revealed boolean;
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
    v_mystery := v_key in ('disciple', 'lag', 'prospect');
    v_revealed := (not v_mystery) or v_claimed or v_eligible;
    select count(*) into v_holders
      from public.player_achievements pa
     where pa.achievement_key = v_key
       and not public._is_admin_user(pa.user_id);
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'key', v_key,
      'name', case when v_revealed then public._achievement_title(v_key) else null end,
      'style', case when v_revealed then v_key else null end,
      'mystery', v_mystery,
      'revealed', v_revealed,
      'claimed', v_claimed,
      'claimed_at', v_claimed_at,
      'eligible', v_eligible,
      'holder_count', case when v_revealed then coalesce(v_holders, 0) else null end
    ));
  end loop;

  return v_out;
end;
$$;

-- 5. Admin player editor accepts the six new title styles ---------------------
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
    'lion', 'emperor', 'sweater', 'overlord', 'fold', 'sixtyseven',
    'disciple', 'lag', 'prospect', 'friendly', 'noob', 'smile'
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

revoke all on function public._achievement_title(text) from public, anon, authenticated;
revoke all on function public._achievement_eligible(uuid, text) from public, anon, authenticated;
revoke all on function public.api_get_achievements() from public, anon, authenticated;
grant execute on function public.api_get_achievements() to authenticated;
revoke all on function public.api_admin_update_user(uuid, text, text, text, text, text, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.api_admin_update_user(uuid, text, text, text, text, text, text, text, text, text, text) to authenticated;
