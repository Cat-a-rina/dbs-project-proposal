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

-- WITH CHECK matches USING here -- the real fix for this table is the
-- column-level grant below, not this clause. An UPDATE policy with only
-- USING (no WITH CHECK) has Postgres reuse USING for both, which only
-- restricts WHICH ROWS can be touched, not what values they can be
-- updated to -- every column on your own row was writable via a direct
-- REST call, including current_streak/longest_streak/longest_session_minutes
-- (compute_daily_streaks()'s columns, meant to be read-only from the
-- client's side), making your own visible stats directly forgeable. Made
-- explicit here so the intent isn't just "whatever USING happens to do."
create policy "users can update their own profile"
  on profiles for update
  to authenticated
  using (id = auth.jwt()->>'sub')
  with check (id = auth.jwt()->>'sub');

-- The column grant is what actually closes the hole above: RLS can only
-- ever express "which rows," never "which columns" -- only a user's own
-- id, username, check_in_minutes, and timezone are grantable at all now.
-- current_streak, longest_streak, last_streak_date, and
-- longest_session_minutes are deliberately left off this list --
-- compute_daily_streaks() is SECURITY DEFINER and bypasses table grants
-- entirely, so it's unaffected; a direct client UPDATE naming any of
-- those columns is now rejected before RLS is even evaluated. timezone's
-- own validation trigger above still applies to this write path same as
-- any other -- the grant only controls WHICH columns can be named, not
-- what values they're allowed to hold.
--
-- `id` is on this list even though the app never intends to change it --
-- bug found via live testing: page.tsx's profile upsert (.upsert({id,
-- username, timezone})) generates an INSERT ... ON CONFLICT (id) DO
-- UPDATE SET ... that includes EVERY submitted field in the SET clause,
-- including the conflict key itself (id = EXCLUDED.id -- a no-op value,
-- but still a column reference Postgres checks privilege on). Missing it
-- failed the ENTIRE upsert statement, not just an id-specific write --
-- SQL statements are atomic, so the RETURNING clause that was supposed
-- to hand back current_streak never ran either, since the whole
-- statement never completed. Granting UPDATE on id doesn't reopen
-- anything: the WITH CHECK above (id = auth.jwt()->>'sub') means the
-- only value id could ever successfully be set to is the one it already
-- has -- auth.jwt()->>'sub' isn't something a client can forge.
revoke update on profiles from authenticated;
grant update (id, username, check_in_minutes, timezone) on profiles to authenticated;

-- You can only ever read your own side of a friendship.
create policy "users can read their own friendships"
  on friendships for select
  to authenticated
  using (user_id = auth.jwt()->>'sub');

-- No insert/update/delete policy on friendships on purpose: a direct insert
-- lets you write a row for someone else's user_id (e.g. to fake being added
-- back), which RLS alone can't prevent without extra bookkeeping. Instead,
-- all writes go through respond_friend_request() below, a SECURITY DEFINER
-- function that always writes both directions as one atomic pair anchored
-- on the caller's own verified identity.
--
-- add_friend() used to write both directions the instant someone typed a
-- username, with no way for the other person to say no -- DEV_HISTORY.md §6's
-- "Friend-request consent" open question, now answered: replaced by the
-- friend_requests table and the two functions below. Dropped, not left
-- unused, so it stops being a second, inconsistent way to create a
-- friendship were anything to still call it.
drop function if exists add_friend(text);

-- One row per request, not per direction -- unlike friendships, a request
-- genuinely only has one direction until it's accepted.
-- requester_username/recipient_username are denormalized (copied in at
-- insert time) rather than joined from profiles on every read, because
-- profiles' own SELECT policy only allows reading your own row or an
-- existing FRIEND's row -- exactly the relationship that doesn't exist yet
-- between these two people. Widening that policy just to resolve a pending
-- request's name would reopen a narrower version of the same enumeration
-- tradeoff already accepted (and bounded) for search_usernames below;
-- storing the name directly avoids making that tradeoff a second time, and
-- also means a request still reads correctly even if the other person
-- later changes their username.
create table if not exists friend_requests (
  id bigint generated always as identity primary key,
  requester_id text not null references profiles(id) on delete cascade,
  requester_username text not null,
  recipient_id text not null references profiles(id) on delete cascade,
  recipient_username text not null,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'denied')),
  created_at timestamptz not null default now(),
  responded_at timestamptz,
  unique (requester_id, recipient_id)
);

alter table friend_requests enable row level security;

-- Either side of a request can read it -- the requester needs to see their
-- own "pending" card, the recipient needs to see it to approve/deny.
create policy "users can read requests they sent or received"
  on friend_requests for select
  to authenticated
  using (requester_id = auth.jwt()->>'sub' or recipient_id = auth.jwt()->>'sub');

-- No insert/update/delete policy on purpose, same reasoning as friendships
-- above: all writes go through the two SECURITY DEFINER functions below, so
-- "who can create a request" and "who can approve one" each stay enforced
-- in exactly one place, not reconstructed from RLS clauses.

create or replace function send_friend_request(p_username text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  me text := auth.jwt()->>'sub';
  my_username text;
  target_id text;
begin
  if me is null then
    raise exception 'not authenticated';
  end if;

  select username into my_username from profiles where id = me;

  select id into target_id from profiles where username = p_username;
  if target_id is null then
    raise exception 'no user with that username';
  end if;
  if target_id = me then
    raise exception 'cannot add yourself as a friend';
  end if;
  if exists (select 1 from friendships where user_id = me and friend_id = target_id) then
    raise exception 'already friends';
  end if;

  -- Mutual case: they already sent YOU a pending request. Auto-accept
  -- instead of leaving two one-directional pending rows pointed at each
  -- other, which would otherwise need its own UI just to notice and
  -- resolve -- both of you wanting to be friends at the same time isn't a
  -- conflict to surface, it's the request already granted.
  if exists (
    select 1 from friend_requests
     where requester_id = target_id and recipient_id = me and status = 'pending'
  ) then
    update friend_requests
       set status = 'accepted', responded_at = now()
     where requester_id = target_id and recipient_id = me and status = 'pending';
    insert into friendships (user_id, friend_id) values (me, target_id) on conflict do nothing;
    insert into friendships (user_id, friend_id) values (target_id, me) on conflict do nothing;
    return;
  end if;

  insert into friend_requests (requester_id, requester_username, recipient_id, recipient_username)
    values (me, my_username, target_id, p_username)
  on conflict (requester_id, recipient_id) do update
    set status = 'pending',
        created_at = now(),
        responded_at = null,
        requester_username = excluded.requester_username,
        recipient_username = excluded.recipient_username
    where friend_requests.status <> 'pending';
  -- The WHERE on the upsert reopens a previously denied request, or a
  -- previously accepted one whose friendship row was later removed via
  -- remove_friend() -- but re-sending a request that's still genuinely
  -- pending is a no-op (ON CONFLICT fires, the WHERE doesn't match,
  -- nothing changes) instead of silently resetting its timestamp.
end;
$$;

grant execute on function send_friend_request(text) to authenticated;
-- Security review finding: this (and the six other functions below with
-- the same comment) derives identity from auth.jwt() and raises if it's
-- null, so an anon-key-only call was never actually exploitable -- but
-- Postgres still grants EXECUTE to PUBLIC (which includes anon) on every
-- new function by default, same gap credit_streak_today() already closed
-- further up this file. Revoking removes a second line of defense this
-- function was missing, not a first one: the real check stays the
-- identity check inside the function body.
revoke execute on function send_friend_request(text) from public;

create or replace function respond_friend_request(p_request_id bigint, p_approve boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  me text := auth.jwt()->>'sub';
  v_requester_id text;
begin
  if me is null then
    raise exception 'not authenticated';
  end if;

  select requester_id into v_requester_id
    from friend_requests
   where id = p_request_id and recipient_id = me and status = 'pending';

  if v_requester_id is null then
    raise exception 'no pending request found';
  end if;

  if p_approve then
    update friend_requests set status = 'accepted', responded_at = now() where id = p_request_id;
    insert into friendships (user_id, friend_id) values (me, v_requester_id) on conflict do nothing;
    insert into friendships (user_id, friend_id) values (v_requester_id, me) on conflict do nothing;
  else
    update friend_requests set status = 'denied', responded_at = now() where id = p_request_id;
  end if;
end;
$$;

grant execute on function respond_friend_request(bigint, boolean) to authenticated;
-- Same PUBLIC-default-EXECUTE gap as send_friend_request() above.
revoke execute on function respond_friend_request(bigint, boolean) from public;

-- Lets both sides see a request change live -- the recipient seeing a new
-- incoming request the moment it's sent, and the requester seeing their
-- own pending card update the instant it's approved or denied. This is
-- also what drives the "X has accepted your friend request" notification
-- client-side: read straight off this table's own UPDATE event, not a
-- separate notifications table, since (like the rest of this app's
-- Notifications panel -- the check-in reminder works the same way) it's
-- meant as a live, in-the-moment signal, not a persisted inbox you can
-- review after the fact.
alter publication supabase_realtime add table friend_requests;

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
-- Same PUBLIC-default-EXECUTE gap as send_friend_request() above.
revoke execute on function remove_friend(text) from public;

-- Powers the add-friend input's live typeahead -- deliberately exposes
-- more than the existing friends-only SELECT policy on profiles would
-- ever allow on its own, by design: the whole point is letting someone
-- discover a username they don't have a relationship with yet, which is
-- the same reason add_friend()/remove_friend() above are also security
-- definer. A materially stronger version of the username-enumeration gap
-- already documented in DEV_HISTORY.md §7 (a live, per-keystroke dropdown versus
-- one distinguishable error message) -- knowingly accepted for this
-- project's scope (a closed class roster), not something discovered
-- after the fact. Kept as narrow as the feature actually needs: returns
-- ONLY the username column, never id/avatar/streak/anything else from
-- the matched rows, and caps results so it can't be used to page through
-- the entire user table.
create or replace function search_usernames(p_query text)
returns table (username text)
language sql
security definer
set search_path = public
stable
as $$
  select p.username
    from profiles p
   where p.username ilike p_query || '%'
     and p.id <> (auth.jwt()->>'sub')
   order by p.username
   limit 8;
$$;

grant execute on function search_usernames(text) to authenticated;
-- Same PUBLIC-default-EXECUTE gap as send_friend_request() above -- this
-- one doesn't even raise on a null auth.jwt(), it just happens to return
-- zero rows (p.id <> null is never true), which is exactly the kind of
-- implicit, easy-to-break-by-accident protection this revoke is meant to
-- stop relying on.
revoke execute on function search_usernames(text) from public;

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

-- Arena step 4 (DEV_HISTORY.md §4 "Arena"): Broadcast, a third Realtime primitive
-- alongside Presence (ephemeral live status) and Postgres Changes
-- (durable-record sync) -- used here for high-frequency ephemeral events
-- (wander/click/launch position updates) that have no business touching
-- Postgres at all. Reuses the exact same "study:<id>" topic and the exact
-- same self-or-friend authorization shape as the presence policies right
-- above -- a stranger who couldn't see your live status couldn't see
-- your arena position either, same boundary, just a second extension
-- type on the same channel.
create policy "read arena broadcast of self or friends"
  on realtime.messages
  for select
  to authenticated
  using (
    realtime.messages.extension = 'broadcast'
    and (
      split_part(realtime.topic(), ':', 2) = (auth.jwt()->>'sub')
      or exists (
        select 1 from friendships
        where user_id = (auth.jwt()->>'sub')
          and friend_id = split_part(realtime.topic(), ':', 2)
      )
    )
  );

create policy "publish arena broadcast only on own topic"
  on realtime.messages
  for insert
  to authenticated
  with check (
    realtime.messages.extension = 'broadcast'
    and split_part(realtime.topic(), ':', 2) = (auth.jwt()->>'sub')
  );

-- Lets the client subscribe to live INSERTs and DELETEs on friendships
-- (Postgres Changes), so being added as a friend shows up immediately and
-- being removed disappears immediately -- no page refresh, no polling.
-- This reuses the existing "users can read their own friendships" RLS
-- policy above for both event types -- Postgres Changes only ever delivers
-- rows a subscriber's own RLS policies already let them select.
alter publication supabase_realtime add table friendships;

-- Bug found via live testing: a friend's avatar (shape/color/pattern) was
-- only ever fetched once, the instant they first appeared in the friend
-- list, with nothing to notice if they changed it afterward -- one
-- person's catalog-correct bunny avatar kept rendering as a generic
-- placeholder on every friend's screen who'd added them before that pick,
-- forever, with no page refresh able to fix it (the stale snapshot lived
-- in React state, not anything a reload re-derives differently). Adding
-- `profiles` here lets the client subscribe to its own UPDATE events the
-- same way; no new RLS policy needed, since "users can read own and
-- friends profiles" above already governs exactly which rows -- yours and
-- any actual friend's, never a stranger's -- those events can ever
-- deliver.
alter publication supabase_realtime add table profiles;

-- Found via live testing: "LIVE · 4 min" and "Total session: 4 min" were
-- computed as Date.now() (the VIEWER's own device clock) minus a
-- server-set timestamp (started_at/last_checkin_at) -- correct on a
-- device with an accurate clock, but silently wrong on one that
-- doesn't, by however far that clock is off. Same root cause as
-- proxy.ts's documented clockSkewInMs workaround, just surfacing as a
-- wrong number on screen instead of a rejected token. No input, no
-- caller-identity logic, and nothing it returns is remotely sensitive
-- (it's the server's own clock) -- so unlike every other function in
-- this file, there's no reason to revoke the default PUBLIC execute
-- grant here; anyone could already infer the server's rough clock from
-- an HTTP response header on any existing request anyway.
create or replace function server_now()
returns timestamptz
language sql
stable
as $$
  select now();
$$;

grant execute on function server_now() to authenticated;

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

-- Supports the streak query's per-user, one-day-window lookup in
-- compute_daily_streaks() below. Without this, that query has no index to use on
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

-- Same missing-WITH-CHECK gap as profiles above, plus a second one
-- specific to this table: nothing previously stopped a direct REST
-- UPDATE from setting ended_at to any timestamp at all, backdating or
-- postdating it to inflate the generated duration_minutes column (which
-- feeds straight into the friend-visible longest_session_minutes stat).
-- The WITH CHECK here closes that the same way the INSERT policy already
-- bounds started_at: ended_at must be null (an in-progress session,
-- untouched) or within a minute of real time (a genuine stop/switch
-- happening right now) -- never an arbitrary past or future value.
create policy "users can update own sessions" on sessions for update to authenticated
  using (user_id = auth.jwt()->>'sub')
  with check (
    user_id = auth.jwt()->>'sub'
    and (ended_at is null or ended_at between now() - interval '1 minute' and now() + interval '1 minute')
  );

-- Column grant: started_at and topic are deliberately absent. The app
-- never updates either after a row is inserted (handleSwitchTask closes
-- the old row via status/ended_at only and INSERTS a new row for the new
-- topic, rather than updating the old one's topic in place) -- so there's
-- no legitimate client path that needs them writable post-insert at all.
revoke update on sessions from authenticated;
grant update (last_checkin_at, ended_at, status) on sessions to authenticated;

-- Onboarding plan: migrates a Guest's localStorage-only session (page.tsx)
-- into a real row the instant signup completes, so the time they already
-- spent studying as a guest isn't silently lost. The normal INSERT policy's
-- WITH CHECK (started_at within a minute of now()) exists specifically to
-- stop a client from backdating a session to inflate their own stats --
-- that's exactly what this function needs to do on purpose (the guest
-- genuinely started earlier), so it's security definer and bypasses that
-- check deliberately, replacing it with its own explicit, narrower bound
-- below instead of just turning the general policy off for everyone.
create or replace function migrate_guest_session(p_topic text, p_started_at timestamptz, p_ended_at timestamptz)
returns sessions
language plpgsql
security definer
set search_path = public
as $$
declare
  me text := auth.jwt()->>'sub';
  v_row sessions;
begin
  if me is null then
    raise exception 'not authenticated';
  end if;

  -- A guest session realistically runs for minutes to hours, never
  -- days -- this bound exists so a crafted call can't claim an
  -- implausible start far in the past (or future) to fabricate a much
  -- longer "first session" than actually happened. Self-serving-only if
  -- abused (same trust category as editing your own check_in_minutes
  -- already is), not a cross-user risk, but bounded anyway.
  --
  -- The future-side tolerance is 5 minutes, not 1 -- matching proxy.ts's
  -- own documented clockSkewInMs workaround for this same dev machine's
  -- clock being wrong. p_started_at/p_ended_at are generated by
  -- new Date().toISOString() on the CLIENT (there's no server row yet to
  -- timestamp a guest session from), so this bound is the one place in
  -- the schema that still has to trust a client clock at all -- too
  -- narrow a tolerance here fails real, honest signups on exactly this
  -- machine, not just malicious backdating attempts.
  if p_started_at < now() - interval '24 hours' or p_started_at > now() + interval '5 minutes' then
    raise exception 'implausible session start time';
  end if;
  if p_ended_at is not null and (p_ended_at < p_started_at or p_ended_at > now() + interval '5 minutes') then
    raise exception 'implausible session end time';
  end if;

  -- status/session_group_id both use their normal column defaults except
  -- status, which must reflect whether the guest's session was still
  -- running at the moment they signed up -- an 'active' row here means
  -- they land in the signed-in app already live, exactly where they left
  -- off, not interrupted by having to click Start again. Returns the
  -- inserted row (not void) so the client can immediately track
  -- Presence off it when still active, instead of waiting for the
  -- existing reconnect-reconciliation path to notice on some later
  -- event.
  insert into sessions (user_id, topic, started_at, ended_at, status)
  values (me, p_topic, p_started_at, p_ended_at, case when p_ended_at is null then 'active' else 'ended' end)
  returning * into v_row;

  return v_row;
end;
$$;

grant execute on function migrate_guest_session(text, timestamptz, timestamptz) to authenticated;
-- Same PUBLIC-default-EXECUTE gap as send_friend_request() above.
revoke execute on function migrate_guest_session(text, timestamptz, timestamptz) from public;

-- Bug found via live testing: a session stopped by the user stayed
-- 'active' forever, ended_at/duration_minutes both null, with nothing
-- visible telling the user why. Root cause: handleStop/handleSwitchTask
-- (page.tsx) used to send ended_at as a timestamp computed on the
-- CLIENT's own clock -- if that clock disagrees with the server's by more
-- than a minute (this project already has a documented note elsewhere
-- about the dev machine's clock being wrong), the update above's own
-- WITH CHECK (ended_at within a minute of the server's real now()) throws
-- a real RLS violation, which handleStop was silently discarding instead
-- of surfacing, let alone retrying.
--
-- The actual fix is this function: ended_at is computed from the
-- SERVER's now() instead of anything the client sends, so a wrong client
-- clock can never cause this write to fail at all -- not a wider
-- tolerance window on the policy above (which stays exactly as strict as
-- it was, since it's still the right defense against a direct REST call
-- trying to backdate/postdate ended_at). Not security definer: it runs as
-- the calling user, so the existing USING/WITH CHECK and column grant
-- above still apply -- this only changes WHERE ended_at's value comes
-- from, not who's allowed to set it or on which row.
create or replace function end_session_segment(p_session_id uuid)
returns sessions
language plpgsql
as $$
declare
  v_row sessions;
begin
  update sessions
     set status = 'ended',
         ended_at = now()
   where id = p_session_id
     and status = 'active'
     and user_id = (auth.jwt()->>'sub')
  returning * into v_row;
  return v_row;
end;
$$;

grant execute on function end_session_segment(uuid) to authenticated;
-- Same PUBLIC-default-EXECUTE gap as send_friend_request() above -- not
-- security definer, but still worth closing: a direct anon call would
-- just match zero rows (user_id = auth.jwt()->>'sub' is never true for a
-- null jwt), same reasoning as search_usernames() above, not a hole.
revoke execute on function end_session_segment(uuid) from public;

-- Same reasoning as end_session_segment() above, applied to the other
-- client-supplied timestamp this table ever wrote: last_checkin_at had no
-- WITH CHECK bound at all (unlike ended_at), so a direct REST call could
-- have set it arbitrarily far in the future to dodge
-- force_close_stale_sessions() indefinitely. Computing it from the
-- server's now() instead of trusting the client removes that path
-- entirely, the same way it already removed the ended_at clock-skew bug
-- -- no WITH CHECK needed for this column either, since the client no
-- longer supplies the value at all.
create or replace function confirm_checkin(p_session_id uuid)
returns sessions
language plpgsql
as $$
declare
  v_row sessions;
begin
  update sessions
     set last_checkin_at = now()
   where id = p_session_id
     and status = 'active'
     and user_id = (auth.jwt()->>'sub')
  returning * into v_row;
  return v_row;
end;
$$;

grant execute on function confirm_checkin(uuid) to authenticated;
-- Same PUBLIC-default-EXECUTE gap as end_session_segment() above.
revoke execute on function confirm_checkin(uuid) from public;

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
-- entirely by the greatest(...) in compute_daily_streaks() below, never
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

-- IANA timezone name (e.g. "America/Chicago"), captured client-side via
-- Intl.DateTimeFormat().resolvedOptions().timeZone and re-synced on every
-- app open (page.tsx's join-effect upsert) -- so it self-corrects if
-- someone's traveling, with no separate "set your timezone" control
-- needed. Defaults to UTC: the exact behavior compute_daily_streaks()
-- already had before this column existed, so a user who hasn't reloaded
-- the app since this migration ran just keeps the status quo, not
-- something worse, until their next page load writes the real value.
-- Bug found via live testing: a session logged at 7:46 PM US Central
-- (this project's dev timezone, confirmed from git commit offsets) is
-- 1:46 AM UTC the next day -- compute_daily_streaks()'s old pure-UTC day
-- boundary silently filed that under the wrong calendar day entirely,
-- so a real streak-day was missed.
alter table profiles add column if not exists timezone text not null default 'UTC';

-- A free-text column feeding directly into AT TIME ZONE inside a
-- function that processes every profile in one statement means one
-- user's garbage value (a typo, a non-IANA string, anything) would throw
-- partway through that shared UPDATE and roll back everyone else's
-- streak for the day too -- the exact kind of single-user blast radius
-- this schema has otherwise been careful to avoid. Validating here, at
-- the one place data enters the column, keeps compute_daily_streaks()
-- itself simple (by the time a row reaches it, the value is guaranteed
-- usable) instead of needing its own per-row exception handling.
-- Silently falls back to UTC rather than rejecting the write outright --
-- a bad timezone string degrading to "treat this one user as UTC" (the
-- pre-migration status quo for everyone) is a safe failure mode; hard-
-- rejecting the write would instead break the join-effect upsert's
-- unrelated username/id fields over a value nothing else depends on.
create or replace function validate_profile_timezone()
returns trigger
language plpgsql
as $$
begin
  begin
    perform now() at time zone new.timezone;
  exception when others then
    new.timezone := 'UTC';
  end;
  return new;
end;
$$;

drop trigger if exists profiles_validate_timezone on profiles;
create trigger profiles_validate_timezone
  before insert or update of timezone on profiles
  for each row
  execute function validate_profile_timezone();

-- Arena avatar customization -- kept as plain columns on profiles rather
-- than a separate joined table: each user has exactly ONE avatar
-- configuration at a time (a true 1:1 relationship, not a one-to-many
-- inventory), it shares the identical self-or-friends read / self-only
-- write model everything else on this table already uses, and it writes
-- about as often as username/check_in_minutes do -- none of the usual
-- reasons to split a table (a real 1:many relationship, a different
-- security boundary, hot-row write contention, sparse mostly-null data)
-- actually apply here. Defaults match this project's own AVATAR_SHAPES[0]
-- /AVATAR_COLORS[0]/"none" (page.tsx), so an account that's never opened
-- the avatar picker still renders something real for friends instead of
-- nothing. No validation trigger needed the way timezone has one --
-- these are picked from fixed option lists in the UI, not free text, so
-- there's no equivalent "one bad value breaks a shared batch job" risk
-- (nothing reads these columns inside compute_daily_streaks() or any
-- other function that processes multiple rows in one statement).
alter table profiles add column if not exists avatar_shape text not null default 'blob';
alter table profiles add column if not exists avatar_color text not null default '#c9f7d8';
alter table profiles add column if not exists avatar_pattern text not null default 'none';

revoke update on profiles from authenticated;
grant update (id, username, check_in_minutes, timezone, avatar_shape, avatar_color, avatar_pattern) on profiles to authenticated;

-- Two separately-scheduled jobs, not one combined "daily maintenance" pass
-- -- split specifically because the two pieces of work below have
-- genuinely different natural cadences. A session can go stale in as
-- little as 20 minutes (check_in_minutes' 5-minute floor + the 15-minute
-- grace), but a streak is a true once-a-day concept -- a day doesn't
-- happen more than once a day no matter how often you ask. Bundling both
-- into one daily tick (the original design) meant the fast-changing half
-- inherited the slow half's schedule by accident of them sharing a
-- function, not by anyone deciding a 24-hour-stale session was
-- acceptable -- confirmed live: a session left running past a single
-- daily tick sat visibly "LIVE / NO RESPONSE" for most of a day before
-- the next tick finally closed it. Splitting them is what actually makes
-- "match the interval to how fast the data actually changes" (this
-- file's own stated guardrail) apply to BOTH pieces, not just the one
-- (streaks) it happened to already hold true for.
create or replace function force_close_stale_sessions()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Close sessions whose last check-in has gone quiet (crashed tab, dead
  -- laptop, closed the lid mid-session) -- judged against THIS user's own
  -- chosen check_in_minutes, not one constant for everyone, since that
  -- interval is now user-configurable. A 15-minute grace on top tolerates
  -- one missed/late check-in before concluding the session is actually
  -- gone. Still scoped by status='active' first (rides the partial index
  -- above), then joined to profiles on primary key -- a cheap, indexed join,
  -- not a scan. Judged by last_checkin_at, never by started_at, so a session
  -- that's still genuinely getting checked in on is never touched no matter
  -- how many hours it's been running.
  --
  -- ended_at is credited through the check-in DEADLINE (last_checkin_at +
  -- this user's own check_in_minutes), not just the last confirmed
  -- check-in itself. Bug found via live testing: a session that never had
  -- a SINGLE check-in confirmed has last_checkin_at identical to
  -- started_at (its insert-time default), so crediting only up to
  -- last_checkin_at produced a zero-minute session -- the opposite of
  -- this function's own stated intent ("gets credited its real... duration
  -- instead of being zeroed out"). least(now(), ...) is defensive, not
  -- load-bearing: the force-close condition above already guarantees this
  -- sits at least 15 minutes in the past by the time this fires.
  update sessions s
     set status = 'force_closed',
         ended_at = least(now(), s.last_checkin_at + (p.check_in_minutes * interval '1 minute'))
    from profiles p
   where s.user_id = p.id
     and s.status = 'active'
     and s.last_checkin_at < now() - ((p.check_in_minutes + 15) * interval '1 minute');
end;
$$;

grant execute on function force_close_stale_sessions() to postgres;
-- Same PUBLIC-default-EXECUTE gap as credit_streak_today() above, just
-- lower severity here since this function takes no parameter a caller
-- could target -- the only thing a direct call could do is force an
-- off-schedule run of the same sweep cron already runs. Revoking still
-- costs cron nothing: pg_cron jobs run as the role that owns them
-- (postgres here), which always has implicit execute on its own
-- functions regardless of this grant.
revoke execute on function force_close_stale_sessions() from public;

-- Real-time half of streaks: bump current_streak/longest_streak the
-- instant a genuinely new session starts on a new day, instead of making
-- everyone wait for tomorrow's compute_daily_streaks() run below. Bug
-- found via live testing (twice -- the first pass only patched the
-- SYMPTOM client-side, see the "live streak estimate" decision in
-- DEV_HISTORY.md §4, which is why this real fix replaces it instead of sitting
-- alongside it): current_streak/longest_streak previously only advanced
-- once a day, so starting a session on a new day didn't actually change
-- the database until the next morning's batch run. That's harmless when
-- only your own screen reads the number (an optimistic same-day estimate
-- can paper over it), but once a FRIEND's screen reads the same raw
-- column (the trading-card stat row, DEV_HISTORY.md §4), the lag became a real,
-- visible disagreement between two people's screens about the same fact.
--
-- Guarded against task switching: a Switch Task (DEV_HISTORY.md §4) inserts a
-- new sessions row sharing the SAME session_group_id as a row that
-- already exists, and must never be double-counted as a second day of
-- studying -- only a row whose session_group_id has never been seen
-- before (a genuine Start) reaches the streak logic at all.
-- Shared by all three events below that each independently count as real
-- proof of presence on a given day: starting a session, confirming a
-- check-in, or stopping one deliberately (never a force-close -- that's
-- specifically the "went quiet" signal, the opposite of proof of
-- presence, so it must never reach this function). Idempotent per day on
-- purpose: whichever of the three happens FIRST on a given day credits
-- it; anything else that fires later the same day is a safe no-op, not a
-- double-count, and that's deliberate -- a single confirmed check-in
-- right after midnight is enough, even if nothing follows it (e.g. the
-- session goes on to be force-closed hours later). That's not a loophole
-- to close; it's the intended standard, consistent with how simply
-- starting a session has always been enough to credit a day, with no
-- minimum-engagement threshold anywhere else in this schema either.
create or replace function credit_streak_today(p_user_id text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_timezone text;
  v_last_streak_date date;
  v_current_streak int;
  v_today date;
  v_new_streak int;
begin
  select timezone, last_streak_date, current_streak
    into v_timezone, v_last_streak_date, v_current_streak
    from profiles
   where id = p_user_id;

  v_today := (now() at time zone v_timezone)::date;

  if v_last_streak_date = v_today then
    return;
  end if;

  v_new_streak := case when v_last_streak_date = v_today - 1 then v_current_streak + 1 else 1 end;

  update profiles
     set current_streak = v_new_streak,
         longest_streak = greatest(longest_streak, v_new_streak),
         last_streak_date = v_today
   where id = p_user_id;
end;
$$;

-- Postgres grants EXECUTE on every new function to PUBLIC by default --
-- unlike end_session_segment() above, this function trusts p_user_id
-- with no internal ownership check (it's only ever meant to be called
-- from inside the trigger functions below, which already derive it from
-- an RLS-gated row), so leaving the default PUBLIC grant in place would
-- let any authenticated user call this directly with an arbitrary id and
-- inflate a stranger's streak. Revoking does not break the legitimate
-- callers: they're security definer, so calling this while already
-- running as this function's owner works regardless of PUBLIC's grant.
revoke execute on function credit_streak_today(text) from public;

-- Event 1: a genuinely new session starting (not a Switch Task
-- continuation -- same guard as before).
create or replace function bump_streak_on_session_start()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (
    select 1 from sessions
     where session_group_id = new.session_group_id
       and user_id = new.user_id
       and id <> new.id
  ) then
    return new;
  end if;

  perform credit_streak_today(new.user_id);
  return new;
end;
$$;

drop trigger if exists sessions_bump_streak on sessions;
create trigger sessions_bump_streak
  after insert on sessions
  for each row
  execute function bump_streak_on_session_start();

-- Event 2: a confirmed check-in -- handles a session that spans midnight
-- (e.g. 11pm-1am) by crediting the new day the moment a check-in
-- actually lands on it, rather than waiting for the session to start a
-- NEW day's row (it never will -- it's one continuous session).
create or replace function credit_streak_on_checkin()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform credit_streak_today(new.user_id);
  return new;
end;
$$;

drop trigger if exists sessions_credit_streak_on_checkin on sessions;
create trigger sessions_credit_streak_on_checkin
  after update of last_checkin_at on sessions
  for each row
  when (new.last_checkin_at is distinct from old.last_checkin_at)
  execute function credit_streak_on_checkin();

-- Event 3: a deliberate Stop (status = 'ended') that itself crosses into
-- a new day without any check-in having landed on it yet (a long
-- check_in_minutes interval could mean zero check-ins happen between
-- 11pm and a 1am Stop). Explicitly excludes 'force_closed' -- that
-- status means the opposite of proof of presence (no response), so it
-- must never credit a day on its own.
create or replace function credit_streak_on_session_end()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'ended' and new.ended_at is distinct from old.ended_at then
    perform credit_streak_today(new.user_id);
  end if;
  return new;
end;
$$;

drop trigger if exists sessions_credit_streak_on_end on sessions;
create trigger sessions_credit_streak_on_end
  after update of ended_at, status on sessions
  for each row
  execute function credit_streak_on_session_end();

-- Batch half of streaks -- what's LEFT once the three real-time triggers
-- above (session start, check-in, genuine stop) handle crediting a day
-- the moment there's actual proof of presence on it, including a session
-- that spans midnight. Renamed from run_daily_maintenance() now that it
-- genuinely only does the daily part, instead of a name that was only
-- half-true once split (see force_close_stale_sessions() above for that
-- split's own history).
--
-- Still does two things no trigger can:
--   1. Resets current_streak to 0 for anyone who went a full day with no
--      session at all -- there's no row being inserted to hang a trigger
--      off of when someone simply doesn't show up, so this has to stay a
--      scheduled sweep.
--   2. Updates longest_session_minutes once a day from yesterday's
--      completed sessions -- deliberately its OWN update statement, not
--      folded into the streak one below, so it keeps running every day
--      regardless of whether the triggers above already advanced
--      last_streak_date (if it's folded in, the WHERE clause that used to
--      gate the streak increment would silently skip this too).
--
-- The streak-increment update below is now only a SAFETY NET, kept
-- idempotent on purpose: it re-checks the exact same "did they study
-- yesterday" condition the triggers already act on, so it correctly
-- no-ops for anyone already caught (last_streak_date already equals
-- yesterday) and only does real work if all three somehow didn't fire for
-- a given session. Deliberately NOT widened to the same started-before/
-- ended-after "overlaps yesterday" check the real-time triggers use for
-- crossing midnight -- this still only looks at started_at, same as
-- before. Widening it would also have to re-exclude force_closed sessions
-- from the cross-midnight case specifically (a force-close is "went
-- quiet," never proof of presence on the day it happens to land on,
-- unlike a genuine 'ended' stop) to stay consistent with the triggers'
-- own rule, which is exactly the kind of subtle rule this safety net is
-- meant to fall back on simply, not re-derive.
--
-- Per-user timezone-aware day boundaries, not one global UTC "yesterday."
-- Bug found via live testing: a session logged at 7:46 PM US Central is
-- 1:46 AM UTC the FOLLOWING day -- a pure-UTC "yesterday" window silently
-- filed real evening study time under the wrong calendar day for anyone
-- west of UTC, which in practice meant most real usage. The Timeline
-- never had this problem (it groups by the browser's own local day via
-- localDateKey) -- this is the same bug, just on the server, where
-- there's no implicit "local" without a stored timezone to anchor to.
create or replace function compute_daily_streaks()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  -- "Longest session" means the longest CONTINUOUS study session -- summed
  -- across every task segment sharing a session_group_id, not the longest
  -- individual task row. A session that was "science" for 20 min then
  -- "reading" for 40 min counts as one 60-minute session here, matching
  -- what a human would call "one study session," not two short ones.
  --
  -- `y` (below) is each profile's own local "yesterday" as a plain date;
  -- turning that back into the correct timestamptz range for comparing
  -- against started_at needs one more step than the old global version
  -- did -- casting a bare date to timestamptz implicitly uses the
  -- DATABASE's own timezone setting, not this user's, so y::timestamp AT
  -- TIME ZONE p.timezone (reinterpreting that local midnight AS BEING in
  -- their zone) is what actually produces the right absolute instant.
  -- Still bounded by the (user_id, started_at) index above -- not a scan
  -- of full session history, same as before. Unlike a streak,
  -- longest_session_minutes never resets -- a user who had no session
  -- yesterday simply doesn't match this WHERE clause at all, leaving
  -- their all-time record untouched rather than zeroed.
  update profiles p
     set longest_session_minutes = greatest(
           p.longest_session_minutes,
           coalesce((
             select max(group_total) from (
               select sum(s.duration_minutes) as group_total
                 from sessions s
                where s.user_id = p.id
                  and s.status in ('ended', 'force_closed')
                  and s.started_at >= (y.yesterday::timestamp at time zone p.timezone)
                  and s.started_at < ((y.yesterday + 1)::timestamp at time zone p.timezone)
                group by s.session_group_id
             ) totals
           ), 0)
         )
    from (select id, (now() at time zone timezone)::date - 1 as yesterday from profiles) y
   where p.id = y.id
     and exists (
       select 1 from sessions s
        where s.user_id = p.id
          and s.status in ('ended', 'force_closed')
          and s.started_at >= (y.yesterday::timestamp at time zone p.timezone)
          and s.started_at < ((y.yesterday + 1)::timestamp at time zone p.timezone)
     );

  -- Safety-net streak increment -- see the comment above the function for
  -- why this is expected to be a no-op for anyone the trigger already
  -- credited today.
  update profiles p
     set current_streak   = case when p.last_streak_date = y.yesterday - 1 then p.current_streak + 1 else 1 end,
         longest_streak    = greatest(p.longest_streak,
                                case when p.last_streak_date = y.yesterday - 1 then p.current_streak + 1 else 1 end),
         last_streak_date = y.yesterday
    from (select id, (now() at time zone timezone)::date - 1 as yesterday from profiles) y
   where p.id = y.id
     -- Bug found via live testing: "distinct from" only checks
     -- not-equal, not behind. If the real-time trigger already advanced
     -- last_streak_date PAST yesterday (credited today or later, before
     -- this batch got a chance to run), that still counted as "distinct"
     -- and this safety net reprocessed it anyway -- comparing an
     -- already-current value against yesterday-1 and resetting a real
     -- streak back down to 1, dragging last_streak_date backward with
     -- it. Only ever act when genuinely BEHIND yesterday, never caught
     -- up or ahead of it.
     and (p.last_streak_date is null or p.last_streak_date < y.yesterday)
     and exists (
       select 1 from sessions s
        where s.user_id = p.id
          and s.status in ('ended', 'force_closed')
          and s.started_at >= (y.yesterday::timestamp at time zone p.timezone)
          and s.started_at < ((y.yesterday + 1)::timestamp at time zone p.timezone)
     );

  -- Reset anyone who didn't show up yesterday (their own timezone) and
  -- still has a streak.
  update profiles p
     set current_streak = 0
   where p.current_streak > 0
     and (
       p.last_streak_date is null
       or p.last_streak_date < (now() at time zone p.timezone)::date - 1
     );
end;
$$;

grant execute on function compute_daily_streaks() to postgres;
-- Same reasoning as force_close_stale_sessions() above -- no exploitable
-- parameter, but no reason to leave it directly callable either.
revoke execute on function compute_daily_streaks() from public;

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
-- just the statements below.
create extension if not exists pg_cron with schema extensions;

-- Fast-reacting cleanup -- every 15 minutes, matched to how quickly a
-- session can actually go stale (as little as 20 minutes at the
-- check_in_minutes floor), not to the streak job's once-a-day cadence.
select cron.schedule(
  'force-close-stale-sessions',
  '*/15 * * * *',
  $$select force_close_stale_sessions();$$
);

-- Slow batch pass -- once a day, matched to the fact that a streak is a
-- once-a-day concept no matter how often you ask.
select cron.schedule(
  'compute-daily-streaks',
  '0 7 * * *',
  $$select compute_daily_streaks();$$
);

-- To check either job is actually running (the guardrail "watch it on day
-- one" from index.html): select * from cron.job_run_details order by start_time desc limit 10;
-- To remove one entirely: select cron.unschedule('force-close-stale-sessions');
-- (or 'compute-daily-streaks')
