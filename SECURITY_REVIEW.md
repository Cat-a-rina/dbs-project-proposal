# Study-Hub security review

Date: 2026-12-01. Scope: everything under `study-hub/` — schema (`supabase/schema.sql`), app code (`src/`), middleware (`src/proxy.ts`), config (`.env*`, `.claude/settings.json`, `package.json`). Findings are ranked most serious first. Each one includes where it lives and a concrete way to verify the fix actually worked, not just that the code changed.

---

## Findings

### 1. ✅ RESOLVED — [HIGH] Realtime's "Allow public access" project setting can't be verified from the repo — and if it's on, every privacy policy below is void

> **Resolved 2026-12-01.** The "Allow public access" toggle has been turned off in the Supabase dashboard (Realtime → Settings). The functional verification steps below (two non-friend test accounts, confirming a stranger's channel subscription is rejected while a friend's still works) are still worth running once, since the dashboard toggle itself was the only thing unconfirmed from the repo — the toggle change isn't something this review can re-check from code alone.

**Where:** `study-hub/supabase/schema.sql`, the `Realtime Authorization` section (comment above `create policy "read presence of self or friends"`). This policy, and its three siblings (`publish presence only on own topic`, `read/publish arena broadcast`), only apply at all if the Supabase project's Realtime settings have **"Allow public access" turned off**. That toggle lives in the Supabase dashboard, not in any file this review can read.

**Why it matters:** if it's still on (the Supabase default), every one of those four RLS policies is dead code — any client, including one with only the public anon key and no Clerk session at all, can subscribe to or publish on *any* channel by name, including a stranger's `study:<their-id>` presence/arena channel. That's the entire privacy promise of this app (friends-only live status, friends-only Arena visibility) bypassed in one step, with the schema itself giving no indication anything is wrong.

**How to check the fix:**
1. In the Supabase dashboard: Project Settings → Realtime → confirm "Allow public access" is **off**.
2. Functionally verify with two real test accounts that are *not* friends with each other. From account B's browser console (or a short script), try: `supabase.channel('study:<account-A-user-id>', { config: { private: true } }).subscribe()`. Confirm the subscription either fails to authorize or never receives account A's presence `sync` payload.
3. Then repeat the same test with two accounts that *are* friends, and confirm the subscription succeeds and events do arrive — so the fix didn't overcorrect into blocking legitimate access.

---

### 2. ✅ RESOLVED — [MEDIUM] Several `security definer` functions still carry Postgres's default PUBLIC execute grant

> **Resolved 2026-12-01.** `schema.sql` has the explicit `revoke execute ... from public;` right after each of the seven functions' own `grant ... to authenticated;` line, **and the revoke statements have been run against the live Supabase project** — confirmed by the user. Both halves of the fix (code + actually-applied-to-the-database) are done.

**Where:** `schema.sql` — `send_friend_request`, `respond_friend_request`, `remove_friend`, `search_usernames`, `migrate_guest_session`, `end_session_segment`, `confirm_checkin`. Each has a `grant execute ... to authenticated` line but no matching `revoke execute ... from public`. Three other functions in the same file (`credit_streak_today`, `force_close_stale_sessions`, `compute_daily_streaks`) already have the revoke, with a comment explaining why — the practice exists in this codebase, it just wasn't applied everywhere.

**Why it matters:** Postgres grants `EXECUTE` on every new function to `PUBLIC` by default, which includes `anon`, not just `authenticated`. None of the functions above are actually exploitable today — each either derives identity from `auth.jwt()->>'sub'` and raises an exception when it's null (the case for an unauthenticated/anon caller), or scopes its own `WHERE`/`UPDATE` clause to the caller's verified id — so this isn't a live hole right now. It's a consistency gap: the next time one of these functions is edited, whoever touches it may reasonably assume "this is already locked down the way the others are," and it isn't.

**How to check the fix:**
```sql
revoke execute on function send_friend_request(text) from public;
revoke execute on function respond_friend_request(bigint, boolean) from public;
revoke execute on function remove_friend(text) from public;
revoke execute on function search_usernames(text) from public;
revoke execute on function migrate_guest_session(text, timestamptz, timestamptz) from public;
revoke execute on function end_session_segment(uuid) from public;
revoke execute on function confirm_checkin(uuid) from public;
```
Verify with `select has_function_privilege('anon', 'public.search_usernames(text)', 'execute');` for each function — should return `false` after the revoke. Then sign in as a real test account and confirm every affected feature (add-friend typeahead, sending/approving/denying a request, unfriending, check-in, stop, guest migration) still works — the `to authenticated` grant is untouched, so none of this should change for a signed-in user.

---

### 3. ✅ RESOLVED — [MEDIUM] Widened JWT clock-skew tolerance (`clockSkewInMs: 5 * 60 * 1000`)

> **Resolved 2026-12-01.** `proxy.ts` now gates the widened tolerance behind `process.env.NODE_ENV === "production" ? undefined : 5 * 60 * 1000` — local dev keeps the workaround (`next dev` sets `NODE_ENV=development`), a deployed production build gets Clerk's own tight default back automatically (`next start`/a real host sets `NODE_ENV=production`), with nothing to remember to revert by hand at deploy time. Still worth doing the verification step below once, on the actual deployed host, since this is environment-dependent behavior that can't be fully confirmed from a local dev run alone.

**Where:** `study-hub/src/proxy.ts`. The comment is explicit that this exists to work around the dev machine's own clock being wrong, not as a deliberate production security posture.

**Why it matters:** this widens the window during which an expired (or, in a worse scenario, replayed) session token is still accepted, from Clerk's default few seconds to five minutes. Reasonable for local dev on a machine with a known bad clock; a real decision needs to be made about whether this ships as-is.

**How to check the fix:** either fix the machine's clock and remove the override (reverting to Clerk's default tolerance), or gate it so it only applies outside production: `{ clockSkewInMs: process.env.NODE_ENV === "production" ? undefined : 5 * 60 * 1000 }`. Verify by issuing a token, waiting past the *old* default tolerance window, and confirming a request with that token is now rejected in a production-mode build, while local dev still works.

---

### 4. [MEDIUM] Username enumeration via the add-friend typeahead

**Where:** `schema.sql`, `search_usernames(p_query text)`. Already identified and documented in DEV_HISTORY.md (§7) as a knowingly accepted tradeoff for a closed class roster — repeated here because the review was asked to list *all* security problems found, not only new ones.

**Why it matters:** any signed-in user can discover every registered username, letter by letter, through the live dropdown — a materially stronger version of the generic "add_friend fails distinguishably" enumeration gap. Scoped tightly already (username column only, 8-row cap, debounced), but still a real information leak once this app leaves a closed, trusted roster.

**How to check the fix (if/when addressed):** either remove the typeahead (fall back to an exact-match lookup with an indistinguishable success/failure response) or pair it with the rate limit in finding 5, then confirm a scripted alphabet-walk (`a`, `aa`, `ab`, …) against `search_usernames` gets throttled well before it can enumerate the full user table.

---

### 5. [MEDIUM] No rate limiting anywhere in the schema

**Where:** every `security definer` RPC in `schema.sql` — `search_usernames`, `send_friend_request`, `respond_friend_request`, `remove_friend`, `confirm_checkin` all have zero throttling, at the database layer or the app layer.

**Why it matters:** nothing stops a single authenticated client from looping any of these calls as fast as the network allows — scripting a username enumeration sweep (finding 4), spamming friend requests at every username a typeahead reveals, or hammering `respond_friend_request` (harmless here, since it's authorization-checked, but still unthrottled traffic). Low real-world blast radius at classroom scale; worth naming as its own finding rather than leaving it implicit in finding 4.

**How to check the fix:** add a small Postgres-backed rate limit — a `rate_limits(user_id, action, window_start, count)` table (same shape this project already drafted for the never-shipped account-recovery feature), checked and incremented at the top of each sensitive function, raising an exception once a per-user/per-action ceiling is hit in a rolling window. Verify by scripting N+1 rapid calls to one of these RPCs from a single test session and confirming the call past the limit is rejected with a clear error, then confirming it succeeds again once the window has elapsed.

---

### 6. [LOW] Username uniqueness is case-sensitive

**Where:** `schema.sql`, `profiles.username text unique not null`. `"Alice"` and `"alice"` can both be registered as distinct accounts.

**Why it matters:** not a security hole by itself, but it undermines the "look up your friend's username" flow's own assumptions, and could be used to register a visually-confusable duplicate of an existing user's name.

**How to check the fix:** add `create unique index profiles_username_lower_idx on profiles (lower(username));` (and migrate any existing case-only duplicates first). Verify by attempting to insert a second profile differing only in case and confirming it's rejected.

---

### 7. [LOW] Guest-session migration still trusts a client-supplied clock, bounded but not server-verified

**Where:** `schema.sql`, `migrate_guest_session`. Already bounded (24h past / 5min future) and already flagged in its own comment as "self-serving-only if abused, not a cross-user risk" — listed here for completeness since it's still client-trusted input.

**Why it matters:** a user could in principle pad their own guest-session duration within the bound (e.g., claim a 23-hour guest session that didn't really happen) to inflate their own stats. Can't affect any other user's data.

**How to check the fix (if ever tightened further):** call `migrate_guest_session` directly (bypassing the UI) with a `p_started_at` just inside the current 24-hour bound and confirm it's still accepted as designed, then with one just outside it and confirm `implausible session start time` is raised.

---

### 8. ✅ RESOLVED — [LOW] Raw Clerk user id exposed in the UI for a brief window after a new friendship forms

**Found live by the user, 2026-12-01**, right after approving a friend request: the "Offline friends" card briefly rendered `user_3MsptLpOsoLnQ6n...` — the new friend's raw Clerk id — instead of their username.

**Where:** `study-hub/src/app/page.tsx`, the Offline-friends `FriendCard` call site. `friendUsernames[id]` is populated by a separate effect that fetches it (along with avatar/streak/check-in data) the moment a new id appears in `friendIds` — but that fetch is asynchronous, and the card's `name` prop fell back to the raw `id` itself for the brief window before it resolved.

**Why it matters:** a Clerk user id (`user_...`) is an internal identifier never meant to be user-facing anywhere else in this app — every other surface (Presence's own tracked display name, `friendUsernames`, `search_usernames`) deliberately shows a username instead. This wasn't a cross-user data leak (only someone who had *just* become this person's actual friend would see it, during a load state, not a stranger), but exposing an internal id string is exactly the kind of accidental surface that shouldn't exist regardless of who's looking.

**Fix:** the fallback no longer shows `id` — it shows a plain `"Friend"` loading placeholder instead, swapped out for the real username the instant the existing fetch resolves (same timing as before, just never showing the raw id in between). No change to the underlying fetch/timing logic, which was already correct — only to what's shown while waiting on it.

**How to check the fix:** approve a friend request from a fresh test account and watch the "Offline friends" card immediately after — it should read "Friend" for at most a moment, then the real username, never the `user_...` id at any point. (Lint/build were already clean; this is a pure display change.)

---

## Checklist from the request

| Check | Result |
|---|---|
| Every API route that reads/changes someone's data checks who's signed in | **N/A, verified** — there are no custom API routes in this project (confirmed: no `src/app/api/**/route.ts` exists). All data access goes through the Supabase client directly, gated entirely by Postgres RLS policies and `security definer` RPC functions audited above — the "did we check who's signed in" question lands on findings 1 and 2, not a missing route handler. |
| Every Supabase table has a grant and row level security | **Confirmed for all four tables.** `profiles`, `friendships`, `friend_requests`, and `sessions` each have `alter table ... enable row level security` plus explicit policies (reviewed line-by-line above), and `profiles`/`sessions` additionally use column-level `grant update (...)` to close gaps a row-level policy alone can't express. `realtime.messages` (not a table this project created, but policy-relevant) has its own four authorization policies, contingent on finding 1. |
| Keys stay out of the repo, and a deny rule keeps agents out of `.env` files | **Confirmed, and tested live during this review.** `study-hub/.env.local` is git-ignored (`study-hub/.gitignore`'s `.env*` line) and has never been committed (`git log --all --diff-filter=A --name-only` shows no history of it). `.claude/settings.json` has an active deny rule (`Read`, `Grep`, `Edit` on `**/.env*`) — confirmed working directly in this session: a `cat` of `.env.local.example` was blocked by it mid-review. No secret keys are hardcoded anywhere in `src/` (checked for `sk_live_`, `sk_test_`, `service_role`, `CLERK_SECRET_KEY` — no matches); only the Supabase URL and *publishable* key are exposed via `NEXT_PUBLIC_*`, which is their intended, public-safe use. |
| If the app calls a model, set a rate limit and a token cap | **N/A** — this app makes no calls to any AI/LLM model anywhere in the codebase (checked for OpenAI/Anthropic/model-call patterns — no matches). Nothing to rate-limit on this front. |

**Also checked, nothing found:**
- SQL injection — every query is either a parameterized `plpgsql` function argument or the Supabase JS client's own parameterized builder calls; no string-concatenated dynamic SQL anywhere in `schema.sql`.
- XSS — no `dangerouslySetInnerHTML` anywhere in `src/`.
- Dependency vulnerabilities — `npm audit` (production dependencies) reports 0 known vulnerabilities as of this review.
- Realtime channel privacy — every channel carrying presence/broadcast data (`ownChannelRef`, `friendChannelsRef`) is opened with `{ private: true }`; the Postgres-Changes-only channels (`friendships-changes`, `friend-requests-changes`, `profiles-changes`, `sessions-changes`) don't need it, since those are scoped by the underlying table's RLS `SELECT` policy regardless of channel privacy.
- IDOR via guessable IDs — `respond_friend_request`'s `bigint` id is sequential and guessable, but the function's own `recipient_id = me` check means guessing someone else's request id just fails the lookup, not an authorization bypass.

**Second pass, 2026-12-01 (prompted by finding 8 — scoped specifically for "is anything else leaking an internal value"):**
- Every other `name=`/display-text prop in `page.tsx` that could plausibly render an id was checked for the same `?? id` / `|| id` fallback pattern that caused finding 8 — no other instance exists. The "Who's online" grid's `name={p.name}` always comes from Presence's own tracked display name (`user.firstName || user.username || "Student"`), never a raw id.
- Every `console.error(...)` call in `page.tsx` was checked for logging a full error/response object instead of its own picked-apart fields — all nine of them explicitly destructure to `{ message, details, hint, code }` (or just `.message`), never the raw `PostgrestError`/`Response` object, so there's no accidental URL-with-apikey or raw-request leakage even to the browser console.
- Every `error.message` shown directly in the UI (not just logged) traces back to a `security definer` function's own deliberately-authored `raise exception '...'` text (`'no user with that username'`, `'already friends'`, etc.) — not a raw, unhandled Postgres constraint-violation message. One narrow exception: `migrate_guest_session` could in principle surface a raw `sessions_one_active_per_user` constraint-violation message if a guest signs up while *also* already having an active session elsewhere — but that only ever reaches `console.error` on that same user's own browser, never another user, and never the on-screen UI. Not worth a dedicated fix; noted for completeness.
- `search_usernames`'s `ilike p_query || '%'` lets a caller type a bare `%` to match every username at once (not just a literal prefix) — a minor amplification of the already-documented enumeration tradeoff in finding 4, not a new category of exposure.
- No secrets anywhere in git history: searched every commit (`git log --all -p`) across `.ts`/`.tsx`/`.sql`/`.env*` for password/secret/API-key-shaped string literals — nothing beyond the deliberate `"new-password"`/`"current-password"` autocomplete hints and `password`/`error` variable names already reviewed.
- `index.html` and `architecture-walkthrough.html` (the design-spec docs, not the live app) were checked for any real Supabase URL, key, or JWT pasted in for illustration — none found.
- `next.config.ts` does **not** set `productionBrowserSourceMaps: true` (Next.js's default is off) — confirmed explicitly, since this codebase's inline comments are unusually detailed about its own security reasoning, and shipping sourcemaps would have handed that exact reasoning to any visitor's browser devtools for free.
- `package.json` has no `postinstall`/`preinstall` script, and every dependency name was manually read for anything typosquat-shaped — nothing unusual.
- `localStorage` usage is limited to the guest-session object (`topic`/`startedAt`/`endedAt`) — no token, no identifier beyond what the guest already typed themselves.

No new numbered finding came out of this pass — everything above either confirms something already covered, or is minor enough to fold into an existing finding's own severity rather than invent a new one just to pad the list.

---

## Is this ready to commit, deploy, and show a real first user?

**Short answer: yes, conditionally** — nothing found in this review is a live, exploitable hole against a signed-in attacker today. Findings 1, 2, 3, and 8 are now resolved (code *and*, where it mattered, the live database/dashboard side too — confirmed, not just committed). Two still-open items worth one last check before a real person's account exists on this:

1. **Finding 2:** both the code and the live database have the revoke applied — confirmed. Nothing further needed.
2. **Finding 3:** the clock-skew override is now gated by `NODE_ENV`, so it disappears automatically on a real deploy. Worth one real verification pass on the actual deployed host (not just local dev) once it's up, per that finding's own check.
3. **Finding 1:** the dashboard toggle is off — still worth the two-test-account functional check described in that finding, once, for real, rather than trusting the dashboard click alone.

Findings 4 and 5 (username enumeration, no rate limiting) are a judgment call tied to *who* "a real first user" means. If this is still going to the same closed, known/trusted audience this project was always scoped for (a class roster, a small group of people you know), both are already-reasoned-through, acceptable tradeoffs — ship as-is. If "a real first user" means this is about to be reachable by the general public internet, those two stop being acceptable and become real blockers: add the rate limit described in finding 5 first.

Findings 6, 7, and 8 are not blockers at any scale — 6 and 7 are cosmetic/self-serving-only, and 8 is already fixed.

Two things outside this review's scope, worth a plain mention rather than a numbered finding, since they're about *noticing* a future problem rather than an exploitable one today: there's no automated test of any RLS policy (a future schema edit could silently reopen something this review just closed, with nothing to catch it), and there's no error/observability tooling in production (if an RLS rejection or a function failure started happening silently for a real user, nothing would currently surface that to anyone). Neither blocks a first real user; both are worth having before this has more than one.

---

## New function reviewed since the original pass: `server_now()`

Added to fix a display bug (elapsed-time figures reading wrong on a device with an inaccurate clock — see DEV_HISTORY.md §8), not in response to a security finding. Reviewed anyway, same bar as everything else in `schema.sql`:

- Takes no parameters — nothing for a caller to manipulate.
- Touches no table and no `profiles`/`sessions`/`friendships` row — just `select now()`, so there's no RLS to reason about and no `security definer` needed (it never needs to exceed what the calling role could already do).
- Returns the server's own clock reading, which isn't sensitive information — and deliberately **not** revoked from `PUBLIC`, unlike every other function in this file. That's a considered exception, not a missed case: there's no identity logic to bypass, and anyone can already infer the server's rough clock from the `Date` header on any existing HTTP response, so leaving this one callable by `anon` adds no new information a client didn't already have access to.
- Negligible cost per call (no table I/O), called at most once per sign-in by this app's own client — not a meaningful amplification/DoS vector even with the default grant left in place.

One real fragility found while reviewing the client-side change that calls it: the computed clock offset was not guarded against a malformed/unparseable response producing `NaN`, which would have silently and permanently disabled the check-in-reminder feature (`isLateFor`'s `NaN > threshold` is always `false`) rather than failing loudly. Fixed with a `Number.isFinite(offset)` guard before the value is ever used — a bad response now just leaves the offset at its safe default (0, meaning "assume this device's clock is correct," the exact pre-fix behavior) instead of poisoning every subsequent calculation.

---

*This file is a snapshot as of the date above. If `schema.sql` or the RLS/grant story changes, re-run this review rather than trusting this list to still be accurate — see DEV_HISTORY.md §8 for this project's standing practice of logging every bug found afterward, the same way these findings should be tracked once fixed.*
