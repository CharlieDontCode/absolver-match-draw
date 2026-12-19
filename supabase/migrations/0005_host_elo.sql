-- Match Draw · 0005: host-only hidden Elo view
-- Run this in Supabase Dashboard -> SQL Editor after 0004_smart_manual_pairing.sql.

create or replace function public.api_host_get_ratings(p_session_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_sess public.sessions%rowtype;
  v_ratings jsonb := '{}'::jsonb;
  v_played jsonb := '{}'::jsonb;
  v_wins jsonb := '{}'::jsonb;
  v_losses jsonb := '{}'::jsonb;
  v_m record;
  v_seat record;
  v_ra numeric;
  v_rb numeric;
  v_ea numeric;
  v_rating numeric;
  v_p integer;
  v_w integer;
  v_l integer;
  v_out jsonb := '[]'::jsonb;
begin
  if v_uid is null then raise exception 'Not signed in.'; end if;
  select * into v_sess from public.sessions where id = p_session_id;
  if v_sess.id is null then raise exception 'Session not found.'; end if;
  if v_sess.host_id <> v_uid then
    raise exception 'Only the host can view hidden Elo.';
  end if;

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
      v_wins := jsonb_set(v_wins, array[v_m.a_user_id::text],
        to_jsonb(coalesce((v_wins ->> v_m.a_user_id::text)::integer, 0) + 1));
      v_losses := jsonb_set(v_losses, array[v_m.b_user_id::text],
        to_jsonb(coalesce((v_losses ->> v_m.b_user_id::text)::integer, 0) + 1));
    else
      v_ra := v_ra + 24.0 * (0.0 - v_ea);
      v_rb := v_rb + 24.0 * (1.0 - (1.0 - v_ea));
      v_wins := jsonb_set(v_wins, array[v_m.b_user_id::text],
        to_jsonb(coalesce((v_wins ->> v_m.b_user_id::text)::integer, 0) + 1));
      v_losses := jsonb_set(v_losses, array[v_m.a_user_id::text],
        to_jsonb(coalesce((v_losses ->> v_m.a_user_id::text)::integer, 0) + 1));
    end if;
    v_ratings := jsonb_set(v_ratings, array[v_m.a_user_id::text], to_jsonb(round(v_ra, 4)));
    v_ratings := jsonb_set(v_ratings, array[v_m.b_user_id::text], to_jsonb(round(v_rb, 4)));
    v_played := jsonb_set(v_played, array[v_m.a_user_id::text],
      to_jsonb(coalesce((v_played ->> v_m.a_user_id::text)::integer, 0) + 1));
    v_played := jsonb_set(v_played, array[v_m.b_user_id::text],
      to_jsonb(coalesce((v_played ->> v_m.b_user_id::text)::integer, 0) + 1));
  end loop;

  for v_seat in
    select * from public.session_players
     where session_id = p_session_id
       and user_id is not null
       and state in ('pool', 'ready', 'break', 'matched')
     order by joined_at, id
  loop
    v_rating := coalesce((v_ratings ->> v_seat.user_id::text)::numeric, 1000);
    v_p := coalesce((v_played ->> v_seat.user_id::text)::integer, 0);
    v_w := coalesce((v_wins ->> v_seat.user_id::text)::integer, 0);
    v_l := coalesce((v_losses ->> v_seat.user_id::text)::integer, 0);
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'user_id', v_seat.user_id,
      'display_name', v_seat.display_name,
      'rating', round(v_rating),
      'rating_exact', round(v_rating, 2),
      'played', v_p,
      'wins', v_w,
      'losses', v_l
    ));
  end loop;
  return v_out;
end;
$$;

revoke all on function public.api_host_get_ratings(uuid) from public, anon, authenticated;
grant execute on function public.api_host_get_ratings(uuid) to authenticated;
