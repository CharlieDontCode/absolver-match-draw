-- Match Draw · 0003: lobby chat
-- Run this in Supabase Dashboard -> SQL Editor after 0002_names_and_host_results.sql.

create table if not exists public.session_messages (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  display_name text not null check (char_length(display_name) between 1 and 24),
  body text not null check (char_length(body) between 1 and 400),
  created_at timestamptz not null default now()
);
create index if not exists session_messages_session_idx
  on public.session_messages(session_id, created_at);

alter table public.session_messages enable row level security;

drop policy if exists session_messages_select_member on public.session_messages;
create policy session_messages_select_member on public.session_messages
  for select to authenticated
  using (public._is_session_member(session_id));

revoke all on table public.session_messages from public, anon, authenticated;
grant select on table public.session_messages to authenticated;

create or replace function public.api_send_message(p_session_id uuid, p_body text)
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
  v_body text;
  v_msg public.session_messages%rowtype;
begin
  if v_uid is null then
    raise exception 'Not signed in.';
  end if;
  v_body := btrim(coalesce(p_body, ''));
  if char_length(v_body) < 1 then
    raise exception 'Message cannot be empty.';
  end if;
  if char_length(v_body) > 400 then
    raise exception 'Message must be 400 characters or fewer.';
  end if;
  if v_body ~ '[[:cntrl:]]' then
    raise exception 'Message cannot contain line breaks or control characters.';
  end if;
  select * into v_sess from public.sessions where id = p_session_id;
  if v_sess.id is null then
    raise exception 'Session not found.';
  end if;
  if v_sess.status <> 'live' then
    raise exception 'Session has ended.';
  end if;
  select * into v_seat from public.session_players
   where session_id = p_session_id and user_id = v_uid
     and state in ('pool', 'ready', 'break', 'matched')
   limit 1;
  if v_seat.id is null then
    raise exception 'Only seated players in this lobby can chat.';
  end if;
  insert into public.session_messages (session_id, user_id, display_name, body)
  values (p_session_id, v_uid, v_seat.display_name, v_body)
  returning * into v_msg;
  return jsonb_build_object(
    'id', v_msg.id,
    'session_id', v_msg.session_id,
    'user_id', v_msg.user_id,
    'display_name', v_msg.display_name,
    'body', v_msg.body,
    'created_at', v_msg.created_at
  );
end;
$$;

revoke all on function public.api_send_message(uuid, text) from public, anon, authenticated;
grant execute on function public.api_send_message(uuid, text) to authenticated;

alter table public.session_messages replica identity full;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'session_messages'
    ) then
      alter publication supabase_realtime add table public.session_messages;
    end if;
  end if;
end;
$$;
