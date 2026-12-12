-- OneShot 75 - remembering what the strip flagged
--
-- The Outlook strip scores the last 30 mails and says "2 of the last 30 look
-- like they need a job". Until now that list lived only in the open tab: it was
-- worked out again on every scan and kept nowhere. So the strip could not tell
-- a mail it flagged this minute from one it has been offering since Monday and
-- that nobody acted on, and every look showed the whole pile again - thirty to
-- review when two of them needed anything. And nothing else (another machine, a
-- colleague, KEL) could see the list at all.
--
-- This file keeps each flagged thread once, with where it stands:
--
--   new         flagged since anybody last looked; the strip offers it
--   to_review   flagged a while ago and nobody acted on it. NOT offered again
--               on every look: it waits for the daily "you didn't get to these"
--               prompt, or for KEL's morning brief
--   later       parked until a date (a reminder exists for it)
--   handled     a job or quote was made from it - by the strip, by intake, or
--               by KEL - and handled_ref says which
--   dismissed   "Not this one". Never offered again, on any machine
--
-- Nothing falls off without a person deciding: a flag only reaches handled or
-- dismissed because somebody (or KEL, on somebody's yes) did something.
--
-- The rule for new -> to_review is in ONE place, flags_settle(), and is time,
-- not "the tab closed": a flag left alone for an hour moves on. That is the
-- strip's own hourly look, and it is the same answer whether the tab was open,
-- closed, or never opened at all.
--
-- Safe to run more than once.

begin;

create table if not exists public.mail_flags (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references public.tenants on delete cascade,
  external_id   text not null,          -- Outlook's conversation id (data-convid), as in messages.external_id
  channel       text not null default 'email' check (channel in ('email', 'whatsapp')),
  subject       text,
  sender        text,
  received_at   timestamptz,
  preview       text,                   -- what the strip could read: the full thread if it was opened, else Outlook's preview
  full_body     boolean not null default false,
  score         integer,
  why           text[] not null default '{}',
  state         text not null default 'new'
                check (state in ('new', 'to_review', 'later', 'handled', 'dismissed')),
  first_seen_at timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  state_at      timestamptz not null default now(),
  state_by      uuid,                   -- who moved it; null = OneShot itself (time, or a job found)
  handled_ref   text,                   -- JOB-2026-0123, a quote number, or "KEL SEC9Q-12"
  handled_by    text check (handled_by in ('strip', 'intake', 'kel', 'app')),
  unique (tenant_id, external_id)
);

comment on table public.mail_flags is
  'Threads the Outlook strip flagged as looking like work, kept once each with where they stand (new / to_review / later / handled / dismissed). Read by the strip and by KEL.';

create index if not exists mail_flags_open_idx
  on public.mail_flags (tenant_id, state, first_seen_at desc)
  where state in ('new', 'to_review', 'later');

alter table public.mail_flags enable row level security;

drop policy if exists mail_flags_rw on public.mail_flags;
create policy mail_flags_rw on public.mail_flags
  for all
  using (tenant_id = public.my_tenant())
  with check (tenant_id = public.my_tenant());

-- ---------------------------------------------------------------------------
-- Where things stand, worked out from what OneShot already knows
-- ---------------------------------------------------------------------------
-- Run before every answer, so the strip, the app and KEL all see the same
-- states without any of them having to remember to move anything:
--
--   - a job made from the thread (by the strip, or by forwarding it to intake)
--     -> handled, with its job ref
--   - a live reminder on the thread                       -> later
--   - a later whose reminder has passed or been dealt with -> to_review
--   - new for more than an hour                           -> to_review
--
-- security invoker: only ever touches the caller's own workspace.

create or replace function public.flags_settle()
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  t uuid := public.my_tenant();
begin
  if t is null then return; end if;

  update public.mail_flags f
     set state = 'handled', state_at = now(), state_by = null,
         handled_ref = j.job_ref, handled_by = coalesce(f.handled_by, 'intake')
    from (select m.external_id, min(j.ref) as job_ref
            from public.messages m
            join public.jobs j on j.source_message_id = m.id
           where m.tenant_id = t and m.external_id is not null
           group by m.external_id) j
   where f.tenant_id = t and f.external_id = j.external_id
     and f.state in ('new', 'to_review', 'later');

  update public.mail_flags f
     set state = 'later', state_at = now(), state_by = null
   where f.tenant_id = t and f.state in ('new', 'to_review')
     and exists (select 1 from public.job_reminders r
                  where r.tenant_id = t and r.external_id = f.external_id
                    and r.acked_at is null and r.due_at > now());

  update public.mail_flags f
     set state = 'to_review', state_at = now(), state_by = null
   where f.tenant_id = t and f.state = 'later'
     and not exists (select 1 from public.job_reminders r
                      where r.tenant_id = t and r.external_id = f.external_id
                        and r.acked_at is null and r.due_at > now());

  update public.mail_flags f
     set state = 'to_review', state_at = now(), state_by = null
   where f.tenant_id = t and f.state = 'new'
     and f.first_seen_at < now() - interval '1 hour';
end $$;

-- ---------------------------------------------------------------------------
-- The strip's look: "these are what I flagged just now - where do they stand?"
-- ---------------------------------------------------------------------------
-- Adds threads it has never seen as new, refreshes what it knows about ones it
-- has (a thread opened since gets its full text), and never moves a state -
-- that is flags_settle's job. Returns the state of every thread it was given.
--
-- p_items: [{external_id, subject, sender, received_at, preview, full_body, score, why[]}]

create or replace function public.flags_sync(p_items jsonb)
returns table (external_id text, state text, handled_ref text, first_seen_at timestamptz)
language plpgsql
security invoker
set search_path = public
as $$
declare
  t uuid := public.my_tenant();
  it jsonb;
  ids text[] := '{}';
begin
  if t is null then raise exception 'Sign in to OneShot first.'; end if;
  for it in select * from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) limit 100 loop
    continue when coalesce(it->>'external_id', '') = '';
    ids := ids || left(it->>'external_id', 400);
    insert into public.mail_flags as f
           (tenant_id, external_id, channel, subject, sender, received_at, preview, full_body, score, why)
    values (t, left(it->>'external_id', 400),
            case when it->>'channel' = 'whatsapp' then 'whatsapp' else 'email' end,
            left(it->>'subject', 500), left(it->>'sender', 300),
            nullif(it->>'received_at', '')::timestamptz,
            left(it->>'preview', 8000), coalesce((it->>'full_body')::boolean, false),
            nullif(it->>'score', '')::integer,
            coalesce(array(select jsonb_array_elements_text(it->'why')), '{}'))
    on conflict on constraint mail_flags_tenant_id_external_id_key do update
       set last_seen_at = now(),
           subject      = coalesce(excluded.subject, f.subject),
           sender       = coalesce(excluded.sender, f.sender),
           received_at  = coalesce(excluded.received_at, f.received_at),
           -- Keep the fuller reading: a thread opened once carries its whole text,
           -- and a later look that only has the preview must not throw it away.
           preview      = case when excluded.full_body or not f.full_body
                               then coalesce(excluded.preview, f.preview) else f.preview end,
           full_body    = f.full_body or excluded.full_body,
           score        = coalesce(excluded.score, f.score),
           why          = case when cardinality(excluded.why) > 0 then excluded.why else f.why end;
  end loop;

  perform public.flags_settle();

  return query
    select f.external_id, f.state, f.handled_ref, f.first_seen_at
      from public.mail_flags f
     where f.tenant_id = t and f.external_id = any(ids);
end $$;

-- ---------------------------------------------------------------------------
-- A person (or KEL, on a person's yes) deciding about one or more threads
-- ---------------------------------------------------------------------------
-- "Not this one" -> dismissed. "Review now" -> new. A job or quote made ->
-- handled with its ref. "Dismiss all" -> dismissed, for the whole review pile.

create or replace function public.flags_set(p_ids text[], p_state text,
                                            p_ref text default null, p_by text default 'strip')
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare
  t uuid := public.my_tenant();
  n integer;
begin
  if t is null then raise exception 'Sign in to OneShot first.'; end if;
  if p_state not in ('new', 'to_review', 'later', 'handled', 'dismissed') then
    raise exception 'Unknown state "%".', p_state;
  end if;
  if p_state = 'handled' and coalesce(p_ref, '') = '' then
    raise exception 'Say what it was handled with (a job, quote or KEL reference).';
  end if;
  if p_by is not null and p_by not in ('strip', 'intake', 'kel', 'app') then
    raise exception 'Unknown source "%".', p_by;
  end if;
  update public.mail_flags f
     set state = p_state, state_at = now(), state_by = auth.uid(),
         handled_ref = case when p_state = 'handled' then left(p_ref, 120) else f.handled_ref end,
         handled_by  = case when p_state = 'handled' then p_by else f.handled_by end,
         -- Back to new means "look at it again now": its hour starts again too.
         first_seen_at = case when p_state = 'new' then now() else f.first_seen_at end
   where f.tenant_id = t and f.external_id = any(p_ids);
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------------------------------------------------------------------------
-- The list, for the app and for KEL
-- ---------------------------------------------------------------------------
-- Everything still open (new, to_review, later), plus anything that changed
-- since p_since, newest first. KEL's wake-ups ask "what changed since I last
-- looked", which is p_since.

create or replace function public.flags_list(p_since timestamptz default null)
returns setof public.mail_flags
language plpgsql
security invoker
set search_path = public
as $$
begin
  perform public.flags_settle();
  return query
    select * from public.mail_flags f
     where f.tenant_id = public.my_tenant()
       and (f.state in ('new', 'to_review', 'later')
            or (p_since is not null and f.state_at >= p_since))
     order by f.first_seen_at desc
     limit 200;
end $$;

revoke all on function public.flags_settle() from public;
revoke all on function public.flags_sync(jsonb) from public;
revoke all on function public.flags_set(text[], text, text, text) from public;
revoke all on function public.flags_list(timestamptz) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'grant execute on function public.flags_settle() to authenticated';
    execute 'grant execute on function public.flags_sync(jsonb) to authenticated';
    execute 'grant execute on function public.flags_set(text[], text, text, text) to authenticated';
    execute 'grant execute on function public.flags_list(timestamptz) to authenticated';
    execute 'grant select, insert, update on public.mail_flags to authenticated';
  end if;
end $$;

commit;
