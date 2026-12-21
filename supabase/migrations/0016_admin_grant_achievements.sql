-- 0016_admin_grant_achievements.sql
-- Admin RPC: grant or revoke any of the six achievement titles for a player.
-- Granting inserts the achievement as claimed immediately; it auto-equips the
-- title when the player has a free display slot (up to 2 titles shown).
-- Revoking removes the achievement and drops its title from the display list.

create or replace function public.api_admin_grant_achievement(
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
  v_claimed_at timestamptz;
  v_already boolean := false;
  v_sel text[];
  v_has_sel boolean := false;
begin
  if v_uid is null or not public._is_admin() then
    raise exception 'Admin access required.';
  end if;
  if p_user_id is null or not exists (select 1 from public.profiles p where p.id = p_user_id) then
    raise exception 'Player not found.';
  end if;
  if public._achievement_title(v_key) is null then
    raise exception 'Unknown achievement.';
  end if;

  if v_granted then
    select pa.claimed_at into v_claimed_at
      from public.player_achievements pa
     where pa.user_id = p_user_id and pa.achievement_key = v_key;

    if v_claimed_at is not null then
      v_already := true;
    else
      insert into public.player_achievements (user_id, achievement_key, claimed_at)
      values (p_user_id, v_key, now())
      on conflict (user_id, achievement_key) do nothing;

      select pa.claimed_at into v_claimed_at
        from public.player_achievements pa
       where pa.user_id = p_user_id and pa.achievement_key = v_key;

      -- Auto-equip the granted title when there is room for it.
      select t.titles into v_sel
        from public.player_title_selection t
       where t.user_id = p_user_id;
      v_has_sel := found;
      if not v_has_sel then
        v_sel := '{}'::text[];
        if exists (select 1 from public.profile_cosmetics c where c.user_id = p_user_id and c.title is not null) then
          v_sel := array_append(v_sel, 'custom');
        end if;
        if cardinality(v_sel) < 2 then
          v_sel := array_append(v_sel, v_key);
        end if;
        insert into public.player_title_selection (user_id, titles, updated_at)
        values (p_user_id, v_sel, now())
        on conflict (user_id) do update set titles = excluded.titles, updated_at = now();
      elsif cardinality(v_sel) < 2 and not (v_key = any(v_sel)) then
        v_sel := array_append(v_sel, v_key);
        update public.player_title_selection
           set titles = v_sel, updated_at = now()
         where user_id = p_user_id;
      end if;
    end if;
  else
    delete from public.player_achievements pa
     where pa.user_id = p_user_id and pa.achievement_key = v_key;
    update public.player_title_selection t
       set titles = array_remove(t.titles, v_key),
           updated_at = now()
     where t.user_id = p_user_id
       and v_key = any(t.titles);
  end if;

  return jsonb_build_object(
    'ok', true,
    'user_id', p_user_id,
    'key', v_key,
    'granted', v_granted,
    'already_had', v_already,
    'titles', public._user_display_titles(p_user_id),
    'display_titles', (
      select to_jsonb(t.titles) from public.player_title_selection t where t.user_id = p_user_id
    ),
    'owned_titles', public._user_owned_titles(p_user_id)
  );
end;
$$;

revoke all on function public.api_admin_grant_achievement(uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.api_admin_grant_achievement(uuid, text, boolean) to authenticated;
