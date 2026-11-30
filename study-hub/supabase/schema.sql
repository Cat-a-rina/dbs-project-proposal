-- Study-Hub schema: friends list, backing the presence filter in src/app/page.tsx.
-- Run this once in your Supabase project's SQL Editor (dashboard), on the NEW
-- account (the one your .env.local NEXT_PUBLIC_SUPABASE_URL points to).
--
-- Identity note: Clerk ids (e.g. "user_2abc...") are strings, not UUIDs, so
-- every check here reads auth.jwt()->>'sub' directly -- NOT auth.uid(),
-- which assumes a UUID and will silently fail to match Clerk ids.

create table if not exists profiles (
  id text primary key,                 -- Clerk user.id, not a DB-generated id
  username text unique not null,
  created_at timestamptz not null default now()
);

-- One row per direction, so each person's own "who's my friend" query is a
-- plain select with no joins. Adding a friend writes both directions at once
-- via add_friend() below, so both people see each other immediately -- no
-- separate accept/pending step for v1.
create table if not exists friendships (
  user_id text not null references profiles(id) on delete cascade,
  friend_id text not null references profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, friend_id)
);

alter table profiles enable row level security;
alter table friendships enable row level security;

-- Only your own profile and your friends' profiles are readable -- NOT every
-- signed-up stranger's username. add_friend() below runs as SECURITY DEFINER,
-- so looking someone up by username to add them doesn't need a broader
-- select policy than this.
create policy "users can read own and friends profiles"
  on profiles for select
  to authenticated
  using (
    id = auth.jwt()->>'sub'
    or exists (
      select 1 from friendships
      where user_id = auth.jwt()->>'sub' and friend_id = profiles.id
    )
  );

create policy "users can create their own profile"
  on profiles for insert
  to authenticated
  with check (id = auth.jwt()->>'sub');

create policy "users can update their own profile"
  on profiles for update
  to authenticated
  using (id = auth.jwt()->>'sub');

-- You can only ever read your own side of a friendship.
create policy "users can read their own friendships"
  on friendships for select
  to authenticated
  using (user_id = auth.jwt()->>'sub');

-- No insert/update/delete policy on friendships on purpose: a direct insert
-- lets you write a row for someone else's user_id (e.g. to fake being added
-- back), which RLS alone can't prevent without extra bookkeeping. Instead,
-- all writes go through add_friend() below, a SECURITY DEFINER function that
-- always writes both directions as one atomic pair anchored on the caller's
-- own verified identity.
create or replace function add_friend(friend_username text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  me text := auth.jwt()->>'sub';
  friend_id text;
begin
  if me is null then
    raise exception 'not authenticated';
  end if;

  select id into friend_id from profiles where username = friend_username;
  if friend_id is null then
    raise exception 'no user with that username';
  end if;
  if friend_id = me then
    raise exception 'cannot add yourself as a friend';
  end if;

  insert into friendships (user_id, friend_id) values (me, friend_id)
    on conflict do nothing;
  insert into friendships (user_id, friend_id) values (friend_id, me)
    on conflict do nothing;
end;
$$;

grant execute on function add_friend(text) to authenticated;

-- Mutual, like add_friend(): removes both directions atomically, so neither
-- person is left half-friended with the other. The removal itself is silent
-- by design -- the client never shows a "you were removed" message, just
-- lets the entry disappear from the list, so this being mutual doesn't
-- expose who removed whom.
create or replace function remove_friend(friend_username text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  me text := auth.jwt()->>'sub';
  target_id text;
begin
  if me is null then
    raise exception 'not authenticated';
  end if;

  select id into target_id from profiles where username = friend_username;
  if target_id is null then
    raise exception 'no user with that username';
  end if;

  delete from friendships where user_id = me and friend_id = target_id;
  delete from friendships where user_id = target_id and friend_id = me;
end;
$$;

grant execute on function remove_friend(text) to authenticated;

-- ============================================================================
-- Realtime Authorization: this is what actually makes strangers unable to see
-- your live status, as opposed to just hiding them from the UI.
--
-- Each person publishes their presence on their OWN private channel, named
-- "study:<their Clerk user id>". The client must open it with
-- `config: { private: true }` for these policies to apply at all -- a
-- non-private channel ignores RLS entirely. Supabase also requires turning
-- off "Allow public access" in your project's Realtime settings (dashboard),
-- otherwise every channel is treated as public regardless of these policies.
--
-- Do NOT run `alter table realtime.messages enable row level security` --
-- it's already enabled, and re-running it errors with "must be owner" and
-- aborts the rest of this script.
-- ============================================================================

-- Read (receive) presence on a topic: only the topic's own owner, or someone
-- who has that owner as a friend.
create policy "read presence of self or friends"
  on realtime.messages
  for select
  to authenticated
  using (
    realtime.messages.extension = 'presence'
    and (
      split_part(realtime.topic(), ':', 2) = (auth.jwt()->>'sub')
      or exists (
        select 1 from friendships
        where user_id = (auth.jwt()->>'sub')
          and friend_id = split_part(realtime.topic(), ':', 2)
      )
    )
  );

-- Publish (track) presence on a topic: only onto your own topic -- you can
-- never write to a friend's presence channel, only read it.
create policy "publish presence only on own topic"
  on realtime.messages
  for insert
  to authenticated
  with check (
    realtime.messages.extension = 'presence'
    and split_part(realtime.topic(), ':', 2) = (auth.jwt()->>'sub')
  );

-- Lets the client subscribe to live INSERTs and DELETEs on friendships
-- (Postgres Changes), so being added as a friend shows up immediately and
-- being removed disappears immediately -- no page refresh, no polling.
-- This reuses the existing "users can read their own friendships" RLS
-- policy above for both event types -- Postgres Changes only ever delivers
-- rows a subscriber's own RLS policies already let them select.
alter publication supabase_realtime add table friendships;

-- ============================================================================
-- Sessions + streaks: durable study history, deliberately separate from the
-- Presence state above.
--
-- Presence answers "is this person live right now" -- it's ephemeral by
-- design, computed by whichever friend happens to be looking, and needs no
-- backend writes at all. A streak answers a different question -- "did this
-- person study at all yesterday" -- which has to be true or false even if
-- NOBODY was looking when the day ended. That's the dividing line: anything
-- that must stay correct with no observer present belongs here, not in
-- Presence.
-- ============================================================================

create extension if not exists pgcrypto;

create table if not exists sessions (
  id uuid primary key default gen_random_uuid(),
  user_id text not null references profiles(id) on delete cascade,
  topic text,
  -- One continuous study session can cover several tasks -- switching tasks
  -- closes the current row and opens a new one, but carries this SAME id
  -- forward rather than generating a fresh one. A "session" in the log view
  -- is every row sharing a session_group_id; a single-task session is just
  -- the (very common) case of a group with exactly one row in it. Defaults
  -- to a fresh id for a genuinely new session -- the client only ever
  -- overrides this explicitly when switching tasks within an existing one.
  session_group_id uuid not null default gen_random_uuid(),
  started_at timestamptz not null default now(),
  -- Set whenever the user answers a live check-in prompt (the same event
  -- that also re-tracks presence for friends to see) -- NOT an automatic
  -- timer. One user action serves both the live status shown to friends and
  -- this durable liveness signal; there's no separate silent heartbeat. A
  -- session can legitimately run for many hours -- staleness is judged by
  -- "have we heard a check-in recently relative to THIS user's own chosen
  -- interval," never by how long the session has been running.
  last_checkin_at timestamptz not null default now(),
  ended_at timestamptz,
  -- Generated, not written by the client or the maintenance job below --
  -- it's always a deterministic function of the two timestamps on this same
  -- row, so there's no second place a "real" duration could drift from.
  duration_minutes int generated always as (
    case when ended_at is not null
         then greatest(0, round(extract(epoch from (ended_at - started_at)) / 60))::int
    end
  ) stored,
  status text not null default 'active' check (status in ('active', 'ended', 'force_closed'))
);

-- Partial index: the only query this table ever needs to serve quickly is
-- "find active sessions whose last check-in has gone quiet." That stays a
-- tiny, roughly-constant-size sliver no matter how much history accumulates
-- -- this is the assignment5 guardrail ("let Postgres filter, not the app")
-- built directly into the schema, not just promised in a comment. The
-- cleanup sweep below can never degrade into a full-table scan as this table
-- grows.
create index if not exists sessions_active_idx on sessions (last_checkin_at) where status = 'active';

-- Supports the streak query's per-user, one-day-window lookup below (step 2
-- of run_daily_maintenance). Without this, that query has no index to use on
-- a growing table -- user_id is a foreign key, and Postgres does NOT
-- auto-index the referencing side of a foreign key, only the referenced
-- side. Omitting this is exactly the assignment5 shape of mistake: a
-- recurring daily job whose cost quietly grows with accumulated history
-- instead of staying bounded, because nothing lets Postgres narrow the scan.
create index if not exists sessions_user_started_idx on sessions (user_id, started_at);

-- Backstop, not the primary mechanism: the real fix for "reconnecting
-- silently orphans an active row" is the client-side reconciliation in
-- page.tsx (resume an existing active session instead of starting a new
-- one). This constraint just makes it structurally impossible for a user to
-- ever have more than one 'active' row at the same time regardless of how
-- that happens -- a race condition, a bug, or someone hitting the REST API
-- directly. Scoped to user_id only, filtered to active rows -- it has
-- nothing to do with topic, so studying "science" again tomorrow (or even
-- later today, once the first row is no longer active) is completely
-- unaffected.
create unique index if not exists sessions_one_active_per_user on sessions (user_id) where status = 'active';

alter table sessions enable row level security;

create policy "users can read own sessions" on sessions for select to authenticated using (user_id = auth.jwt()->>'sub');

-- Tightened beyond "is this your own row": a plain ownership check lets a
-- user call the REST API directly (bypassing the app's own handleStart) to
-- insert an already-finished, backdated session and inflate their own
-- streak/longest-session stats. The app itself never sets started_at
-- explicitly -- it relies on the column default (now()) -- so this costs
-- the real flow nothing; it only blocks a forged row claiming to have
-- started in the past or future, or claiming to already be 'ended'.
create policy "users can insert own sessions" on sessions for insert to authenticated
  with check (
    user_id = auth.jwt()->>'sub'
    and status = 'active'
    and started_at between now() - interval '1 minute' and now() + interval '1 minute'
  );

create policy "users can update own sessions" on sessions for update to authenticated using (user_id = auth.jwt()->>'sub');

-- Lets each user's own tabs react when one of their sessions gets closed by
-- something else (another tab's Stop, or the daily maintenance job) --
-- without this, a tab that wasn't the one that closed it has no way to learn
-- that and keeps broadcasting "live" indefinitely. This reuses the exact
-- same guarantee as `alter publication ... add table friendships` above:
-- RLS ("users can read own sessions") still gates delivery, so a user only
-- ever receives postgres_changes events for THEIR OWN rows -- this does not
-- reopen the earlier decision to keep friends from reading anyone's raw
-- session history, since nobody but the row's own owner is ever notified.
alter publication supabase_realtime add table sessions;

-- Streak fields live on profiles -- already readable by self + friends via
-- the existing policy above, so no new RLS is needed just to display them.
alter table profiles add column if not exists current_streak int not null default 0;
alter table profiles add column if not exists longest_streak int not null default 0;
alter table profiles add column if not exists last_streak_date date;

-- First of the friend "stat card" numbers from index.html -- denormalized
-- here for the exact same reason streaks are: friends get the one aggregate
-- number via the existing read policy, never raw access to someone else's
-- full sessions history. Unlike a streak, this never resets -- maintained
-- entirely by the greatest(...) in run_daily_maintenance() below, never
-- decreased.
alter table profiles add column if not exists longest_session_minutes int not null default 0;

-- How often THIS user wants to be asked "still here?" -- a product-level
-- choice, not an infrastructure constant. Lives on profiles (not sessions)
-- because it's a standing preference, not something tied to any one session,
-- and friends' clients need to read it to correctly judge live status
-- themselves (the client-derived green/red design from earlier) -- already
-- covered by the existing friend-readable policy on profiles, no new RLS.
-- Bounded so a degenerate value (0, or absurdly large) can't break either
-- the live-status math or the cleanup job below.
alter table profiles add column if not exists check_in_minutes int not null default 30
  check (check_in_minutes between 5 and 180);

-- One daily maintenance pass with two related responsibilities, scoped to
-- the rows each actually needs -- not two independently-scheduled jobs
-- racing over the same table. ("One job, one responsibility" above is about
-- avoiding that race, not about a job only ever doing one thing.)
create or replace function run_daily_maintenance()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  y date := (now() at time zone 'utc')::date - 1; -- "yesterday," UTC
begin
  -- 1) Close sessions whose last check-in has gone quiet (crashed tab, dead
  -- laptop, closed the lid mid-session) -- judged against THIS user's own
  -- chosen check_in_minutes, not one constant for everyone, since that
  -- interval is now user-configurable. A 15-minute grace on top tolerates
  -- one missed/late check-in before concluding the session is actually
  -- gone. Still scoped by status='active' first (rides the partial index
  -- above), then joined to profiles on primary key -- a cheap, indexed join,
  -- not a scan. Judged by last_checkin_at, never by started_at, so a session
  -- that's still genuinely getting checked in on is never touched no matter
  -- how many hours it's been running. ended_at is set to the last confirmed
  -- check-in, not started_at, so a long session that's force-closed still
  -- gets credited its real (if slightly truncated) duration instead of
  -- being zeroed out.
  update sessions s
     set status = 'force_closed',
         ended_at = s.last_checkin_at
    from profiles p
   where s.user_id = p.id
     and s.status = 'active'
     and s.last_checkin_at < now() - ((p.check_in_minutes + 15) * interval '1 minute');

  -- 2) Extend or start a streak for anyone who had a real session yesterday,
  -- and in the same pass, extend their longest-session record if yesterday
  -- beat it. "Longest session" means the longest CONTINUOUS study session --
  -- summed across every task segment sharing a session_group_id, not the
  -- longest individual task row. A session that was "science" for 20 min
  -- then "reading" for 40 min counts as one 60-minute session here, matching
  -- what a human would call "one study session," not two short ones.
  -- The exists(...) and the grouped sum both reuse the exact same one-day
  -- window per user, bounded by the (user_id, started_at) index above -- not
  -- a scan of full session history. Unlike a streak, longest_session_minutes
  -- never resets -- a user who had no session yesterday simply doesn't match
  -- this WHERE clause at all, leaving their all-time record untouched rather
  -- than zeroed.
  update profiles p
     set current_streak   = case when p.last_streak_date = y - 1 then p.current_streak + 1 else 1 end,
         longest_streak    = greatest(p.longest_streak,
                                case when p.last_streak_date = y - 1 then p.current_streak + 1 else 1 end),
         last_streak_date = y,
         longest_session_minutes = greatest(
           p.longest_session_minutes,
           coalesce((
             select max(group_total) from (
               select sum(s.duration_minutes) as group_total
                 from sessions s
                where s.user_id = p.id
                  and s.status in ('ended', 'force_closed')
                  and s.started_at >= y
                  and s.started_at < y + 1
                group by s.session_group_id
             ) totals
           ), 0)
         )
   where p.last_streak_date is distinct from y
     and exists (
       select 1 from sessions s
        where s.user_id = p.id
          and s.status in ('ended', 'force_closed')
          and s.started_at >= y
          and s.started_at < y + 1
     );

  -- 3) Reset anyone who didn't show up yesterday and still has a streak.
  update profiles p
     set current_streak = 0
   where p.current_streak > 0
     and (p.last_streak_date is null or p.last_streak_date < y);
end;
$$;

grant execute on function run_daily_maintenance() to postgres;

-- Scheduled entirely inside Postgres via pg_cron, not a separately-deployed
-- Edge Function -- a deliberate choice, not just the easy one. The
-- assignment5 incident was never fully closed out because nobody could
-- confirm whether a fix living in git had actually been deployed --
-- `supabase functions deploy` is a separate step that's easy to forget. A
-- pg_cron job has no such gap: the schedule and the function it calls both
-- live in this same file, applied by running this SQL once -- there's no
-- second "did it actually ship" step for anyone to wonder about later.
--
-- If this errors with a permissions message, enable the pg_cron extension
-- via the Supabase dashboard (Database -> Extensions) first, then re-run
-- just the two statements below.
create extension if not exists pg_cron with schema extensions;

select cron.schedule(
  'daily-study-maintenance',
  '0 7 * * *', -- once a day -- streaks are a daily-granularity concept, so a daily tick is what the guardrails above mean by "match the interval to how fast the data actually changes"
  $$select run_daily_maintenance();$$
);

-- To check the job is actually running (the guardrail "watch it on day one"
-- from index.html): select * from cron.job_run_details order by start_time desc limit 5;
-- To remove it entirely: select cron.unschedule('daily-study-maintenance');
