# Study-Hub

A lightweight, ambient study-presence app for the friends you already have — see who's live, what they're working on, and study alongside them without scheduling anything. No calls to join, no shared calendar, no "are you free at 7." Start a session, and your friends see a live dot and what you're working on; that's the whole commitment.

## Why this exists

The idea came out of real conversations, not a guess. Three separate friends, asked how they actually study, described the same shape of problem from different angles: studying alone collapses into doomscrolling without someone else around, but a scheduled call for "mutual accountability" reliably devolves into an hour of off-topic talk instead of studying. One friend's own words summed up what was actually missing: *"I need someone or something to be there, but also not."* Another put the same wish differently: *"someone to hold me accountable but not there at the same time."*

That's the actual design target — ambient, not a commitment. Study-Hub's one real feature is making that presence visible (a live dot, a topic, how long someone's been at it) without ever requiring a scheduled session, a call, or coordination. Everything else in this app exists to support that one idea: friends, streaks, and the Arena are all different views onto "who's studying right now," not separate features bolted on.

## What changed since v1

v1 (the first submission) was a single-page app: a friends list with instant, no-consent mutual adds, presence-based live status, and a countdown-only timer — functional, but with the course's **Systems** rubric (background work, specifically) still unfilled, since nothing in v1 ran on a schedule.

v2 (this build) is a substantially deeper pass on the same idea:

- **Background work, for real.** Two `pg_cron` jobs now run inside Postgres itself, each on a schedule matched to how fast its own data actually changes — a 15-minute sweep that force-closes sessions gone quiet, and a once-daily job that computes streaks and longest-session records. This is the systems pillar v1 never actually filled.
- **Friend requests, not instant adds.** Adding a friend now goes through an approve/deny step instead of connecting two people the instant someone types a username — with live notifications and a pending-request badge, not just a list that updates silently.
- **Guest mode.** A signed-out visitor can start a real study session immediately, with no account — and if they sign up afterward, that session migrates into their new account instead of being thrown away.
- **The Arena.** A small 2D room where friends who are currently live appear as customizable avatars — autonomous wandering, click-to-move, drag-to-launch, and a visible "hasn't checked in" indicator, all built on the same friend-authorization model as everything else, not a separate permission system.
- **A full security review.** Every table's RLS and grants, every RPC's identity checks, secrets-out-of-the-repo hygiene, and more — written up in [`SECURITY_REVIEW.md`](./SECURITY_REVIEW.md), with findings fixed as they were found.
- **Dozens of real bugs, found by actually using the app** — not hypothesized, found live, fixed, and each one written down with the general lesson it generalizes to, in [`DEV_HISTORY.md`](./DEV_HISTORY.md)'s own running log.

## This is a course project

Built for **Design, Build, Ship**'s Project Proposal assignment, deliberately scoped to put its depth into one of the four graded tracks — **Systems** (data model, background work, real-time sync, and the external services it connects to) — rather than spreading effort evenly across Systems, Design, and AI.

## Docs map

This file is the front door. For anything deeper:

- [`DEV_HISTORY.md`](./DEV_HISTORY.md) — the full engineering log: every architecture decision and tradeoff, what's built vs. not, open questions, and a running list of real bugs with the lesson each one generalizes to. Read this for *why* the app is built the way it is.
- [`architecture-walkthrough.html`](./architecture-walkthrough.html) — a granular, arrow-by-arrow trace of real requests through the running system (every network hop, in order). Read this for exactly *what happens*, step by step.
- [`SECURITY_REVIEW.md`](./SECURITY_REVIEW.md) — a full security pass against the app's RLS policies, grants, secrets handling, and more, with findings tracked as they're fixed.
- [`index.html`](./index.html) — the original product spec: problem, target users, UI decisions, and roadmap.

## Running it

The app itself lives in [`study-hub/`](./study-hub) — a Next.js app using Clerk (auth) and Supabase (Postgres + Realtime). See `study-hub/.env.local.example` for the environment variables it needs, and `study-hub/supabase/schema.sql` for the database schema to run once in your Supabase project's SQL editor.

```bash
cd study-hub
npm install
npm run dev
```
