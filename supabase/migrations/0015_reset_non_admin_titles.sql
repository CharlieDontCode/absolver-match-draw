-- 0015_reset_non_admin_titles.sql
-- One-off reset for the achievements/titles update:
--   * remove every achievement claim, title display selection and custom title
--     from non-admin users so the new title system starts from a clean slate;
--   * keep titles for admins (admin_users or a handle in admin_handles matching
--     their linked Discord username);
--   * keep avatar skins/frames and room-stay / message history untouched.

delete from public.player_achievements pa
 where not public._is_admin_user(pa.user_id);

delete from public.player_title_selection ts
 where not public._is_admin_user(ts.user_id);

update public.profile_cosmetics pc
   set title = null,
       title_style = 'founder',
       updated_at = now(),
       updated_by = null
 where not public._is_admin_user(pc.user_id)
   and (pc.title is not null or pc.title_style <> 'founder');
