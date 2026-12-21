-- 0019_fix_frame_levenshtein.sql
-- Hotfix for 0018: array_fill() takes (anyelement, integer[]) or
-- (anyelement, integer[], integer[]); the earlier 3-argument scalar call
-- raised "function array_fill(integer, integer[], integer) does not exist"
-- whenever a frame achievement was evaluated in chat, which the client
-- misread as a missing migration.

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
  prev := array_fill(0, array[n + 1]);
  for j in 0..n loop
    prev[j + 1] := j;
  end loop;
  for i in 1..m loop
    cur := array_fill(0, array[n + 1]);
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

revoke all on function public._text_levenshtein(text, text) from public, anon, authenticated;
