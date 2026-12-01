"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent as ReactFormEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";
import { UserButton, useSession, useSignIn, useSignUp, useUser } from "@clerk/nextjs";
import { useClerkSupabaseClient } from "@/lib/supabaseClient";
import { motion } from "framer-motion";

type Presence = {
  name: string;
  topic: string | null;
  started_at: string | null;
  duration_minutes: number | null;
  // When this person last confirmed a check-in (or started the session, as
  // the initial value). Purely ephemeral here -- this copy is only ever used
  // to render live green/red client-side. The durable copy a friend can't
  // see lives in the `sessions` row in Postgres (schema.sql), read only once
  // a day by the cleanup job -- two different consumers of the same fact,
  // never the same read.
  last_checkin_at: string | null;
};

function presenceTopic(userId: string) {
  return `study:${userId}`;
}

// A dev-mode hot-reload (or any reconnect that doesn't fully close the old
// socket first) can leave more than one entry under the same presence key.
// Always prefer whichever one is actually live over just taking index [0],
// which after a few reloads is often a stale leftover.
function pickCurrentMeta(metas: Presence[] | undefined): Presence | undefined {
  if (!metas || metas.length === 0) return undefined;
  return metas.find((m) => m.topic) ?? metas[metas.length - 1];
}

// suffix defaults to " ago" (friend cards' "LIVE · 4 min ago", the guest
// session's "Started 4 min ago") -- passed as "" at the Session tab's own
// two live figures, where there's no timer running to be "ago" relative
// to, just a plain elapsed count.
//
// nowMs defaults to a bare Date.now() for the one caller that genuinely
// has no server timestamp to reconcile against (the guest session, which
// is entirely client-local on both sides of the subtraction) -- every
// other caller passes StudyHubApp's own correctedNow() instead, since
// `iso` there is a SERVER-set timestamp and a plain Date.now() would be
// comparing it against whatever this one device's own clock happens to
// read.
function timeAgo(iso: string | null, suffix: string = " ago", nowMs: number = Date.now()): string {
  if (!iso) return "just now";
  const mins = Math.max(0, Math.round((nowMs - new Date(iso).getTime()) / 60000));
  return mins === 0 ? "just now" : `${mins} min${suffix}`;
}

// "Longest study session" stat card number -- a plain number of minutes in,
// "Xh Ym" (or just "Ym" under an hour) out. Nothing live about this: it's
// maintained once a day by compute_daily_streaks() (schema.sql), never
// computed from a current session.
function formatLongest(minutes: number): string {
  if (minutes <= 0) return "0m";
  const hrs = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return hrs === 0 ? `${mins}m` : `${hrs}h ${mins}m`;
}

type SessionLogRow = {
  id: string;
  topic: string | null;
  started_at: string;
  ended_at: string | null;
  duration_minutes: number | null;
  status: string;
  session_group_id: string;
};

// One bar = one continuous session (one session_group_id). One day can have
// several of these -- studying twice in a day with a break in between is two
// separate bars, not one bar with everything melted together.
type SessionBar = {
  groupId: string;
  start: string; // earliest started_at in this group -- for sorting within a day, and for finding which day it belongs to
  totalMinutes: number;
  hasForceClosed: boolean;
  tasks: { topic: string; minutes: number }[];
};

// One entry per CALENDAR DAY (local time) -- every session that started that
// day appears as its own bar inside this one box. A day with no sessions
// never gets an entry at all -- these are built only from rows that
// actually exist, never a fixed day range.
type DayGroup = {
  dateKey: string; // "YYYY-MM-DD" local -- plain string sort order is also chronological order
  dateLabel: string; // "Nov 29"
  monthKey: string; // "YYYY-MM" local -- groups days under a month/year subheading
  monthLabel: string; // "November 2026"
  totalMinutes: number;
  sessions: SessionBar[];
};

function localDateKey(iso: string): string {
  const d = new Date(iso);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function groupSessionLogByDay(rows: SessionLogRow[]): DayGroup[] {
  // First pass: one bar per session_group_id, regardless of day.
  const bars = new Map<string, SessionBar>();
  for (const row of rows) {
    const minutes = row.duration_minutes ?? 0;
    const task = { topic: row.topic ?? "studying", minutes };
    const existing = bars.get(row.session_group_id);
    if (existing) {
      if (row.started_at < existing.start) existing.start = row.started_at;
      existing.totalMinutes += minutes;
      existing.hasForceClosed = existing.hasForceClosed || row.status === "force_closed";
      existing.tasks.push(task);
    } else {
      bars.set(row.session_group_id, {
        groupId: row.session_group_id,
        start: row.started_at,
        totalMinutes: minutes,
        hasForceClosed: row.status === "force_closed",
        tasks: [task],
      });
    }
  }

  // Second pass: file each bar under the day it started on. A bar's date
  // comes from a real Date object built off its own start timestamp, not a
  // re-parse of the "YYYY-MM-DD" key later -- parsing a date-only string
  // with `new Date(...)` is interpreted as UTC midnight by the JS spec,
  // which can silently shift the displayed day in a timezone-dependent way.
  const days = new Map<string, DayGroup>();
  for (const bar of bars.values()) {
    const startDate = new Date(bar.start);
    const key = localDateKey(bar.start);
    const existing = days.get(key);
    if (existing) {
      existing.totalMinutes += bar.totalMinutes;
      existing.sessions.push(bar);
    } else {
      days.set(key, {
        dateKey: key,
        dateLabel: startDate.toLocaleDateString(undefined, { month: "short", day: "numeric" }),
        monthKey: key.slice(0, 7),
        monthLabel: startDate.toLocaleDateString(undefined, { month: "long", year: "numeric" }),
        totalMinutes: bar.totalMinutes,
        sessions: [bar],
      });
    }
  }

  for (const day of days.values()) {
    day.sessions.sort((a, b) => (a.start < b.start ? 1 : -1)); // most recent session first within the day
  }
  return Array.from(days.values()).sort((a, b) => (a.dateKey < b.dateKey ? 1 : -1)); // newest day first
}

// One color per distinct task, assigned by order of first appearance WITHIN
// one session bar -- not a global hash of the topic text. A hash can't
// guarantee two different task names in the SAME bar land on different
// colors (exactly what happened: "science" and "reading" collided by
// coincidence); indexing into the palette by first-seen order guarantees no
// collision as long as a single session has no more than TASK_COLORS.length
// distinct tasks.
const TASK_COLORS = ["#c9f7d8", "#a8d8ff", "#f6c177", "#f4a6a6", "#c9b6f0", "#9ad1d4"];
function colorsForTasks(tasks: { topic: string }[]): Map<string, string> {
  const colors = new Map<string, string>();
  for (const t of tasks) {
    if (!colors.has(t.topic)) colors.set(t.topic, TASK_COLORS[colors.size % TASK_COLORS.length]);
  }
  return colors;
}

// Just a display, per the v2 scope decision: no auto-stop, no notification
// when it hits zero -- purely informational. nowMs: same reasoning as
// timeAgo's own comment -- defaults to a bare Date.now(), but every real
// caller passes correctedNow() since `iso` is always a server timestamp.
function timeLeft(iso: string | null, durationMinutes: number | null, nowMs: number = Date.now()): string | null {
  if (!iso || !durationMinutes) return null;
  const elapsedMs = nowMs - new Date(iso).getTime();
  const remaining = Math.max(0, Math.round(durationMinutes - elapsedMs / 60000));
  return remaining === 0 ? "time's up" : `${remaining} min left`;
}

// Purely presentational mapping from the existing `status` string (e.g.
// "connection: SUBSCRIBED") onto one of the design system's UI states --
// doesn't change what sets `status`, just how it's displayed.
type ConnectionState = "connecting" | "connected" | "error";

function connectionStateFrom(status: string): ConnectionState {
  if (status.includes("SUBSCRIBED")) return "connected";
  if (status.includes("CHANNEL_ERROR") || status.includes("TIMED_OUT") || status.includes("CLOSED")) {
    return "error";
  }
  return "connecting";
}

// Same idea for the existing `addFriendStatus` string.
type AddFriendState = "idle" | "connecting" | "success" | "error";

function addFriendStateFrom(status: string): AddFriendState {
  if (!status) return "idle";
  if (status === "Sending...") return "connecting";
  if (status.startsWith("Request sent to ")) return "success";
  return "error";
}

// The card / flip mechanic: a face-down "OFFLINE / IDLE" card for anyone
// without an active topic (covers both idle and never-connected friends
// identically), flipping to a face-up card only when `topic` is truthy.
// The flip is driven entirely by that prop, never by hover/click.
function FriendCard({
  name,
  isYou,
  topic,
  startedAt,
  durationMinutes,
  late,
  lastCheckinAt,
  nowMs,
  longestStreak,
  avatarShape,
  avatarColor,
  avatarPattern,
  username,
  onRemove,
}: {
  name: string;
  isYou: boolean;
  topic: string | null;
  startedAt: string | null;
  durationMinutes: number | null;
  // Live (topic set) but hasn't confirmed a check-in within their own
  // check_in_minutes window -- the "might need a nudge" signal, distinct
  // from idle/offline, which is why it's a flag on the face-up card rather
  // than a third flip state.
  late?: boolean;
  // Only actually read while late -- the live tag then shows how long
  // it's been since THIS, not since startedAt, so "no response" reads as
  // the length of the actual gap, not a number that keeps climbing from
  // the session's start regardless of whether they ever checked in at
  // all. Reverts to startedAt the instant late clears.
  lastCheckinAt?: string | null;
  // StudyHubApp's own correctedNow() -- see timeAgo/timeLeft's comments
  // for why this card can't just call Date.now() itself the way it used
  // to: startedAt/lastCheckinAt are both server timestamps, and this
  // card has no way to know on its own whether the VIEWER's device clock
  // (not the session owner's) is the one that's actually correct.
  nowMs?: number;
  // Trading-card layout (index.html "Card inspiration" -- see Tang's World):
  // name + streak sharing a header row up top, the chosen avatar inside
  // its own inner square below it (the same shape/color/pattern already
  // rendered in the Arena, not a generic placeholder). Shown on both the
  // face-down and face-up states since identity/streak are facts about the
  // person, not their current session -- only the topic is live-only.
  longestStreak?: number;
  avatarShape?: AvatarShape;
  avatarColor?: string;
  avatarPattern?: AvatarPattern;
  username?: string;
  onRemove?: (username: string) => void;
}) {
  const isLive = !!topic;
  const remaining = isLive ? timeLeft(startedAt, durationMinutes, nowMs) : null;

  const avatarFrame = (
    <div className="card-avatar-frame">
      <AvatarSprite
        shape={avatarShape ?? AVATAR_SHAPES[0]}
        color={avatarColor ?? AVATAR_COLORS[0]}
        pattern={avatarPattern ?? "none"}
        size={56}
      />
    </div>
  );

  const headerRow = (
    <div className="card-header">
      <span className="card-name">
        {/* Coarse at-a-glance status -- green/gray, same pattern as the
            topbar's own chip-dot next to your name. The finer-grained
            "NO RESPONSE" distinction stays on the live-tag text below,
            which already conveys it through color and wording. */}
        <span className={`card-status-dot${isLive ? " is-live" : ""}`} />
        {name}
        {isYou ? " (you)" : ""}
      </span>
      {longestStreak !== undefined && (
        <span className="card-stat" title="Longest streak">
          <span className="card-stat-icon">🔥</span>
          {longestStreak}d
        </span>
      )}
    </div>
  );

  return (
    <li className="flip-card">
      <div className="flip-card-scene">
        <div className={`flip-inner${isLive ? " is-flipped" : ""}${isYou ? " is-own" : ""}`}>
          <div className="flip-face flip-face-back">
            {headerRow}
            {avatarFrame}
            <span className="card-status-label">OFFLINE / IDLE</span>
          </div>
          <div className={`flip-face flip-face-front${isLive ? " is-live" : ""}`}>
            {headerRow}
            {avatarFrame}
            {isLive && <div className="type-body card-topic">{topic}</div>}
            {isLive && (
              <div className={`flip-live-tag type-label${late ? " is-late" : ""}`}>
                {late ? "NO RESPONSE" : "LIVE"}
                {late
                  ? (lastCheckinAt || startedAt) && ` · ${timeAgo(lastCheckinAt || startedAt, " ago", nowMs)}`
                  : remaining
                    ? ` · ${remaining}`
                    : startedAt
                      ? ` · ${timeAgo(startedAt, " ago", nowMs)}`
                      : ""}
              </div>
            )}
          </div>
        </div>
      </div>
      {onRemove && username && (
        <button
          type="button"
          className="btn-secondary btn-small card-remove-btn"
          onClick={() => onRemove(username)}
        >
          Remove
        </button>
      )}
    </li>
  );
}

// One bar + its own legend, for exactly one session (one session_group_id) --
// now on a vertical timeline rail (start time + duration, a dot, a
// connecting line down to the next session), inspired by a trading-card-
// style event timeline reference. Each session still gets its own bar and
// its own task breakdown underneath it -- never melted into a single
// day-wide bar, so two separate study sessions on the same day stay
// visually distinct. The dot/line color reuses this session's own first
// task color (the same colorsForTasks map the bar itself is built from),
// not a new palette -- ties the rail visually to the bar beside it.
function SessionBarRow({ session, isLast }: { session: SessionBar; isLast: boolean }) {
  const topicColors = colorsForTasks(session.tasks);
  // Summed per topic, not per row -- switching back to an earlier task
  // (math -> reading -> math) shows one "math" legend entry with the
  // combined total, not two separate ones.
  const totalsByTopic = new Map<string, number>();
  for (const t of session.tasks) totalsByTopic.set(t.topic, (totalsByTopic.get(t.topic) ?? 0) + t.minutes);
  const railColor = topicColors.get(session.tasks[0]?.topic) ?? "var(--accent)";

  return (
    <div className="timeline-row">
      {/* Start time + duration, stacked -- the two things this redesign is
          specifically about emphasizing (previously just a start-time
          label shown only on multi-session days; now always shown, since
          it's load-bearing for the rail rather than redundant text). */}
      <div className="timeline-time">
        <div className="type-label timeline-time-label">
          {new Date(session.start).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
        </div>
        <div className="timeline-duration">{formatLongest(session.totalMinutes)}</div>
      </div>
      <div className="timeline-rail">
        <span className="timeline-dot" style={{ background: railColor }} />
        {!isLast && <span className="timeline-line" style={{ background: railColor }} />}
      </div>
      <div className="timeline-content">
        {session.totalMinutes > 0 ? (
          <div
            style={{
              display: "flex",
              width: "100%",
              height: 14,
              borderRadius: "var(--radius, 6px)",
              overflow: "hidden",
              border: "var(--border-width, 2px) solid var(--border-color, #2e2140)",
            }}
          >
            {session.tasks.map((t, i) => (
              <div
                key={i}
                title={`${t.topic}: ${formatLongest(t.minutes)}`}
                style={{ width: `${(t.minutes / session.totalMinutes) * 100}%`, background: topicColors.get(t.topic) }}
              />
            ))}
          </div>
        ) : (
          <div className="type-label">No time recorded</div>
        )}
        <div style={{ display: "flex", gap: "var(--space-2, 8px)", flexWrap: "wrap", marginTop: "var(--space-1, 4px)" }}>
          {Array.from(topicColors.entries()).map(([taskTopic, color]) => (
            <span
              key={taskTopic}
              className="type-body"
              // 2px smaller than .type-body's own 0.88rem -- a dedicated
              // override here, not a change to .type-body itself, since
              // that class is shared by plenty of other, unrelated text.
              style={{ display: "flex", alignItems: "center", gap: 4, fontSize: "calc(0.88rem - 2px)" }}
            >
              <span style={{ width: 9, height: 9, borderRadius: "50%", background: color, display: "inline-block" }} />
              {taskTopic} · {formatLongest(totalsByTopic.get(taskTopic) ?? 0)}
            </span>
          ))}
          {session.hasForceClosed && <span className="type-label">(ended automatically)</span>}
        </div>
      </div>
    </div>
  );
}

// One day's box: a running total for the day, then one SessionBarRow per
// session that started that day. Capped at 3 sessions shown -- a day with a
// lot of task-switching can otherwise make the whole box (now living in a
// fixed-width sidebar column, not the full page) scroll on forever -- with
// the rest behind a per-day "View more," since the cap is about THIS day's
// own session count, not a global row limit across days.
function DayGroupCard({
  day,
  expanded,
  onToggleExpand,
}: {
  day: DayGroup;
  expanded: boolean;
  onToggleExpand: () => void;
}) {
  const visibleSessions = expanded ? day.sessions : day.sessions.slice(0, 3);
  const hiddenCount = day.sessions.length - visibleSessions.length;
  return (
    <li className="panel">
      <div className="type-body">
        {day.dateLabel} · {formatLongest(day.totalMinutes)} total
      </div>
      {visibleSessions.map((session, i) => (
        <SessionBarRow key={session.groupId} session={session} isLast={i === visibleSessions.length - 1} />
      ))}
      {hiddenCount > 0 && (
        <button
          type="button"
          className="btn-secondary btn-small"
          style={{ marginTop: "var(--space-2, 8px)" }}
          onClick={onToggleExpand}
        >
          {expanded ? "View less" : `View more (${hiddenCount})`}
        </button>
      )}
    </li>
  );
}

type WeekDayStat = { dateKey: string; label: string; minutes: number };

// Last 7 CALENDAR days (today back 6), not a Mon-Sun week -- always exactly
// 7 bars regardless of what day it is today. Built off real Date objects the
// same way groupSessionLogByDay is, for the same reason: re-parsing a plain
// "YYYY-MM-DD" string later is a UTC-midnight trap, not a local one.
function computeWeeklyStats(rows: SessionLogRow[]): WeekDayStat[] {
  const days: WeekDayStat[] = [];
  const today = new Date();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    days.push({ dateKey: localDateKey(d.toISOString()), label: d.toLocaleDateString(undefined, { weekday: "short" }), minutes: 0 });
  }
  const byKey = new Map(days.map((d) => [d.dateKey, d]));
  for (const row of rows) {
    const day = byKey.get(localDateKey(row.started_at));
    if (day) day.minutes += row.duration_minutes ?? 0;
  }
  return days;
}

// Plain CSS bars, scaled against this week's own busiest day -- not against
// some fixed "a full day is 24h" scale, which would make every realistic bar
// look tiny. An all-zero week still renders (falls back to a minimum of 1)
// instead of dividing by zero.
function WeeklyStatsChart({ days }: { days: WeekDayStat[] }) {
  const max = Math.max(1, ...days.map((d) => d.minutes));
  return (
    <div style={{ display: "flex", alignItems: "flex-end", gap: "var(--space-2, 8px)", height: 100 }}>
      {days.map((d) => (
        <div key={d.dateKey} style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", gap: 4 }}>
          <div
            title={`${d.label}: ${formatLongest(d.minutes)}`}
            style={{
              width: "100%",
              height: Math.max(4, (d.minutes / max) * 80),
              background: "var(--accent2)",
              border: "var(--border-width) solid var(--border-color)",
              borderRadius: "4px 4px 0 0",
            }}
          />
          <span className="type-label">{d.label}</span>
        </div>
      ))}
    </div>
  );
}

// Avatar customization -- picked in Profile, rendered in the Arena.
// Persisted on `profiles` (avatar_shape/avatar_color/avatar_pattern) and
// visible to friends -- see the state declaration in StudyHubApp for how
// your OWN pick gets loaded back on sign-in, and the profiles realtime
// listener for how a friend's later change propagates live instead of
// only being visible from the moment you added them.
const AVATAR_SHAPES = ["blob", "bear", "cat", "penguin", "bunny"] as const;
type AvatarShape = (typeof AVATAR_SHAPES)[number];
// Reuses the first four TASK_COLORS (schema.sql's own palette) rather than
// inventing a new one -- "limit to 3-4 colors" is satisfied by pointing at
// colors that already exist elsewhere in this design system.
const AVATAR_COLORS = TASK_COLORS.slice(0, 4);
// Parallel to AVATAR_COLORS by index -- a hex code on its own ("#c9f7d8")
// isn't a tooltip a user can act on, so each swatch needs an actual name
// to show instead of (or alongside) its aria-label.
const AVATAR_COLOR_NAMES = ["Mint", "Sky blue", "Amber", "Coral"];

// Shared by the shape and pattern pickers below -- both option lists are
// already lowercase single words ("blob", "stripes", ...), so "first
// letter uppercase" is enough; colors need actual names instead (above),
// since a hex code isn't self-describing the way "blob" is.
function titleCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// A second, independent customization layer on top of color -- "none" is
// a real option, not just the absence of a pattern pick, so the picker UI
// has something to show as selected by default.
const AVATAR_PATTERNS = ["none", "dots", "stripes", "stars", "hearts"] as const;
type AvatarPattern = (typeof AVATAR_PATTERNS)[number];

// One shared vocabulary across all four shapes: two black dot eyes + one
// short flat mouth line, nothing fancier -- matches the reference images'
// "simple two-dot one-line face," not a full expressive face rig.
function AvatarFace() {
  return (
    <>
      <circle cx="40" cy="52" r="4" fill="var(--ink)" />
      <circle cx="60" cy="52" r="4" fill="var(--ink)" />
      <line x1="47" y1="64" x2="53" y2="64" stroke="var(--ink)" strokeWidth="3" strokeLinecap="round" />
    </>
  );
}

// Patterns are tiled fills, not an overlay shape -- each tile paints its
// own `color` as a background rect, then a white mark on top, so a single
// `fill="url(#id)"` on the body replaces what `fill={color}` would have
// shown with a textured version of the SAME color, instead of needing a
// second copy of every body shape layered on top just to mask a separate
// pattern layer to the silhouette.
function AvatarPatternDefs({ id, pattern, color }: { id: string; pattern: AvatarPattern; color: string }) {
  if (pattern === "none") return null;
  const mark = "var(--panel)";
  return (
    <defs>
      {pattern === "dots" && (
        <pattern id={id} width="16" height="16" patternUnits="userSpaceOnUse">
          <rect width="16" height="16" fill={color} />
          <circle cx="8" cy="8" r="2.5" fill={mark} />
        </pattern>
      )}
      {pattern === "stripes" && (
        <pattern id={id} width="14" height="14" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="14" height="14" fill={color} />
          <rect width="7" height="14" fill={mark} />
        </pattern>
      )}
      {pattern === "stars" && (
        <pattern id={id} width="20" height="20" patternUnits="userSpaceOnUse">
          <rect width="20" height="20" fill={color} />
          <path d="M10,4 11.5,8.5 16,8.5 12.3,11.2 13.8,15.7 10,13 6.2,15.7 7.7,11.2 4,8.5 8.5,8.5Z" fill={mark} />
        </pattern>
      )}
      {pattern === "hearts" && (
        <pattern id={id} width="18" height="18" patternUnits="userSpaceOnUse">
          <rect width="18" height="18" fill={color} />
          <path
            d="M9,14 C9,14 3,10 3,6.5 C3,4.5 4.5,3 6.5,3 C7.8,3 9,3.8 9,5 C9,3.8 10.2,3 11.5,3 C13.5,3 15,4.5 15,6.5 C15,10 9,14 9,14Z"
            fill={mark}
          />
        </pattern>
      )}
    </defs>
  );
}

// Every shape shares the same viewBox and the same stroke weight/color, so
// swapping `shape` never changes the avatar's overall size or outline
// style -- only the silhouette. Accessory shapes (ears, flippers, arms)
// are drawn BEFORE the body/head on purpose, so the body's own fill+stroke
// paints over their inner edge, leaving only the outer "bump" visible --
// the same trick the reference doodles use, rather than trying to union
// every bump into one hand-plotted path.
function AvatarSprite({
  shape,
  color,
  pattern = "none",
  size = 64,
}: {
  shape: AvatarShape;
  color: string;
  pattern?: AvatarPattern;
  size?: number;
}) {
  // useId, not a literal string -- this component renders many times at
  // once (the Arena room, the Profile preview, every shape/pattern picker
  // button), and each instance needs its own <pattern> id so one
  // instance's fill can never accidentally resolve to a different
  // instance's (possibly different-colored) <defs>.
  const patternId = `avatar-pattern-${useId()}`;
  const bodyFill = pattern === "none" ? color : `url(#${patternId})`;
  const bodyProps = { fill: bodyFill, stroke: "var(--ink)", strokeWidth: 4 };
  return (
    <svg width={size} height={size} viewBox="0 0 100 100">
      <AvatarPatternDefs id={patternId} pattern={pattern} color={color} />
      {shape === "blob" && (
        <>
          <ellipse cx="22" cy="68" rx="9" ry="14" {...bodyProps} />
          <ellipse cx="78" cy="68" rx="9" ry="14" {...bodyProps} />
          <ellipse cx="50" cy="55" rx="33" ry="32" {...bodyProps} />
          <AvatarFace />
        </>
      )}
      {shape === "bear" && (
        <>
          <circle cx="28" cy="25" r="13" {...bodyProps} />
          <circle cx="72" cy="25" r="13" {...bodyProps} />
          <circle cx="50" cy="55" r="34" {...bodyProps} />
          <AvatarFace />
        </>
      )}
      {shape === "cat" && (
        <>
          <polygon points="22,35 34,10 42,38" {...bodyProps} />
          <polygon points="78,35 66,10 58,38" {...bodyProps} />
          <circle cx="50" cy="55" r="34" {...bodyProps} />
          <AvatarFace />
        </>
      )}
      {shape === "penguin" && (
        <>
          <ellipse cx="18" cy="60" rx="7" ry="15" {...bodyProps} />
          <ellipse cx="82" cy="60" rx="7" ry="15" {...bodyProps} />
          <ellipse cx="50" cy="55" rx="30" ry="34" {...bodyProps} />
          <ellipse cx="50" cy="62" rx="16" ry="20" fill="var(--panel)" />
          <AvatarFace />
        </>
      )}
      {shape === "bunny" && (
        <>
          {/* Shorter + lower than the first pass -- at ry=20/cy=10 the tips
              landed above y=0 once rotated and got clipped by the viewBox
              (SVG doesn't render outside it, unlike CSS overflow). ry=14/
              cy=18 keeps the tip around y=4-5, inside the frame with a
              small margin for the stroke width too. */}
          <ellipse cx="38" cy="18" rx="6" ry="14" transform="rotate(-15 38 18)" {...bodyProps} />
          <ellipse cx="62" cy="18" rx="6" ry="14" transform="rotate(15 62 18)" {...bodyProps} />
          <circle cx="50" cy="55" r="34" {...bodyProps} />
          <AvatarFace />
        </>
      )}
    </svg>
  );
}

// Shared by the wander effect's setInterval AND the ambient transition
// duration ArenaAvatar falls back to -- kept as one constant specifically
// so a new target is always picked exactly when the previous move
// finishes, with no standing-still gap between them (continuous
// wandering) and no need to keep two separate numbers in sync by hand.
const ARENA_WANDER_INTERVAL_MS = 6000;
// Constant speed, no accel/decel -- "always continuously moving," not
// easing up to speed and slowing into each new target the way the first
// version of this did.
const ARENA_AMBIENT_MOVE = { duration: ARENA_WANDER_INTERVAL_MS / 1000, ease: "linear" as const };

// Client-local only, same status as the avatar shape/color/pattern picker
// -- a per-viewer preference, not synced to anyone else's view of the
// room (there's no shared "room" yet at all -- see DEV_HISTORY.md §4's step 4).
// Each is a two-tone gradient with a hard stop partway down -- the cheap
// "wall above, floor below" trick the reference games (Overcooked, Among
// Us) actually use for a sense of depth, not a real 3D room.
const ARENA_BACKGROUNDS = [
  { id: "classroom", label: "Classroom", css: "linear-gradient(180deg, #dbe9f7 0%, #dbe9f7 62%, #b9d4ec 62%, #b9d4ec 100%)" },
  { id: "cafe", label: "Cafe", css: "linear-gradient(180deg, #f6e9d8 0%, #f6e9d8 62%, #e8cfa8 62%, #e8cfa8 100%)" },
  { id: "garden", label: "Garden", css: "linear-gradient(180deg, #ddf2e3 0%, #ddf2e3 62%, #b9e2c4 62%, #b9e2c4 100%)" },
  { id: "dusk", label: "Dusk", css: "linear-gradient(180deg, #d8d9ef 0%, #d8d9ef 62%, #b3b6de 62%, #b3b6de 100%)" },
] as const;
type ArenaBackgroundId = (typeof ARENA_BACKGROUNDS)[number]["id"];

// Arena step 2 (DEV_HISTORY.md §4 "Arena"): a random point within .arena-room,
// away from its own edges -- each avatar's name/topic labels render BELOW
// it, which would otherwise clip against the room's own border if a
// target landed too close to y=100.
function randomArenaTarget(): { x: number; y: number } {
  return { x: 12 + Math.random() * 76, y: 18 + Math.random() * 55 };
}

// Deterministic per-id "random" position -- a newly-live avatar needs
// somewhere to render before the wander effect's first tick ever fires
// (up to 5s later), and a plain Math.random() there would re-roll on
// every re-render (any state change, not just a real wander tick) since
// it isn't stored anywhere. Hashing the id instead gives a stable spot
// that only changes when the interval actually decides to move it.
function fallbackArenaTarget(id: string): { x: number; y: number } {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  const unitX = (h % 1000) / 1000;
  const unitY = ((h >>> 10) % 1000) / 1000;
  return { x: 12 + unitX * 76, y: 18 + unitY * 55 };
}

// A little fire trail shown only for the instant a launch (see
// handleAvatarRotateEnd) is in flight. `angle` is the travel direction,
// not the avatar's own facing rotation -- the flame points BEHIND the
// avatar relative to where it's headed, the way a rocket's exhaust does,
// regardless of which way the avatar's own sprite happens to be rotated.
// Positioning (the outer div's static transform) and the flicker (the
// inner div's CSS animation) are two separate elements on purpose: a
// running CSS animation's keyframe values override inline styles on the
// SAME element, so combining both transforms on one node would make the
// flicker animation fight the positioning transform instead of layering
// with it.
// Rendered as a CHILD of the same element that carries the avatar's own
// rotate transform (not positioned independently with its own computed
// angle) -- fixed at the LOCAL bottom of the unrotated sprite. The flame
// shape itself is rotated 180° in place (not moved to the top) so it
// still visually trails from that same bottom spot, just pointed the
// other way -- confirmed by eye to be the orientation that actually
// matches the avatar's current facing direction (see
// handleAvatarRotateMove for the rotation math). Once the shared parent
// rotates, this fixed local point sweeps around to wherever "behind" the
// avatar's actual current direction is in screen space on its own --
// geometrically locked to the avatar's own rotation, so it can never
// drift out of sync with it the way tracking a second, independently-
// computed angle could.
function AvatarLaunchFlame() {
  return (
    <div
      style={{
        position: "absolute",
        left: "50%",
        bottom: -22,
        transform: "translateX(-50%) rotate(180deg)",
        pointerEvents: "none",
      }}
    >
      <div className="avatar-launch-flame">
        <svg width="24" height="24" viewBox="0 0 26 26">
          <path
            d="M13,2 C6,9 4,16 9,21 C11,23 15,23 17,21 C22,16 20,9 13,2Z"
            fill="#f6c177"
            stroke="var(--ink)"
            strokeWidth="2"
          />
          <path d="M13,9 C10,13 9,17 12,19 C13,20 14.5,20 15.5,19 C17.5,17 16,13 13,9Z" fill="#f4a6a6" />
        </svg>
      </div>
    </div>
  );
}

// A labeled dot that wanders (step 2), that you can click-to-move or
// drag-to-rotate (step 3), and that briefly trails fire when launched by
// a fast enough rotate-release -- nothing server-bound at any point
// (DEV_HISTORY.md §4's "autonomous idling, computed entirely client-side" plan).
// Positioned via absolute + percentage (not flex) so an arbitrary x/y can
// be set per avatar, not whatever flex-wrap would otherwise compute.
function ArenaAvatar({
  name,
  topic,
  x,
  y,
  shape,
  color,
  pattern,
  rotation,
  isRotateDragging,
  onRotateStart,
  onRotateMove,
  onRotateEnd,
  transitionDuration,
  transitionEase,
  isLaunching,
  late,
}: {
  name: string;
  topic: string | null;
  // Percentages within .arena-room, not pixels -- matches how the room
  // itself is sized (aspect-ratio, not a fixed px box), so a target
  // computed once stays correctly placed if the room's rendered size
  // ever changes (a window resize, a narrower viewport).
  x: number;
  y: number;
  // Set for every entry, yours and friends' alike -- a friend's shape/
  // color/pattern come from their own `profiles` row (see the
  // AVATAR_SHAPES/AVATAR_COLORS comment above), kept live by a realtime
  // listener. rotation/launch below are the one piece still viewer-only:
  // there's genuinely no shared coordinate space to transmit a friend's
  // own drag/launch gesture through (DEV_HISTORY.md §4) -- undefined for every
  // entry except the viewer's own.
  shape?: AvatarShape;
  color?: string;
  pattern?: AvatarPattern;
  rotation?: number;
  // True only while a rotate-drag is actively held -- toggles the sprite
  // wrapper's own CSS transition off during the drag (so rotation tracks
  // the cursor at 1:1, not a beat behind) and back on once released (so
  // it snaps back to upright with a visible animation instead of jumping).
  isRotateDragging?: boolean;
  onRotateStart?: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onRotateMove?: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onRotateEnd?: () => void;
  // Both undefined fall back to the ambient constant-speed wander pace
  // below -- only overridden for the viewer's own avatar, and only
  // briefly, while a launch (handleAvatarRotateEnd) is actually in flight.
  transitionDuration?: number;
  transitionEase?: "linear" | "easeOut";
  isLaunching?: boolean;
  // Hasn't confirmed a check-in within their own check_in_minutes window --
  // same fact the Friends tab's card already flags as "NO RESPONSE," just
  // surfaced differently here: a small dot over their head instead of
  // text, since the Arena room is a spatial view, not a card with room for
  // a label. The caller (StudyHubApp) is also the one that stops feeding
  // this avatar fresh wander/broadcast targets while this is true -- see
  // its own comment on frozenArenaPositionRef for why that's not done here.
  late?: boolean;
}) {
  return (
    <motion.div
      // Step 2 (DEV_HISTORY.md §4 "Arena"): animates toward whatever x/y the
      // autonomous idle loop last picked, instead of snapping there --
      // "wandering," not "teleporting." The loop controls WHEN a new
      // target is picked (StudyHubApp's arena-wander effect); this
      // component only controls HOW the move to it looks. Linear easing
      // by default -- constant speed, always moving -- rather than easing
      // up to speed and decelerating into each new target.
      animate={{ left: `${x}%`, top: `${y}%` }}
      transition={{ duration: transitionDuration ?? ARENA_AMBIENT_MOVE.duration, ease: transitionEase ?? "linear" }}
      style={{
        position: "absolute",
        transform: "translate(-50%, -50%)",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: "var(--space-1, 4px)",
      }}
    >
      <div style={{ position: "relative" }}>
        {late && (
          <span
            className="arena-late-dot"
            title="Hasn't checked in"
            aria-label="Hasn't checked in"
          />
        )}
        {shape && color ? (
          <div
            onPointerDown={onRotateStart}
            onPointerMove={onRotateMove}
            onPointerUp={onRotateEnd}
            // Stops a rotate-drag's eventual mouseup from ALSO registering
            // as a click on .arena-room and triggering click-to-move -- see
            // the longer explanation on handleAvatarRotateStart.
            onClick={(e) => e.stopPropagation()}
            style={{
              transform: `rotate(${rotation ?? 0}deg)`,
              // No transition while actively dragging -- rotation needs to
              // track the cursor 1:1, not ease toward it a beat behind, or
              // circling the mouse wouldn't visibly spin the avatar in sync
              // with the motion causing it. Once released, this animates
              // back to upright instead of snapping there instantly.
              transition: isRotateDragging ? "none" : "transform 0.4s ease-out",
              cursor: onRotateStart ? "grab" : undefined,
              touchAction: "none",
            }}
          >
            {isLaunching && <AvatarLaunchFlame />}
            <AvatarSprite shape={shape} color={color} pattern={pattern} size={48} />
          </div>
        ) : (
          <div
            style={{
              width: 36,
              height: 36,
              borderRadius: "50%",
              background: "var(--accent2)",
              border: "var(--border-width) solid var(--border-color)",
              boxShadow: "3px 3px 0 0 var(--shadow-color)",
            }}
          />
        )}
      </div>
      <span className="type-label" style={{ whiteSpace: "nowrap" }}>
        {name}
      </span>
      {topic && (
        <span className="type-label" style={{ color: "var(--muted)", whiteSpace: "nowrap" }}>
          {topic}
        </span>
      )}
    </motion.div>
  );
}

export default function Home() {
  const { isLoaded, user } = useUser();

  if (!isLoaded) {
    return (
      <main className="page-shell">
        <div className="state-box state-connecting">
          <span className="state-icon spin">◐</span> Loading…
        </div>
      </main>
    );
  }

  // Remounting StudyHubApp whenever the signed-in user changes discards
  // every piece of its local state in one shot -- no manual reset list to
  // maintain as new state gets added later. The resets and epoch guards
  // inside it stay too, as defense in depth for the brief in-between
  // renders React itself doesn't treat as a full identity change.
  return <StudyHubApp key={user?.id ?? "signed-out"} />;
}

// Lets a floating side window (.side-windows) be picked up by its own
// titlebar/heading and dragged anywhere on screen. Starts "docked" (pos:
// null, rendered in normal flex flow by whatever CSS the caller applies);
// the first pointerdown "undocks" it by measuring its current on-screen
// rect and switching the caller over to position: fixed from that exact
// spot, so there's no jump at the moment a drag begins. Pointer Events
// (not mouse events) so touch/pen work the same way, and
// setPointerCapture keeps delivering move events to this element even if
// the cursor outruns it during a fast drag, without needing a
// window-level mousemove/mouseup listener pair to set up and tear down.
function useDraggable() {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const dragOffset = useRef<{ x: number; y: number } | null>(null);

  function onPointerDown(e: ReactPointerEvent<HTMLElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    setPos((prev) => prev ?? { x: rect.left, y: rect.top });
    dragOffset.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function onPointerMove(e: ReactPointerEvent<HTMLElement>) {
    if (!dragOffset.current) return;
    setPos({ x: e.clientX - dragOffset.current.x, y: e.clientY - dragOffset.current.y });
  }

  function onPointerUp() {
    dragOffset.current = null;
  }

  // Re-docks the window back into normal flex flow -- the global "Reset"
  // button's job, not something a user can reach via dragging itself.
  function reset() {
    setPos(null);
  }

  return { pos, onPointerDown, onPointerMove, onPointerUp, reset };
}

// One modal, parameterized by whichever gated action a Guest just tried
// to use -- not two separate modals, since the only real difference
// between them is a sentence of copy and both lead to the exact same
// signup flow. Friends doesn't trigger this anymore -- that tab's own
// disabled input/button is the whole explanation now, no click-through.
const GATE_MODAL_COPY: Record<"avatar" | "arena", string> = {
  avatar: "Create an account to customize your avatar.",
  arena: "Create an account to customize the Arena.",
};

function GuestGateModal({ trigger, onClose, onSignUp }: { trigger: "avatar" | "arena"; onClose: () => void; onSignUp: () => void }) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="panel modal-card" onClick={(e) => e.stopPropagation()}>
        <h3 className="type-heading" style={{ marginTop: 0 }}>
          {GATE_MODAL_COPY[trigger]}
        </h3>
        <p className="type-body">
          You&apos;re browsing Study-Hub as a guest. Signing up takes a minute and sets up your username, avatar, and
          check-in interval together.
        </p>
        <div style={{ display: "flex", gap: "var(--space-2, 8px)", justifyContent: "flex-end" }}>
          <button type="button" className="btn-secondary" onClick={onClose}>
            Not now
          </button>
          <button type="button" className="btn-primary" onClick={onSignUp}>
            Sign up
          </button>
        </div>
      </div>
    </div>
  );
}

// Phase 4 of the onboarding plan -- credentials only, Sign Up and Sign In
// both handled by this one component (toggled via `mode`, not two
// separate modals), using Clerk's own useSignUp()/useSignIn() rather than
// the hosted /sign-up and /sign-in pages, so either stays one continuous
// in-app flow. Avatar and check-in interval are a SEPARATE overlay (the
// first-run overlay further down, keyed off a leftover guestSession, not
// anything this component reports) rather than more steps in here --
// those two reuse the exact same state/handlers (handleSetAvatarShape
// etc., handleUpdateCheckInMinutes) the Profile tab already has, instead
// of duplicating that logic here.
function AuthModal({
  initialMode,
  onClose,
  onSignedIn,
}: {
  initialMode: "sign-up" | "sign-in";
  onClose: () => void;
  onSignedIn: () => void;
}) {
  // Both hooks are signal-based in this Clerk version, not the classic
  // isLoaded/setActive pair -- .password() resolves with only `{ error }`,
  // never the resource's resulting status in the same call. The
  // resource's OWN status/createdSessionId only become visible on a
  // later render once the underlying store updates, which is why
  // completion is driven by the two effects below watching
  // signUp?.status/signIn?.status, not by anything read directly out of
  // handleSubmit's own await.
  const { signUp } = useSignUp();
  const { signIn } = useSignIn();
  const [mode, setMode] = useState<"sign-up" | "sign-in">(initialMode);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [usernameError, setUsernameError] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [generalError, setGeneralError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (mode !== "sign-up" || signUp?.status !== "complete" || !signUp.createdSessionId) return;
    signUp.finalize().then(({ error }) => {
      if (error) setGeneralError(error.longMessage || error.message || "Could not finish creating account.");
      else onSignedIn();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, signUp?.status, signUp?.createdSessionId]);

  useEffect(() => {
    if (mode !== "sign-in" || signIn?.status !== "complete" || !signIn.createdSessionId) return;
    signIn.finalize().then(({ error }) => {
      if (error) setGeneralError(error.longMessage || error.message || "Could not sign in.");
      else onSignedIn();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, signIn?.status, signIn?.createdSessionId]);

  function clearErrors() {
    setUsernameError("");
    setPasswordError("");
    setGeneralError("");
  }

  // Clerk's error `code` follows a form_<field>_<reason> shape (e.g.
  // form_password_length_too_short, form_identifier_exists) -- routing
  // on a substring match, not an exhaustive switch over every code this
  // project doesn't control, is deliberately loose: it degrades to the
  // general error box instead of throwing if Clerk ever adds a new code
  // this doesn't recognize, rather than needing to track their full list.
  function applyError(error: { code: string; message: string; longMessage?: string } | null) {
    if (!error) return;
    const text = error.longMessage || error.message || "Something went wrong.";
    if (error.code.includes("password")) setPasswordError(text);
    else if (error.code.includes("identifier") || error.code.includes("username")) setUsernameError(text);
    else setGeneralError(text);
  }

  async function handleSubmit(e: ReactFormEvent) {
    e.preventDefault();
    if (submitting) return;
    clearErrors();
    setSubmitting(true);
    if (mode === "sign-up") {
      if (signUp) {
        // .password(), not the generic .create() -- the factor-specific
        // method Clerk's own docs recommend, and the only one whose
        // param type requires a username when there's no email on file
        // (this project's own privacy decision) rather than accepting
        // neither.
        const { error } = await signUp.password({ username, password });
        applyError(error);
      }
    } else if (signIn) {
      const { error } = await signIn.password({ identifier: username, password });
      applyError(error);
    }
    setSubmitting(false);
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="panel modal-card" onClick={(e) => e.stopPropagation()} onSubmit={handleSubmit}>
        <h3 className="type-heading" style={{ marginTop: 0, marginBottom: "var(--space-1, 4px)" }}>
          {mode === "sign-up" ? "Create your account" : "Welcome back"}
        </h3>
        <p className="type-body" style={{ marginTop: 0, color: "var(--muted)" }}>
          {mode === "sign-up"
            ? "Set a username and password to get started."
            : "Sign in to pick up where you left off."}
        </p>

        <div className="field">
          <div className="input-wrap">
            <input
              className="text-input"
              placeholder="Username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              required
            />
          </div>
          {usernameError && <div className="field-error">{usernameError}</div>}
        </div>

        <div className="field">
          <div className="input-wrap">
            <input
              className="text-input has-clear"
              type={showPassword ? "text" : "password"}
              placeholder="Password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={mode === "sign-up" ? "new-password" : "current-password"}
              required
            />
            <button
              type="button"
              className="input-clear"
              onClick={() => setShowPassword((s) => !s)}
              aria-label={showPassword ? "Hide password" : "Show password"}
            >
              {showPassword ? "🙈" : "👁"}
            </button>
          </div>
          {passwordError && <div className="field-error">{passwordError}</div>}
        </div>

        {/* There's no account-recovery flow (no email on file to send a
            reset link to, no recovery-code feature -- scoped, drafted, and
            explicitly never built this term, out of time). Forgetting this
            password means permanently losing the account, not a minor
            inconvenience, so this has to be said before the account exists,
            not discovered the first time someone needs it. */}
        {mode === "sign-up" && (
          <p className="type-label" style={{ color: "var(--muted)" }}>
            ⚠ There&apos;s no way to reset a forgotten password yet — write this down somewhere safe.
          </p>
        )}

        {generalError && (
          <div className="state-box state-error">
            <span className="state-icon">✕</span>
            {generalError}
          </div>
        )}

        <div style={{ display: "flex", gap: "var(--space-2, 8px)", justifyContent: "flex-end" }}>
          <button type="button" className="btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn-primary" disabled={submitting || !username.trim() || !password}>
            {submitting ? (mode === "sign-up" ? "Creating…" : "Signing in…") : mode === "sign-up" ? "Create account" : "Sign in"}
          </button>
        </div>

        <div style={{ textAlign: "center", marginTop: "var(--space-3, 14px)" }}>
          <button
            type="button"
            className="link-button"
            onClick={() => {
              setMode((m) => (m === "sign-up" ? "sign-in" : "sign-up"));
              clearErrors();
            }}
          >
            {mode === "sign-up" ? "Already have an account? Sign in" : "Don't have an account? Sign up"}
          </button>
        </div>
      </form>
    </div>
  );
}

function StudyHubApp() {
  const { isLoaded, isSignedIn, user } = useUser();
  const { session } = useSession();
  const createClerkSupabaseClient = useClerkSupabaseClient();

  // isSignedIn can flip true slightly before Clerk's session token is
  // actually ready, which is exactly the race that caused the friend-list
  // fetch to silently run unauthenticated after an account switch. This is
  // a plain boolean (not the `session` object itself) so effects below only
  // re-run on a true/false transition, not on every routine token refresh
  // (which hands back a new `session` object reference each time).
  const sessionReady = !!session;

  // A signed-out visitor who's actually reached the app (not a loading
  // flash) -- "/" is public now (proxy.ts) specifically so this state is
  // reachable at all instead of auth.protect() redirecting them to
  // Clerk's hosted sign-in before they ever see anything.
  const guestMode = isLoaded && !isSignedIn;

  const [joined, setJoined] = useState(false);
  const [topic, setTopic] = useState("");
  const [durationInput, setDurationInput] = useState("");
  const [status, setStatus] = useState("");
  // Which session action is currently in flight, if any. Disables both
  // buttons while not "idle" -- this is what closes the race that produced
  // an orphaned active row: clicking Stop before Start's insert has resolved
  // (currentSessionIdRef still null at that instant) meant Stop had nothing
  // to act on, silently no-opping while the insert it was supposed to undo
  // completed moments later. If the button can't be clicked mid-request,
  // that interleaving can't happen.
  //
  // Deliberately NOT a plain boolean: Presence's "sync" event for your own
  // track() call can come back (flipping `sessionActive`) before the slower
  // database write finishes, which briefly makes the component think "no
  // active session" mid-Stop and render the Start button -- with a bare
  // pending flag, that showed "Starting..." on a button you didn't click.
  // Tracking which specific action is running lets the button stay pinned
  // to the real action regardless of what Presence says in that window.
  const [sessionAction, setSessionAction] = useState<"idle" | "starting" | "stopping" | "switching">("idle");

  // Presence we're actually authorized to see: only ever populated from our
  // own channel and our friends' channels (see schema.sql) -- never from
  // anyone else's, so there's nothing to filter client-side.
  const [presenceById, setPresenceById] = useState<Record<string, Presence>>({});
  // Derived, not separately tracked: whether the Start/Stop button shows
  // "Stop" must always match what the server actually thinks our presence
  // is, or the two can drift apart (e.g. after a dropped/reconnected
  // websocket) -- which is exactly what showed "Stop" while the real
  // presence data said idle.
  const sessionActive = !!(user && presenceById[user.id]?.topic);
  const [friendIds, setFriendIds] = useState<string[]>([]);
  // Usernames for friends who've never connected this session, so they're
  // still listed (as offline) instead of only appearing once they show up
  // in presenceById. This will become the face-down card state later.
  const [friendUsernames, setFriendUsernames] = useState<Record<string, string>>({});
  // Requests waiting on THIS user's approval (recipient_id = me), and this
  // user's own outgoing requests still waiting on someone else
  // (requester_id = me) -- two different UI surfaces (an approve/deny
  // list vs. an opaque "pending" card), so kept as two separate lists
  // rather than one combined one the UI would have to re-split every render.
  const [incomingRequests, setIncomingRequests] = useState<{ id: number; requester_username: string }[]>([]);
  const [outgoingPending, setOutgoingPending] = useState<{ id: number; recipient_username: string }[]>([]);
  // The one-time "X has accepted your friend request" banner -- read
  // straight off the friend_requests realtime UPDATE event (see the
  // listener below), not persisted anywhere. Matches the rest of this
  // panel's existing semantics (the check-in reminder is also live-only,
  // not a reviewable inbox): miss it live and the only trace left is the
  // friend simply appearing in your list, same as a missed Presence event.
  const [friendAcceptedFlash, setFriendAcceptedFlash] = useState<string | null>(null);
  const [addFriendInput, setAddFriendInput] = useState("");
  const [addFriendStatus, setAddFriendStatus] = useState("");
  // Live typeahead for the add-friend input -- null means "no completed
  // search for the current input yet" (shows a "Searching…" row), distinct
  // from an empty array (searched, zero matches -- "no user with that
  // name"). Calls search_usernames (schema.sql), a function that
  // deliberately exposes more than the friends-only SELECT policy on
  // profiles would otherwise allow, by design -- see its own comment for
  // the enumeration tradeoff this accepts.
  const [usernameSuggestions, setUsernameSuggestions] = useState<string[] | null>(null);
  const [suggestionsVisible, setSuggestionsVisible] = useState(false);
  // Rendered through a portal straight into document.body (below), not as
  // a normal absolutely-positioned child of .input-wrap -- .window-chrome
  // has overflow: hidden for its own rounded-corner frame, and that clips
  // ANY descendant that visually extends past its box, including an
  // absolutely-positioned dropdown anchored deep inside it. Bug found via
  // live testing: the list was rendering, just invisible past that edge.
  // A portal escapes that ancestor's clipping entirely; position: fixed
  // plus this rect (computed from the input's own bounding box) is what
  // then places it back where it visually belongs.
  const addFriendInputWrapRef = useRef<HTMLDivElement>(null);
  const [suggestionsRect, setSuggestionsRect] = useState<{ top: number; left: number; width: number } | null>(null);

  // Arena avatar choice -- persisted on `profiles` and loaded back on
  // sign-in (see the join effect's upsert below). Defaults to the first
  // shape/color so there's always something valid to render before that
  // load resolves, or for a row that's never been customized.
  const [avatarShape, setAvatarShape] = useState<AvatarShape>(AVATAR_SHAPES[0]);
  const [avatarColor, setAvatarColor] = useState<string>(AVATAR_COLORS[0]);
  const [avatarPattern, setAvatarPattern] = useState<AvatarPattern>("none");
  // Same "client-local, resets on reload" status as the avatar picker
  // above -- a per-viewer room backdrop, not shared with anyone else's
  // view of the arena.
  const [arenaBackground, setArenaBackground] = useState<ArenaBackgroundId>(ARENA_BACKGROUNDS[0].id);

  // Arena step 2 (DEV_HISTORY.md §4 "Arena") -- where each live avatar is
  // currently wandering TO, keyed by user id. Purely local rendering
  // state, same as everything else in the arena right now: nothing here
  // is written to or read from Supabase, no server involvement at all,
  // matching the design doc's "client-local, half-autonomous idling"
  // plan exactly.
  const [arenaTargets, setArenaTargets] = useState<Record<string, { x: number; y: number }>>({});
  // A late friend's last known position while they were NOT late -- a ref,
  // not state, since it's only ever read/written inside the render loop
  // below as a plain cache (no setState, nothing to schedule a re-render
  // over). See that loop's own comment for why this exists.
  const frozenArenaPositionRef = useRef<Record<string, { x: number; y: number }>>({});
  // Arena step 3: when you last clicked inside the room, so the wander
  // effect (step 2) knows to leave YOUR OWN avatar alone for a bit after a
  // click instead of immediately overwriting it with a new random target
  // on its next tick. A ref, not state -- this is read inside a
  // setInterval callback, not rendered, so there's no reason to trigger a
  // re-render every time it changes.
  const lastOwnArenaClickRef = useRef(0);

  // Arena rotation -- press-and-drag on YOUR OWN avatar specifically (not
  // the room background, which is click-to-move's territory) spins it to
  // face wherever the cursor currently is relative to the avatar's own
  // center. Circling the mouse around it is what makes it visibly spin;
  // this isn't gesture recognition (no attempt to detect "the mouse is
  // drawing circles") -- just continuous angle-to-cursor tracking while
  // the drag is held, which produces the same effect far more robustly.
  const [avatarRotation, setAvatarRotation] = useState(0);
  // True only while a rotate-drag is actively held -- see ArenaAvatar's
  // isRotateDragging prop for why: it's what turns the sprite's own CSS
  // transition off mid-drag (1:1 cursor tracking) and back on at release
  // (so it animates back to upright instead of snapping there).
  const [isRotateDragging, setIsRotateDragging] = useState(false);
  const rotateDragRef = useRef<{ pivotX: number; pivotY: number } | null>(null);
  // The cursor's most recent position during a rotate drag -- at release,
  // handleAvatarRotateEnd checks how far THIS is from the pivot (not the
  // drag's speed) to decide whether to launch: pull the cursor far enough
  // from the avatar while spinning it, then let go, and it flies off in
  // that direction, the way letting go of a slingshot's pulled-back end
  // does -- distance at release, not velocity, is what triggers it.
  const rotateLastPosRef = useRef<{ x: number; y: number } | null>(null);
  // Points .arena-room's own element -- the launch calculation needs its
  // pixel dimensions to convert a pixel distance into the percentage
  // units arenaTargets is stored in.
  const arenaRoomRef = useRef<HTMLDivElement | null>(null);
  // Faster and more eased than the wander loop's ambient, constant-speed
  // pace while a launch is in flight, reset back afterward -- see
  // handleAvatarRotateEnd. Only ever applied to the viewer's own avatar
  // (ArenaAvatar's transitionDuration/transitionEase props are left
  // undefined, defaulting to the ambient pace, for every other avatar).
  const [ownMoveTransition, setOwnMoveTransition] = useState<{ duration: number; ease: "linear" | "easeOut" }>(
    ARENA_AMBIENT_MOVE,
  );
  // Whether a launch is currently in flight -- just a boolean now:
  // AvatarLaunchFlame no longer needs a separate angle computed for it,
  // since it's rendered as a child of the avatar's own rotate transform
  // and gets its direction from that for free (see AvatarLaunchFlame).
  const [isLaunching, setIsLaunching] = useState(false);

  // Which bottom tab is showing. Purely a view toggle -- every section below
  // still exists and still reads/writes the same state regardless of which
  // tab is active; this only changes which of them render at once. Defaults
  // to "session" so Start/Stop is the first thing a newly joined user sees,
  // matching the old single-page layout's top-to-bottom order.
  const [activeTab, setActiveTab] = useState<"session" | "friends" | "profile" | "arena">("session");

  // Per-day "View more" state for the Timeline box (DayGroupCard), keyed by
  // day.dateKey -- not reset on tab switch, so re-opening Profile remembers
  // which days you'd already expanded.
  const [expandedDays, setExpandedDays] = useState<Record<string, boolean>>({});

  // One drag state per floating side window (.side-windows) -- each is
  // independently draggable, so each needs its own pos/offset, not a
  // single shared one.
  const notifDrag = useDraggable();
  const timelineDrag = useDraggable();

  // "Reset" button: brings someone back to a known state after they've
  // dragged the floating side windows around and/or wandered to another
  // tab -- re-docks both windows and jumps back to Session, rather than
  // leaving them to manually undo whatever they did to get lost.
  function handleResetLayout() {
    notifDrag.reset();
    timelineDrag.reset();
    setActiveTab("session");
  }

  // Own check-in interval + streak display, read back from `profiles` once
  // after the upsert below. 30 is just the pre-fetch default so the UI has
  // something sane to render for the instant before that read completes --
  // it's immediately overwritten by the real value from the database, which
  // is the actual source of truth (and the only thing the daily maintenance
  // job in schema.sql ever reads).
  const [checkInMinutes, setCheckInMinutes] = useState(30);
  // The input field's raw text while being typed, kept separate from the
  // committed number above. `Number("")` evaluates to 0 in JS, so if the
  // field's value were driven straight off `checkInMinutes`, clearing it to
  // type a fresh number snapped to "0" and every following keystroke
  // appended after that stuck zero ("0" -> "02" -> "020" -> "0200") instead
  // of replacing it. A string draft lets the field show true emptiness
  // mid-edit; only onBlur parses, clamps, and commits it as a real number.
  const [checkInMinutesInput, setCheckInMinutesInput] = useState("30");
  const [currentStreak, setCurrentStreak] = useState(0);
  const [longestStreak, setLongestStreak] = useState(0);
  // First of the friend "stat card" numbers from index.html -- maintained by
  // the daily job, never computed client-side.
  const [longestSessionMinutes, setLongestSessionMinutes] = useState(0);
  // Your own completed sessions, newest first -- already covered by "users
  // can read own sessions" (schema.sql), no new RLS needed. Grouped into
  // SessionGroups for display via groupSessionLog(), not stored grouped.
  const [sessionLog, setSessionLog] = useState<SessionLogRow[]>([]);

  // Each friend's own chosen check-in interval -- needed so THEIR card can be
  // judged against THEIR setting, not a guess. Parallel to friendUsernames
  // rather than folded into it, so the existing username-only call sites
  // don't all need to change shape.
  const [friendCheckInMinutes, setFriendCheckInMinutes] = useState<Record<string, number>>({});
  const [friendLongestStreak, setFriendLongestStreak] = useState<Record<string, number>>({});
  const [friendAvatars, setFriendAvatars] = useState<
    Record<string, { shape: AvatarShape; color: string; pattern: AvatarPattern }>
  >({});

  const ownChannelRef = useRef<RealtimeChannel | null>(null);
  const friendChannelsRef = useRef<Map<string, RealtimeChannel>>(new Map());
  const supabaseRef = useRef<SupabaseClient | null>(null);
  // The current `sessions` row id (schema.sql), set on start and cleared on
  // stop -- this is what handleCheckIn and handleStop write back to. Not
  // reactive state on purpose: nothing ever needs to re-render off this
  // value changing, it's purely a handle for later writes.
  const currentSessionIdRef = useRef<string | null>(null);
  // The id shared by every task segment within the current continuous study
  // session -- set once on a genuine Start, carried forward (never
  // regenerated) across Switch Task, cleared on Stop. This is what groups
  // several `sessions` rows into "one session" in the log view and in the
  // daily job's longest-session calculation (schema.sql).
  const currentSessionGroupIdRef = useRef<string | null>(null);
  // When the OVERALL session began -- set once on a genuine Start, left
  // untouched by every Switch Task (unlike Presence's own `started_at`,
  // which intentionally updates to the current task's start so friends see
  // "LIVE · started X min ago" for whatever you're doing right now). This is
  // purely local display state for your own running total -- never broadcast
  // via Presence, so it adds nothing to the mirroring listener's payload.
  const sessionStartedAtRef = useRef<string | null>(null);
  // True for the duration of handleSwitchTask's own two writes (closing the
  // old segment, opening the new one). Bug found via live testing: the
  // sessions-changes UPDATE listener below is built to notice a session
  // ending from somewhere ELSE (another tab, the daily force-close job) and
  // self-correct -- but the OLD segment's own status flip to 'ended',
  // which Switch Task itself causes, fires that exact same UPDATE event,
  // and Realtime's own notification of it can arrive over the websocket
  // BEFORE end_session_segment's REST response even gets back to this
  // function's `await`, while currentSessionIdRef still points at the row
  // that's mid-close. The listener couldn't tell "a switch I'm already
  // handling" from "a real stop," wiped currentSessionGroupIdRef/
  // sessionStartedAtRef as if it were the latter, and nothing afterward
  // ever put them back -- Switch Task deliberately never touches either
  // (see sessionStartedAtRef's own comment), so "Total session" read as
  // freshly-started from that point on, and every later switch silently
  // no-op'd on the now-null groupId guard. This flag tells that listener
  // to stand down for exactly the window where handleSwitchTask's own
  // code is already about to leave every ref in the right state itself.
  const switchingTaskRef = useRef(false);

  // Bumped every time a new identity's setup effect runs. Unsubscribing a
  // channel doesn't guarantee an in-flight event's callback won't still fire
  // afterward -- a late update from a PREVIOUS account's channel can land
  // after a newer account has already reset state. Every callback below
  // checks its captured epoch against the current one and no-ops if a newer
  // identity has since taken over, regardless of async teardown timing.
  const epochRef = useRef(0);

  // How far this device's own clock disagrees with the server's, in ms --
  // 0 (assume correct) until the one-time server_now() fetch on sign-in
  // resolves. Every elapsed/remaining-time display that compares "now"
  // against a SERVER-set timestamp (started_at, last_checkin_at) reads
  // correctedNow() instead of a bare Date.now(), so a viewer's own wrong
  // clock no longer skews how long ago something looks like it happened --
  // this was previously the same root cause as proxy.ts's documented
  // clockSkewInMs workaround, just showing up as a wrong number on screen
  // instead of a rejected token. Purely a display correction: it never
  // touches what gets WRITTEN anywhere (those already compute from the
  // server's own now() inside the relevant RPCs, e.g. end_session_segment).
  const clockOffsetRef = useRef(0);
  function correctedNow(): number {
    return Date.now() + clockOffsetRef.current;
  }

  // re-render every 30s so "started X min ago" keeps ticking
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 30000);
    return () => clearInterval(id);
  }, []);

  // Clerk hands back a new `createClerkSupabaseClient` every time the session
  // token silently refreshes (roughly once a minute). Stash the latest one in
  // a ref instead of effect dependency arrays, so a routine token refresh
  // doesn't tear down and rejoin channels. The client itself doesn't need to
  // be recreated on refresh -- its accessToken callback fetches a fresh token
  // on every request regardless.
  const createClientRef = useRef(createClerkSupabaseClient);
  useEffect(() => {
    createClientRef.current = createClerkSupabaseClient;
  }, [createClerkSupabaseClient]);

  async function refreshFriendIds(supabase: SupabaseClient, myId: string, myEpoch: number) {
    const { data, error } = await supabase.from("friendships").select("friend_id").eq("user_id", myId);
    if (!error && data && epochRef.current === myEpoch) {
      setFriendIds(data.map((row) => row.friend_id as string));
    }
  }

  // RLS on friend_requests ("users can read requests they sent or
  // received") already scopes this to rows where myId is one side or the
  // other -- splitting into incoming/outgoing happens client-side since
  // it's the same query either way, just read differently depending on
  // which column matches.
  async function refreshFriendRequests(supabase: SupabaseClient, myId: string, myEpoch: number) {
    const { data, error } = await supabase
      .from("friend_requests")
      .select("id, requester_id, requester_username, recipient_id, recipient_username")
      .eq("status", "pending");
    if (!error && data && epochRef.current === myEpoch) {
      setIncomingRequests(
        data.filter((r) => r.recipient_id === myId).map((r) => ({ id: r.id as number, requester_username: r.requester_username as string })),
      );
      setOutgoingPending(
        data.filter((r) => r.requester_id === myId).map((r) => ({ id: r.id as number, recipient_username: r.recipient_username as string })),
      );
    }
  }

  // Completed sessions only -- the active one (if any) is already shown live
  // via Presence, no need to duplicate it here. Bounded to 50 rows: this is
  // a scrollable history view, not an export, and the existing
  // (user_id, started_at) index (schema.sql) already serves exactly this
  // shape of query.
  async function refreshSessionLog(supabase: SupabaseClient, myId: string, myEpoch: number) {
    const { data, error } = await supabase
      .from("sessions")
      .select("id, topic, started_at, ended_at, duration_minutes, status, session_group_id")
      .eq("user_id", myId)
      .neq("status", "active")
      .order("started_at", { ascending: false })
      .limit(50);
    if (!error && data && epochRef.current === myEpoch) {
      setSessionLog(data);
    }
  }

  // Once signed in: make sure our profile row exists, join our own private
  // presence channel (where we publish), and load our friend list.
  useEffect(() => {
    if (!isLoaded || !isSignedIn || !sessionReady || !user || ownChannelRef.current) return;

    epochRef.current += 1;
    const myEpoch = epochRef.current;

    const displayName = user.firstName || user.username || "Student";
    const supabase = createClientRef.current();
    supabaseRef.current = supabase;

    // Wipe every piece of state that could hold a previous account's data in
    // this same tab (e.g. signing out and into a different test account
    // without a full page reload). Audited every useState in this
    // component for this.
    setPresenceById({});
    setFriendIds([]);
    setFriendUsernames({});
    setTopic("");
    setDurationInput("");
    setJoined(false);
    setStatus("");
    setAddFriendInput("");
    setAddFriendStatus("");
    setCheckInMinutes(30);
    setCheckInMinutesInput("30");
    setCurrentStreak(0);
    setLongestStreak(0);
    setLongestSessionMinutes(0);
    setSessionLog([]);
    setFriendCheckInMinutes({});
    setFriendLongestStreak({});
    setFriendAvatars({});
    currentSessionIdRef.current = null;
    currentSessionGroupIdRef.current = null;
    sessionStartedAtRef.current = null;

    supabase
      .from("profiles")
      // Re-synced on every app open, not just once at signup -- so it
      // self-corrects if someone's traveling, with no separate "set your
      // timezone" control needed. compute_daily_streaks() (schema.sql)
      // reads this to compute each user's "yesterday" in their own local
      // day, not the server's UTC day -- a real bug found via live
      // testing, not a hypothetical one.
      .upsert({ id: user.id, username: user.username ?? user.id, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone })
      .select("check_in_minutes, current_streak, longest_streak, longest_session_minutes, avatar_shape, avatar_color, avatar_pattern")
      .single()
      .then(({ data, error }) => {
        if (epochRef.current !== myEpoch) return;
        if (error || !data) {
          // Was previously swallowed entirely -- if this upsert ever
          // fails (an RLS/grant rejection, a trigger error, anything),
          // every piece of state below silently stayed at its stale
          // default with zero indication why. Logging it is what turns
          // "the streak just never updates" into an actually diagnosable
          // error instead of a mystery. Logging the specific fields, not
          // the raw error object -- PostgrestError instances don't always
          // show their own properties through console.error's default
          // object formatting (Next's dev overlay showed "{}" for this
          // exact object), even though message/details/hint/code are
          // genuinely there on it.
          console.error("profiles upsert failed:", {
            message: error?.message,
            details: error?.details,
            hint: error?.hint,
            code: error?.code,
          });
          return;
        }
        setCheckInMinutes(data.check_in_minutes);
        setCheckInMinutesInput(String(data.check_in_minutes));
        setCurrentStreak(data.current_streak);
        setLongestStreak(data.longest_streak);
        setLongestSessionMinutes(data.longest_session_minutes);
        // Bug found via live testing: avatarShape/avatarColor/avatarPattern
        // (below) were write-only -- handleSetAvatarShape/Color/Pattern
        // persisted a pick to this same `profiles` row, but nothing ever
        // read it back, so every fresh sign-in/reload silently reset your
        // OWN view of your own avatar to this component's hardcoded
        // defaults regardless of what you'd actually picked and saved
        // (your own render path always uses local avatarShape/Color/Pattern
        // state directly, never a fetch, so it never noticed the DB
        // disagreed). The `|| undefined` guards a row that's never had any
        // of these three set (a profile created before this feature
        // existed, or simply never customized) -- an explicit null
        // shouldn't overwrite this component's own sensible defaults.
        if (data.avatar_shape) setAvatarShape(data.avatar_shape as AvatarShape);
        if (data.avatar_color) setAvatarColor(data.avatar_color as string);
        if (data.avatar_pattern) setAvatarPattern(data.avatar_pattern as AvatarPattern);
      });

    // One-time clock-offset calibration (see clockOffsetRef's own comment).
    // Doesn't need to be exact to the millisecond -- this is correcting for
    // a wrong system clock (minutes, sometimes more), not network latency
    // (milliseconds), so the round-trip time this single request took is
    // noise well below what it's meant to fix.
    supabase.rpc("server_now").then(({ data, error }) => {
      if (error || !data || epochRef.current !== myEpoch) return;
      const offset = new Date(data).getTime() - Date.now();
      // Scoped specifically while reviewing this change: an unparseable
      // `data` (malformed, unexpected shape) would make `offset` NaN, which
      // would then poison every single calculation that reads
      // clockOffsetRef from here on -- not a visible "NaN min" everywhere
      // (survivable), but isLateFor's `NaN > threshold` is always false,
      // which would silently stop the check-in reminder from ever firing
      // for anyone, with no error to notice. Guarded so a bad response
      // just leaves the offset at its safe default (0) instead.
      if (Number.isFinite(offset)) clockOffsetRef.current = offset;
    });

    const channel = supabase.channel(presenceTopic(user.id), {
      config: { private: true, presence: { key: user.id } },
    });
    ownChannelRef.current = channel;

    channel.on("presence", { event: "sync" }, () => {
      if (epochRef.current !== myEpoch) return;
      const state = channel.presenceState<Presence>();
      const mine = pickCurrentMeta(state[user.id]);
      setPresenceById((prev) => {
        if (mine) return { ...prev, [user.id]: mine };
        const next = { ...prev };
        delete next[user.id];
        return next;
      });
    });

    channel.subscribe(async (subStatus) => {
      if (epochRef.current !== myEpoch) return;
      setStatus("connection: " + subStatus);
      if (subStatus === "SUBSCRIBED") {
        // Presence never survives a dropped connection or a page refresh on
        // its own -- reconnecting always looks identical to signing in fresh,
        // even if `sessions` still has a row that was never cleanly closed
        // (crashed tab, lost wifi, closed the lid). Reconcile with the
        // durable record before deciding what to publish, so a reconnect
        // resumes the real session instead of silently abandoning it.
        //
        // Only runs when we don't already know about an active session
        // (currentSessionIdRef is still null) -- if this same channel
        // reconnects again later in this mount's lifetime, there's nothing
        // to redo. This never runs for, and has no effect on, actually
        // starting a new session: handleStart() below is a separate,
        // user-triggered path untouched by this.
        //
        // Known, accepted gap: the optional self-set duration timer only
        // ever lived in Presence, never in `sessions` -- a resumed session
        // comes back with its topic and start time intact, but not that
        // timer. Not worth a new column just to preserve it across reconnects.
        if (!currentSessionIdRef.current) {
          const { data: existing } = await supabase
            .from("sessions")
            .select("id, topic, started_at, last_checkin_at, session_group_id")
            .eq("user_id", user.id)
            .eq("status", "active")
            .order("started_at", { ascending: false })
            .limit(1)
            .maybeSingle();

          if (existing) {
            currentSessionIdRef.current = existing.id;
            currentSessionGroupIdRef.current = existing.session_group_id;
            // existing.started_at is only the current task segment's start --
            // if this session already had a Switch Task before this reload,
            // the group's true start is earlier. There's no way to know that
            // without asking: session_group_id is a random uuid, not a
            // timestamp.
            sessionStartedAtRef.current = await fetchSessionGroupStart(supabase, existing.session_group_id);
            // Bug found via live testing: this correctly resumed the real
            // session (Presence, the refs) but never touched the input's
            // own local state, so after a reconnect the box sat empty --
            // reading exactly like the current task had been forgotten --
            // while the session kept running underneath it, LIVE badge,
            // timer, and all.
            setTopic(existing.topic ?? "");
            await channel.track({
              name: displayName,
              topic: existing.topic,
              started_at: existing.started_at,
              duration_minutes: null,
              last_checkin_at: existing.last_checkin_at,
            });
            setJoined(true);
            return;
          }
        }

        await channel.track({ name: displayName, topic: null, started_at: null, duration_minutes: null, last_checkin_at: null });
        setJoined(true);
      }
    });

    refreshFriendIds(supabase, user.id, myEpoch);
    refreshFriendRequests(supabase, user.id, myEpoch);
    refreshSessionLog(supabase, user.id, myEpoch);

    const friendChannels = friendChannelsRef.current;
    return () => {
      channel.unsubscribe();
      ownChannelRef.current = null;
      friendChannels.forEach((c) => c.unsubscribe());
      friendChannels.clear();
    };
    // Deliberately keyed on user?.id (not the whole `user` object, which can
    // get a new reference without the id changing) and on sessionReady's
    // true/false transitions (not on `session` itself, which gets a new
    // reference on every routine token refresh). Either would cause this to
    // tear down and rejoin every channel far more often than intended.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded, isSignedIn, sessionReady, user?.id]);

  // Live-update our friend list the moment someone adds OR removes us,
  // instead of only picking it up on next page load. Relies on the "users
  // can read their own friendships" RLS policy in schema.sql -- Postgres
  // Changes only ever delivers rows that policy already lets this user
  // select.
  useEffect(() => {
    const supabase = supabaseRef.current;
    if (!supabase || !user || !sessionReady) return;
    const myEpoch = epochRef.current;

    const changes = supabase
      .channel(`friendships-changes:${user.id}`)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "friendships", filter: `user_id=eq.${user.id}` },
        (payload) => {
          if (epochRef.current !== myEpoch) return;
          const newFriendId = payload.new.friend_id as string;
          setFriendIds((prev) => (prev.includes(newFriendId) ? prev : [...prev, newFriendId]));
        },
      )
      .on(
        "postgres_changes",
        { event: "DELETE", schema: "public", table: "friendships", filter: `user_id=eq.${user.id}` },
        (payload) => {
          if (epochRef.current !== myEpoch) return;
          // Fires on the removed friend's own client the instant the other
          // person removes them. Deliberately silent -- dropFriendLocally
          // only updates state (the entry just disappears from the list),
          // no toast/message saying they were removed.
          const removedFriendId = payload.old.friend_id as string;
          dropFriendLocally(removedFriendId);
        },
      )
      .subscribe();

    return () => {
      changes.unsubscribe();
    };
    // See the join effect above for why user?.id/sessionReady, not user/session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded, isSignedIn, sessionReady, user?.id]);

  // Live updates for friend_requests -- two separate filters, not one,
  // because Postgres Changes' `filter` option is a single column equality
  // and this table's own RLS policy is an OR across two columns
  // (requester_id = me or recipient_id = me). Recipient-side events are
  // "a request arrived, or I/another of my own tabs responded to one";
  // requester-side is "mine got answered," which is also what drives the
  // "accepted" flash -- read straight off this UPDATE, not a separate
  // notifications table (see schema.sql's comment on the same tradeoff).
  useEffect(() => {
    const supabase = supabaseRef.current;
    if (!supabase || !user || !sessionReady) return;
    const myEpoch = epochRef.current;

    const changes = supabase
      .channel(`friend-requests-changes:${user.id}`)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "friend_requests", filter: `recipient_id=eq.${user.id}` },
        (payload) => {
          if (epochRef.current !== myEpoch) return;
          const row = payload.new as { id: number; requester_username: string; status: string };
          if (row.status !== "pending") return;
          setIncomingRequests((prev) => (prev.some((r) => r.id === row.id) ? prev : [...prev, { id: row.id, requester_username: row.requester_username }]));
        },
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "friend_requests", filter: `recipient_id=eq.${user.id}` },
        (payload) => {
          if (epochRef.current !== myEpoch) return;
          // Covers responding from a different tab/device -- the row this
          // tab is still showing as "pending" just got resolved elsewhere.
          const row = payload.new as { id: number; status: string };
          if (row.status !== "pending") {
            setIncomingRequests((prev) => prev.filter((r) => r.id !== row.id));
          }
        },
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "friend_requests", filter: `requester_id=eq.${user.id}` },
        (payload) => {
          if (epochRef.current !== myEpoch) return;
          const row = payload.new as { id: number; status: string; recipient_username: string };
          setOutgoingPending((prev) => prev.filter((r) => r.id !== row.id));
          if (row.status === "accepted") {
            setFriendAcceptedFlash(row.recipient_username);
            refreshFriendIds(supabase, user.id, myEpoch);
          }
        },
      )
      .subscribe();

    return () => {
      changes.unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded, isSignedIn, sessionReady, user?.id]);

  // Bug found via live testing: a friend's avatar (and username/check-in
  // interval/longest streak) was fetched exactly once, the moment they
  // first appeared in friendIds, and never again -- so if they changed
  // their avatar shape/color/pattern AFTER that, every friend who already
  // had them added kept rendering the stale snapshot from that first
  // fetch forever, with no reload short of removing and re-adding them.
  // No `filter` here, unlike every other listener in this file -- Postgres
  // Changes' filter is a single column equality, and there's no single
  // column that means "is one of my friends." Subscribing to every UPDATE
  // on the table and letting RLS ("users can read own and friends
  // profiles") decide what's actually delivered reuses the exact
  // guarantee the friendships/sessions listeners already document: this
  // can never receive a stranger's row, only your own or a friend's.
  // Your own row's update is skipped here on purpose -- handleSetAvatar*
  // already updates your local state directly and faster than a realtime
  // round-trip would.
  useEffect(() => {
    const supabase = supabaseRef.current;
    if (!supabase || !user || !sessionReady) return;
    const myEpoch = epochRef.current;

    const changes = supabase
      .channel(`profiles-changes:${user.id}`)
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "profiles" },
        (payload) => {
          if (epochRef.current !== myEpoch) return;
          const row = payload.new as {
            id: string;
            username: string;
            check_in_minutes: number;
            longest_streak: number;
            avatar_shape: AvatarShape;
            avatar_color: string;
            avatar_pattern: AvatarPattern;
          };
          if (row.id === user.id) return;
          setFriendUsernames((prev) => ({ ...prev, [row.id]: row.username }));
          setFriendCheckInMinutes((prev) => ({ ...prev, [row.id]: row.check_in_minutes }));
          setFriendLongestStreak((prev) => ({ ...prev, [row.id]: row.longest_streak }));
          setFriendAvatars((prev) => ({
            ...prev,
            [row.id]: { shape: row.avatar_shape, color: row.avatar_color, pattern: row.avatar_pattern },
          }));
        },
      )
      .subscribe();

    return () => {
      changes.unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded, isSignedIn, sessionReady, user?.id]);

  // Reacts to this user's OWN sessions changing, from any tab or source --
  // not just this one. Two directions, both needed:
  //
  // 1) INSERT: another tab started a session. Presence metas belong to
  //    whichever specific connection tracked them, not to "the account" as a
  //    whole -- if only the tab that called handleStart has the topic on its
  //    own meta, closing THAT ONE tab removes it entirely, even while a
  //    second tab is still open and would otherwise show it as live. Every
  //    tab mirroring the same topic onto its own meta means the live status
  //    only disappears once every tab showing it is gone, not just the one
  //    that happened to start it. Skips re-tracking if this tab is the one
  //    that created the row in the first place (already handled in
  //    handleStart) -- this only matters for every OTHER open tab.
  //
  // 2) UPDATE: the active session got closed by something other than this
  //    tab -- another tab's Stop, or the daily maintenance job force-closing
  //    it. Without this, a tab that wasn't the one that closed it would keep
  //    broadcasting "live" indefinitely, since nothing else can reach into
  //    its own open Presence connection to clear it.
  //
  // Relies on "users can read own sessions" (schema.sql) the same way the
  // friendships listener above relies on its own read policy -- Postgres
  // Changes only ever delivers rows this user's own RLS already lets them
  // select, so this can never reveal another user's session activity.
  useEffect(() => {
    const supabase = supabaseRef.current;
    if (!supabase || !user || !sessionReady) return;
    const myEpoch = epochRef.current;
    const displayName = user.firstName || user.username || "Student";

    const sessionChanges = supabase
      .channel(`sessions-changes:${user.id}`)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "sessions", filter: `user_id=eq.${user.id}` },
        async (payload) => {
          if (epochRef.current !== myEpoch) return;
          const row = payload.new as {
            id: string;
            topic: string | null;
            started_at: string;
            last_checkin_at: string;
            session_group_id: string;
          };
          if (row.id === currentSessionIdRef.current) return; // this tab already knows -- it's the one that started it
          // A different group than this tab was already tracking (or none)
          // means this is the first segment this tab has seen of this
          // session -- find the group's TRUE start rather than assuming
          // this row's own started_at is it, since a sibling tab could have
          // already switched tasks before this one ever noticed the session.
          if (row.session_group_id !== currentSessionGroupIdRef.current) {
            sessionStartedAtRef.current = await fetchSessionGroupStart(supabase, row.session_group_id);
          }
          currentSessionIdRef.current = row.id;
          currentSessionGroupIdRef.current = row.session_group_id;
          // Same gap as the two resume paths elsewhere in this file --
          // this mirrors the topic into Presence for every open tab, but
          // never into this specific tab's own input state.
          setTopic(row.topic ?? "");
          const channel = ownChannelRef.current;
          channel?.track({
            name: displayName,
            topic: row.topic,
            started_at: row.started_at,
            duration_minutes: null, // the optional self-set timer only ever lived in Presence on the originating tab, never persisted -- same known gap as the reconnect-reconciliation path
            last_checkin_at: row.last_checkin_at,
          });
        },
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "sessions", filter: `user_id=eq.${user.id}` },
        (payload) => {
          if (epochRef.current !== myEpoch) return;
          // Bug found via live testing: handleSwitchTask's own close of the
          // OLD segment fires this exact event, and it can arrive over the
          // websocket before handleSwitchTask's own awaited RPC call even
          // returns -- at that instant currentSessionIdRef still points at
          // the row being closed, so the guard below couldn't tell this
          // apart from a real stop elsewhere. switchingTaskRef is true for
          // exactly handleSwitchTask's own two writes; standing down here
          // leaves every ref for that function's own code to set correctly
          // when it finishes, instead of wiping currentSessionGroupIdRef/
          // sessionStartedAtRef out from under it mid-flight.
          if (switchingTaskRef.current) return;
          const row = payload.new as { id: string; status: string };
          if (row.status === "active" || row.id !== currentSessionIdRef.current) return;
          currentSessionIdRef.current = null;
          currentSessionGroupIdRef.current = null; // a real stop/force-close elsewhere -- nothing left to self-correct from
          sessionStartedAtRef.current = null;
          const channel = ownChannelRef.current;
          channel?.track({ name: displayName, topic: null, started_at: null, duration_minutes: null, last_checkin_at: null });
          // Covers the cases a direct call in handleStop/handleSwitchTask
          // can't: another tab closing it, or the daily job force-closing it
          // while this tab is just watching.
          refreshSessionLog(supabase, user.id, myEpoch);
        },
      )
      .subscribe();

    return () => {
      sessionChanges.unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoaded, isSignedIn, sessionReady, user?.id]);

  // So a friend who's never connected this session still shows up (as
  // offline) instead of only appearing once presenceById has data for them.
  useEffect(() => {
    const supabase = supabaseRef.current;
    const missing = friendIds.filter((id) => !(id in friendUsernames));
    if (!supabase || missing.length === 0) return;
    const myEpoch = epochRef.current;

    supabase
      .from("profiles")
      .select("id, username, check_in_minutes, longest_streak, avatar_shape, avatar_color, avatar_pattern")
      .in("id", missing)
      .then(({ data, error }) => {
        if (error || !data || epochRef.current !== myEpoch) return;
        setFriendUsernames((prev) => {
          const next = { ...prev };
          for (const row of data) next[row.id] = row.username;
          return next;
        });
        setFriendCheckInMinutes((prev) => {
          const next = { ...prev };
          for (const row of data) next[row.id] = row.check_in_minutes;
          return next;
        });
        setFriendLongestStreak((prev) => {
          const next = { ...prev };
          for (const row of data) next[row.id] = row.longest_streak;
          return next;
        });
        setFriendAvatars((prev) => {
          const next = { ...prev };
          for (const row of data)
            next[row.id] = {
              shape: row.avatar_shape as AvatarShape,
              color: row.avatar_color as string,
              pattern: row.avatar_pattern as AvatarPattern,
            };
          return next;
        });
      });
  }, [friendIds, friendUsernames]);

  // Open one private, read-only channel per friend so we can see their
  // status -- this only works because schema.sql's RLS policies authorize us
  // specifically as their friend; anyone else's subscribe attempt is refused
  // by Supabase itself, not just hidden in this UI.
  useEffect(() => {
    const supabase = supabaseRef.current;
    if (!supabase) return;
    const myEpoch = epochRef.current;

    for (const friendId of friendIds) {
      if (friendChannelsRef.current.has(friendId)) continue;

      const channel = supabase.channel(presenceTopic(friendId), {
        config: { private: true },
      });
      friendChannelsRef.current.set(friendId, channel);

      channel.on("presence", { event: "sync" }, () => {
        if (epochRef.current !== myEpoch) return;
        const state = channel.presenceState<Presence>();
        const theirs = pickCurrentMeta(state[friendId]);
        setPresenceById((prev) => {
          // "sync" also fires when they disconnect/sign out -- theirs will
          // be undefined in that case, and the entry must be removed, not
          // left untouched, or they'd stay stuck looking live forever.
          if (theirs) return { ...prev, [friendId]: theirs };
          const next = { ...prev };
          delete next[friendId];
          return next;
        });
      });

      // Arena step 4 (DEV_HISTORY.md §4 "Arena"): the authoritative source for
      // this friend's arena position -- their own browser sends this
      // whenever their own position actually changes (the broadcast
      // effect above). This is the receiving half of that same pair; it's
      // what makes the wander effect above safe to scope to only your own
      // id, instead of every friend having to be locally (and
      // inconsistently) hallucinated by each viewer.
      channel.on("broadcast", { event: "arena-move" }, (msg) => {
        if (epochRef.current !== myEpoch) return;
        setArenaTargets((prev) => ({ ...prev, [friendId]: msg.payload as { x: number; y: number } }));
      });

      channel.subscribe();
    }
  }, [friendIds]);

  // Resolves the real session id on demand instead of only ever trusting the
  // local ref. A second tab or device for the same account shares Presence's
  // key but has its OWN independent `currentSessionIdRef` -- if it was
  // already open (or just never ran the reconnect reconciliation) before
  // another tab started a session, its ref stays null even though Presence
  // shows "live" for the shared key. Without this, clicking Stop or
  // answering a check-in from that tab silently finds nothing to act on.
  // Querying the database instead of trying to keep two tabs' local refs in
  // sync directly is the simpler fix: the database is already the one
  // thing both tabs can always consult, so there's nothing new to keep
  // synchronized.
  async function resolveCurrentSessionId(supabase: SupabaseClient, userId: string): Promise<string | null> {
    if (currentSessionIdRef.current) return currentSessionIdRef.current;
    const { data } = await supabase
      .from("sessions")
      .select("id, session_group_id")
      .eq("user_id", userId)
      .eq("status", "active")
      .order("started_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (data) {
      currentSessionIdRef.current = data.id;
      currentSessionGroupIdRef.current = data.session_group_id; // picked up here too, not just at mount -- Switch Task from a tab that only ever resolved lazily still needs the right group to carry forward
    }
    return data?.id ?? null;
  }

  // Finds when a session GROUP actually began, not just the current task
  // segment's own started_at -- needed whenever a tab is picking up a
  // session mid-task (resuming after a refresh, or a brand-new tab's first
  // mirror of an already-switched session) and has no other way to know the
  // true start. `session_group_id` is a random uuid, not a timestamp, so
  // there's no way to derive this without asking the database.
  async function fetchSessionGroupStart(supabase: SupabaseClient, groupId: string): Promise<string | null> {
    const { data } = await supabase
      .from("sessions")
      .select("started_at")
      .eq("session_group_id", groupId)
      .order("started_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    return data?.started_at ?? null;
  }

  // Which gated action a Guest just tried to use -- null means the modal
  // is closed. An overlay, not a redirect, per the explicit choice to
  // keep a Guest on the same screen rather than yanking them to a
  // separate sign-up page the instant they touch something gated.
  const [gateModalTrigger, setGateModalTrigger] = useState<"avatar" | "arena" | null>(null);
  // Phase 4 of the onboarding plan -- just the credentials modal's own
  // open/closed state. There is deliberately no separate
  // "showFirstRunSetup" flag: the first overlay further down is gated on
  // `joined && !!guestSession` instead, a durable condition (localStorage
  // survives) rather than a one-shot in-memory flag. Bug found via live
  // testing: completing signup changes `user.id`, which is exactly the
  // identity change that makes <StudyHubApp key={user?.id}> (the Home
  // wrapper above) remount this whole component from scratch -- any
  // plain useState flag set right before that point (there was one here)
  // gets wiped before anything ever reads it. Keying the overlay off
  // guestSession itself means it reappears correctly on the fresh mount
  // regardless, since that data was never in React state to lose.
  // null = closed; otherwise which mode AuthModal should open in --
  // Sign Up from a gated action/the Profile tab's prompt, Sign In from
  // the Guest topbar's own button.
  const [authModalMode, setAuthModalMode] = useState<"sign-up" | "sign-in" | null>(null);

  // Guest mode (onboarding plan): a signed-out visitor can still start a
  // session, but nothing about it touches Supabase -- there's no account
  // row for it to belong to yet. Kept in localStorage, not just React
  // state, so it survives a refresh the same way a signed-in session
  // survives via the database. Shaped loosely like a real `sessions` row
  // on purpose (topic/startedAt/endedAt) so migrating it into a real row
  // on signup (not yet built) is a straightforward mapping, not a
  // redesign. Deliberately simpler than the real flow -- one task per
  // guest session, no Switch Task -- since the actual ask was "let them
  // try studying," not replicate every signed-in feature before they
  // have an account at all.
  const GUEST_SESSION_KEY = "study-hub-guest-session";
  // Lazy initializer, not an effect -- this is a one-time synchronous
  // read, not a subscription to anything external, so there's nothing to
  // "synchronize" on every render the way an effect implies. Guarded for
  // SSR: "use client" components still render once on the server first,
  // where window doesn't exist at all.
  const [guestSession, setGuestSession] = useState<{ topic: string; startedAt: string; endedAt: string | null } | null>(
    () => {
      if (typeof window === "undefined") return null;
      try {
        const raw = window.localStorage.getItem(GUEST_SESSION_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch {
        // Corrupt/unparseable localStorage value -- treat it the same as
        // "no guest session yet" rather than letting a JSON.parse throw
        // block the rest of the app from rendering.
        return null;
      }
    },
  );

  function persistGuestSession(next: { topic: string; startedAt: string; endedAt: string | null } | null) {
    setGuestSession(next);
    if (next) window.localStorage.setItem(GUEST_SESSION_KEY, JSON.stringify(next));
    else window.localStorage.removeItem(GUEST_SESSION_KEY);
  }

  function handleGuestStart() {
    const chosenTopic = topic.trim() || "studying";
    persistGuestSession({ topic: chosenTopic, startedAt: new Date().toISOString(), endedAt: null });
  }

  function handleGuestStop() {
    if (!guestSession) return;
    // Kept (not cleared) so a later signup flow has a completed session
    // to migrate -- only a genuinely NEW Start overwrites it.
    persistGuestSession({ ...guestSession, endedAt: new Date().toISOString() });
  }

  // Closes the first-run setup overlay, whether the user actually
  // customized anything or hit "Skip for now" -- migrating the guest
  // session happens either way, since that's real time they already
  // spent studying, independent of whether they bothered picking an
  // avatar.
  async function finishFirstRunSetup() {
    const supabase = supabaseRef.current;
    const channel = ownChannelRef.current;
    if (supabase && user && guestSession) {
      const { data, error } = await supabase.rpc("migrate_guest_session", {
        p_topic: guestSession.topic,
        p_started_at: guestSession.startedAt,
        p_ended_at: guestSession.endedAt,
      });
      if (error) {
        console.error("migrate_guest_session failed:", {
          message: error.message,
          details: error.details,
          hint: error.hint,
          code: error.code,
        });
      } else if (data?.status === "active" && channel) {
        // Still running at signup -- wire it up as the real live session
        // right now, same shape as the reconnect-reconciliation path
        // elsewhere in this file, instead of leaving them to click Start
        // again for something that's already going.
        currentSessionIdRef.current = data.id;
        currentSessionGroupIdRef.current = data.session_group_id;
        sessionStartedAtRef.current = data.started_at;
        await channel.track({
          name: user.firstName || user.username || "Student",
          topic: data.topic,
          started_at: data.started_at,
          duration_minutes: null,
          last_checkin_at: data.last_checkin_at,
        });
      } else {
        refreshSessionLog(supabase, user.id, epochRef.current);
      }
    }
    // Clearing guestSession is also what hides the overlay -- its render
    // condition is `joined && !!guestSession`, not a separate flag.
    persistGuestSession(null);
  }

  async function handleStart() {
    // Re-entry guard: without this, clicking Stop before this request
    // resolves finds currentSessionIdRef still null and silently no-ops,
    // orphaning whatever row this insert is about to create. See the
    // declaration above for the full story.
    if (sessionAction !== "idle") return;
    const channel = ownChannelRef.current;
    const supabase = supabaseRef.current;
    const displayName = user?.firstName || user?.username || "Student";
    if (!channel || !user || !supabase) return;
    const chosenTopic = topic.trim() || "studying";
    const parsedDuration = parseInt(durationInput, 10);
    // The optional self-set countdown timer -- Presence-only, never stored in
    // `sessions` (that table's own duration_minutes is a generated column
    // computed from timestamps once a session ends, a different thing that
    // happens to share a name).
    const timerMinutes = Number.isFinite(parsedDuration) && parsedDuration > 0 ? parsedDuration : null;

    setSessionAction("starting");
    try {
      // Insert first, track second -- Presence always publishes exactly what
      // the durable row says, so the two can never drift apart, including in
      // the race-fallback below, which resumes someone else's winning insert
      // using this same shape.
      const { data, error } = await supabase
        .from("sessions")
        .insert({ user_id: user.id, topic: chosenTopic }) // session_group_id omitted -- defaults to a fresh uuid (schema.sql), since this is a genuinely new session, never a task switch
        .select("id, topic, started_at, last_checkin_at, session_group_id")
        .single();

      if (error) {
        // 23505 = unique_violation on sessions_one_active_per_user
        // (schema.sql). Most likely cause: another tab/device for this
        // account won a race to start a session first (the open
        // multi-tab/multi-device question). Resume that one instead of
        // leaving Presence about to show "live" with no real row behind it.
        if (error.code === "23505") {
          const { data: existing } = await supabase
            .from("sessions")
            .select("id, topic, started_at, last_checkin_at, session_group_id")
            .eq("user_id", user.id)
            .eq("status", "active")
            .order("started_at", { ascending: false })
            .limit(1)
            .maybeSingle();
          if (existing) {
            currentSessionIdRef.current = existing.id;
            currentSessionGroupIdRef.current = existing.session_group_id;
            // The winning tab may have already switched tasks before this
            // one ever saw the session -- existing.started_at is only the
            // CURRENT segment's start, not necessarily when the group began.
            sessionStartedAtRef.current = await fetchSessionGroupStart(supabase, existing.session_group_id);
            // Same fix as the reconnect path above -- this tab lost the
            // race to start a session, resumed the winning tab's instead,
            // but the input never reflected what it actually resumed.
            setTopic(existing.topic ?? "");
            await channel.track({
              name: displayName,
              topic: existing.topic,
              started_at: existing.started_at,
              duration_minutes: timerMinutes,
              last_checkin_at: existing.last_checkin_at,
            });
          }
        }
        return;
      }

      currentSessionIdRef.current = data.id;
      currentSessionGroupIdRef.current = data.session_group_id;
      sessionStartedAtRef.current = data.started_at; // a genuine new start -- this first segment's own start IS the group's start

      // schema.sql's sessions_bump_streak trigger already advanced
      // current_streak/longest_streak the instant the insert above landed
      // if today is a new day -- re-read it now instead of guessing
      // client-side, so this screen and every friend's screen agree on
      // the same number immediately rather than only once tomorrow's
      // batch job catches up (bug found via live testing: a client-side
      // "assume +1" estimate used to paper over this, which is exactly
      // what caused self's and a friend's screens to disagree).
      const { data: streakRow } = await supabase
        .from("profiles")
        .select("current_streak, longest_streak")
        .eq("id", user.id)
        .single();
      if (streakRow) {
        setCurrentStreak(streakRow.current_streak);
        setLongestStreak(streakRow.longest_streak);
      }

      await channel.track({
        name: displayName,
        topic: data.topic,
        started_at: data.started_at,
        duration_minutes: timerMinutes,
        last_checkin_at: data.last_checkin_at,
      });
    } finally {
      // finally, not just end-of-function -- guarantees the button
      // re-enables even if something above throws, instead of leaving it
      // stuck disabled forever.
      setSessionAction("idle");
    }
  }

  async function handleStop() {
    if (sessionAction !== "idle") return;
    const channel = ownChannelRef.current;
    const supabase = supabaseRef.current;
    const displayName = user?.firstName || user?.username || "Student";
    if (!channel || !user || !supabase) return;

    setSessionAction("stopping");
    try {
      await channel.track({ name: displayName, topic: null, started_at: null, duration_minutes: null, last_checkin_at: null });

      const sessionId = await resolveCurrentSessionId(supabase, user.id);
      if (sessionId) {
        // end_session_segment (schema.sql) computes ended_at from the
        // SERVER's own clock, not this machine's -- a wrong local clock
        // used to make the equivalent direct .update({ended_at: ...})
        // call silently fail its own RLS check and leave the row stuck
        // 'active' forever (bug found via live testing). Also guards
        // against a second, redundant Stop (e.g. from another tab that
        // already closed this same session) the same way: status='active'
        // is part of the function's own WHERE clause, so re-running this
        // on an already-ended row just returns null instead of
        // overwriting ended_at with a later timestamp.
        const { data: closedRow, error: closeError } = await supabase.rpc("end_session_segment", {
          p_session_id: sessionId,
        });
        if (closeError || !closedRow?.id) {
          console.error("end_session_segment failed:", {
            message: closeError?.message,
            details: closeError?.details,
            hint: closeError?.hint,
            code: closeError?.code,
          });
        }
        currentSessionIdRef.current = null;
        currentSessionGroupIdRef.current = null;
        sessionStartedAtRef.current = null;
        if (closedRow?.id) {
          refreshSessionLog(supabase, user.id, epochRef.current); // immediate, not waiting on the realtime echo back to this same tab
        }
      }
    } finally {
      setSessionAction("idle");
    }
  }

  // Switches the current task without ending the overall study session:
  // closes the current `sessions` row exactly like handleStop does, then
  // immediately opens a new one carrying the SAME session_group_id forward
  // instead of letting it default to a fresh one (schema.sql) -- that shared
  // id is what groups both rows into "one session" with two task segments in
  // the log view and in the daily job's longest-session calculation, rather
  // than two unrelated short sessions. Deliberately does NOT touch
  // sessionStartedAtRef -- that's the whole point of it being a separate ref
  // from Presence's own started_at, which this function DOES update on every
  // switch.
  async function handleSwitchTask() {
    if (sessionAction !== "idle") return;
    const channel = ownChannelRef.current;
    const supabase = supabaseRef.current;
    const displayName = user?.firstName || user?.username || "Student";
    if (!channel || !user || !supabase) return;
    const newTopic = topic.trim();
    const mine = presenceById[user.id];
    if (!newTopic || !mine?.topic || newTopic === mine.topic) return; // nothing to switch to, or switching to the same task -- both no-ops
    const groupId = currentSessionGroupIdRef.current;
    if (!groupId) return; // not actually in a session

    setSessionAction("switching");
    switchingTaskRef.current = true;
    try {
      const oldSessionId = await resolveCurrentSessionId(supabase, user.id);
      // If the database doesn't actually agree an active session exists,
      // something's already inconsistent (a race, a stale Presence read) --
      // better to stop here than insert a new row that could either collide
      // with sessions_one_active_per_user or silently start an orphaned group.
      if (!oldSessionId) return;
      // Checking the result here, not just firing the update, is the actual
      // fix for a real bug this surfaced: a switch that silently matched zero
      // rows (a stale ref, a race) used to go on to insert a new segment
      // anyway, leaving the "old" row open until something else -- a later,
      // unrelated action -- eventually closed it with a timestamp that had
      // nothing to do with when the switch actually happened. Bailing out
      // here instead, and clearing the ref so the next action re-resolves
      // from the database rather than trusting a ref that was just proven
      // wrong.
      // end_session_segment (schema.sql) computes ended_at from the
      // SERVER's own clock -- see the comment on it, and on handleStop's
      // identical call, for the live-tested bug this avoids (a wrong
      // local clock silently failing the RLS check on a direct
      // .update({ended_at: ...}) call and leaving the row stuck active).
      const { data: closedRow, error: closeError } = await supabase.rpc("end_session_segment", {
        p_session_id: oldSessionId,
      });
      currentSessionIdRef.current = null;
      if (closeError || !closedRow?.id) {
        console.error("end_session_segment failed:", {
          message: closeError?.message,
          details: closeError?.details,
          hint: closeError?.hint,
          code: closeError?.code,
        });
        return;
      }
      refreshSessionLog(supabase, user.id, epochRef.current); // the just-closed task segment should show up right away, not wait on the realtime echo

      const { data, error } = await supabase
        .from("sessions")
        .insert({ user_id: user.id, topic: newTopic, session_group_id: groupId }) // explicit, not the default -- this is what keeps it in the same group instead of starting a new one
        .select("id, topic, started_at, last_checkin_at")
        .single();
      if (error || !data) return; // leaves Presence idle rather than guessing -- same conservative failure mode as the rest of this file

      currentSessionIdRef.current = data.id;
      await channel.track({
        name: displayName,
        topic: data.topic,
        started_at: data.started_at,
        duration_minutes: mine.duration_minutes, // carries the same optional timer forward, same as it already survives a check-in
        last_checkin_at: data.last_checkin_at,
      });
    } finally {
      switchingTaskRef.current = false;
      setSessionAction("idle");
    }
  }

  // The check-in prompt's confirm action: one user click, two writes. The
  // presence track() updates what friends see live, right now, with zero
  // Postgres cost; the sessions update is what keeps this row from looking
  // abandoned to tomorrow's maintenance job. Neither alone is enough --
  // skipping the first leaves friends looking at a stale timestamp forever,
  // skipping the second eventually force-closes a session you're still in.
  async function handleCheckIn() {
    const channel = ownChannelRef.current;
    const supabase = supabaseRef.current;
    if (!channel || !user || !supabase) return;
    const mine = presenceById[user.id];
    if (!mine?.topic) return; // nothing to check in on if no session is active
    const now = new Date().toISOString();
    await channel.track({
      name: mine.name,
      topic: mine.topic,
      started_at: mine.started_at,
      duration_minutes: mine.duration_minutes,
      last_checkin_at: now,
    });
    const sessionId = await resolveCurrentSessionId(supabase, user.id);
    if (sessionId) {
      // confirm_checkin (schema.sql) computes last_checkin_at from the
      // SERVER's own clock, not this machine's -- same fix, and same
      // reason, as end_session_segment for ended_at. Also actually
      // checks the result now instead of firing the write and never
      // looking: a failure here used to be completely invisible.
      const { data: checkedInRow, error: checkInError } = await supabase.rpc("confirm_checkin", {
        p_session_id: sessionId,
      });
      if (checkInError || !checkedInRow?.id) {
        console.error("confirm_checkin failed:", {
          message: checkInError?.message,
          details: checkInError?.details,
          hint: checkInError?.hint,
          code: checkInError?.code,
        });
      }
    }
  }

  // Lets a user set how long they personally want between check-in prompts.
  // Clamped client-side to match the DB check constraint (schema.sql) so a
  // bad value never even gets sent, not just rejected after a round trip.
  // Takes the raw draft text (not a parsed number) so an empty or invalid
  // field on blur has something sane to fall back to -- the last committed
  // value -- instead of leaving the field stuck or silently doing nothing.
  async function handleUpdateCheckInMinutes(rawValue: string) {
    const parsed = parseInt(rawValue, 10);
    const clamped = Number.isFinite(parsed) ? Math.min(180, Math.max(5, parsed)) : checkInMinutes;
    setCheckInMinutes(clamped);
    setCheckInMinutesInput(String(clamped));

    const supabase = supabaseRef.current;
    if (!supabase || !user) return;
    await supabase.from("profiles").update({ check_in_minutes: clamped }).eq("id", user.id);
  }

  // Avatar persistence -- writes alongside the local state update so a
  // friend's own fetch (refreshFriendAvatars below) picks up the change,
  // instead of the choice only ever existing in this one browser tab.
  // Errors are logged, not swallowed -- the profiles-upsert bug (a few
  // turns ago) was exactly this class of mistake: a failed write with
  // zero visibility into why, left looking like a UI bug instead of a
  // diagnosable backend error.
  function handleSetAvatarShape(shape: AvatarShape) {
    setAvatarShape(shape);
    const supabase = supabaseRef.current;
    if (!supabase || !user) return;
    supabase
      .from("profiles")
      .update({ avatar_shape: shape })
      .eq("id", user.id)
      .then(({ error }) => {
        if (error) console.error("avatar_shape update failed:", { message: error.message, details: error.details, hint: error.hint, code: error.code });
      });
  }

  function handleSetAvatarColor(color: string) {
    setAvatarColor(color);
    const supabase = supabaseRef.current;
    if (!supabase || !user) return;
    supabase
      .from("profiles")
      .update({ avatar_color: color })
      .eq("id", user.id)
      .then(({ error }) => {
        if (error) console.error("avatar_color update failed:", { message: error.message, details: error.details, hint: error.hint, code: error.code });
      });
  }

  function handleSetAvatarPattern(pattern: AvatarPattern) {
    setAvatarPattern(pattern);
    const supabase = supabaseRef.current;
    if (!supabase || !user) return;
    supabase
      .from("profiles")
      .update({ avatar_pattern: pattern })
      .eq("id", user.id)
      .then(({ error }) => {
        if (error) console.error("avatar_pattern update failed:", { message: error.message, details: error.details, hint: error.hint, code: error.code });
      });
  }

  // Arena step 3 (DEV_HISTORY.md §4 "Arena"): click-to-move for your own avatar
  // only -- never a friend's, since there's no mechanism here (and none
  // intended) for one viewer's click to move someone else's avatar in
  // their own session. Still no network write: the click just sets local
  // state, same as everything else in the arena so far.
  function handleArenaClick(e: ReactMouseEvent<HTMLDivElement>) {
    if (!user) return;
    const rect = e.currentTarget.getBoundingClientRect();
    // Clamped to the same safe bounds as randomArenaTarget/
    // fallbackArenaTarget -- a click right at the room's edge shouldn't
    // send the avatar somewhere its own name/topic labels would clip.
    const x = Math.min(88, Math.max(12, ((e.clientX - rect.left) / rect.width) * 100));
    const y = Math.min(73, Math.max(18, ((e.clientY - rect.top) / rect.height) * 100));
    lastOwnArenaClickRef.current = Date.now();
    setArenaTargets((prev) => ({ ...prev, [user.id]: { x, y } }));
  }

  // Pointer, not mouse, events -- setPointerCapture is what keeps
  // handleAvatarRotateMove firing even if the cursor briefly outruns the
  // (fairly small) avatar sprite mid-drag, the same reason useDraggable
  // above uses pointer events for the floating side windows.
  function handleAvatarRotateStart(e: ReactPointerEvent<HTMLDivElement>) {
    // Stops this from also bubbling up to .arena-room's onClick, which
    // would otherwise fire a click-to-move to wherever the drag happened
    // to end -- rotating your own avatar and moving it are two different
    // gestures distinguished by WHERE the press starts (on the avatar
    // itself vs. empty room), not by two different buttons/modifiers.
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    rotateDragRef.current = { pivotX: rect.left + rect.width / 2, pivotY: rect.top + rect.height / 2 };
    rotateLastPosRef.current = { x: e.clientX, y: e.clientY };
    setIsRotateDragging(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function handleAvatarRotateMove(e: ReactPointerEvent<HTMLDivElement>) {
    if (!rotateDragRef.current) return;
    const { pivotX, pivotY } = rotateDragRef.current;
    // atan2, not a gesture classifier -- the avatar always just faces the
    // cursor. Moving the cursor in small circles around the pivot sweeps
    // this angle through a full 360° on its own, which is what actually
    // produces the "spin" the user described, with no separate circular-
    // motion detection needed.
    const angleDeg = Math.atan2(e.clientY - pivotY, e.clientX - pivotX) * (180 / Math.PI);
    setAvatarRotation(angleDeg + 90);
    rotateLastPosRef.current = { x: e.clientX, y: e.clientY };
  }

  // Ends the rotate-drag and, if the cursor ended up far enough from the
  // avatar, "launches" it: a quick move away from the avatar in the
  // cursor's direction, with a trailing flame while it's in flight. Pull
  // the cursor past LAUNCH_DISTANCE_PX while spinning it, then let go --
  // same idea as releasing a pulled-back slingshot. Letting go close to
  // the avatar is just a normal rotate release; not every drag should
  // fling it across the room.
  function handleAvatarRotateEnd() {
    const pivot = rotateDragRef.current;
    const last = rotateLastPosRef.current;
    rotateDragRef.current = null;
    setIsRotateDragging(false);
    const room = arenaRoomRef.current;

    const distance = pivot && last ? Math.hypot(last.x - pivot.pivotX, last.y - pivot.pivotY) : 0;
    const LAUNCH_DISTANCE_PX = 90;
    const isLaunch = !!pivot && !!last && !!room && !!user && distance > LAUNCH_DISTANCE_PX;

    // A rotate that ends WITHOUT launching has nowhere to fly to, so
    // there's no flight to stay facing through -- snap back upright
    // immediately. A launch instead keeps facing the throw direction for
    // the whole flight, only turning back upright once it's actually
    // arrived (at the bottom of this function, inside the same timeout
    // that ends the flight itself).
    if (!isLaunch) {
      setAvatarRotation(0);
      return;
    }
    // isLaunch already checked pivot/last/room/user are non-null above --
    // these re-reads are purely to satisfy the type checker.
    if (!pivot || !last || !room || !user) return;

    const dx = last.x - pivot.pivotX;
    const dy = last.y - pivot.pivotY;
    const rect = room.getBoundingClientRect();
    const current = arenaTargets[user.id] ?? fallbackArenaTarget(user.id);
    const unitX = dx / distance;
    const unitY = dy / distance;
    // How far PAST the threshold the pull was, not the raw distance --
    // right at the threshold barely launches at all, a big pull launches
    // further, but it's still capped well inside the room: this is a
    // visual flourish, not a physics sim, so it doesn't need to bounce off
    // walls or decelerate realistically, just land somewhere reachable.
    const launchPx = Math.min((distance - LAUNCH_DISTANCE_PX) * 1.5, Math.min(rect.width, rect.height) * 0.45);
    const curXpx = (current.x / 100) * rect.width;
    const curYpx = (current.y / 100) * rect.height;
    const minXpx = rect.width * 0.12;
    const maxXpx = rect.width * 0.88;
    const minYpx = rect.height * 0.18;
    const maxYpx = rect.height * 0.73;
    const newX = (Math.min(maxXpx, Math.max(minXpx, curXpx + unitX * launchPx)) / rect.width) * 100;
    const newY = (Math.min(maxYpx, Math.max(minYpx, curYpx + unitY * launchPx)) / rect.height) * 100;

    setArenaTargets((prev) => ({ ...prev, [user.id]: { x: newX, y: newY } }));
    // Reuses the same "leave my avatar alone" window the wander loop (step
    // 2) already checks for click-to-move, so an autonomous re-target
    // doesn't immediately undo the launch's landing spot.
    lastOwnArenaClickRef.current = Date.now();
    setOwnMoveTransition({ duration: 0.6, ease: "easeOut" });
    setIsLaunching(true);
    setTimeout(() => {
      setOwnMoveTransition(ARENA_AMBIENT_MOVE);
      setIsLaunching(false);
      // Only now, once the flight itself (same 650ms as above) has
      // finished, does it turn back upright -- doing this immediately at
      // release would have it spinning back to standing WHILE still
      // flying sideways through the air, instead of arriving still facing
      // the direction it was thrown.
      setAvatarRotation(0);
    }, 650);
  }

  // Debounced, not fired on every keystroke -- one request per pause in
  // typing, not one per character. Doesn't change the enumeration
  // tradeoff already accepted for search_usernames itself (someone
  // patient enough could still script around the debounce), just avoids
  // hammering the DB during ordinary typing.
  useEffect(() => {
    const supabase = supabaseRef.current;
    const query = addFriendInput.trim();
    if (!supabase || !query) {
      setUsernameSuggestions(null);
      return;
    }
    const myEpoch = epochRef.current;
    const timer = setTimeout(() => {
      supabase
        .rpc("search_usernames", { p_query: query })
        .then(({ data, error }: { data: { username: string }[] | null; error: unknown }) => {
          if (error || epochRef.current !== myEpoch) return;
          setUsernameSuggestions((data ?? []).map((row) => row.username));
        });
    }, 250);
    return () => clearTimeout(timer);
  }, [addFriendInput]);

  // Keeps the portaled dropdown (below) aligned with the real input even
  // if the floating window it lives in gets scrolled or dragged while
  // open -- recomputed on open, and on any scroll/resize anywhere, not
  // just the window's own scroll container specifically.
  const showSuggestionsDropdown = suggestionsVisible && !!addFriendInput.trim();
  useEffect(() => {
    // No explicit "closed" reset -- the render below already gates on
    // showSuggestionsDropdown itself, so a stale rect sitting unused in
    // state while closed is harmless, and avoids calling setState
    // synchronously from this branch of the effect.
    if (!showSuggestionsDropdown) return;
    const updateRect = () => {
      const el = addFriendInputWrapRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      setSuggestionsRect({ top: rect.bottom + 4, left: rect.left, width: rect.width });
    };
    updateRect();
    window.addEventListener("scroll", updateRect, true);
    window.addEventListener("resize", updateRect);
    return () => {
      window.removeEventListener("scroll", updateRect, true);
      window.removeEventListener("resize", updateRect);
    };
  }, [showSuggestionsDropdown]);

  async function handleAddFriend() {
    const supabase = supabaseRef.current;
    const username = addFriendInput.trim();
    if (!supabase || !user || !username) return;
    setAddFriendStatus("Sending...");
    const { error } = await supabase.rpc("send_friend_request", { p_username: username });
    if (error) {
      setAddFriendStatus(error.message);
      return;
    }
    setAddFriendInput("");
    setAddFriendStatus(`Request sent to ${username}`);
    // Covers both outcomes of send_friend_request in one refresh: a normal
    // new pending row (outgoingPending gains an entry), or the mutual
    // auto-accept path (no new pending row at all, friendIds gains one
    // instead) -- no need to know client-side which branch the RPC took.
    refreshFriendRequests(supabase, user.id, epochRef.current);
    refreshFriendIds(supabase, user.id, epochRef.current);
  }

  async function handleRespondRequest(requestId: number, approve: boolean) {
    const supabase = supabaseRef.current;
    if (!supabase || !user) return;
    setIncomingRequests((prev) => prev.filter((r) => r.id !== requestId));
    const { error } = await supabase.rpc("respond_friend_request", { p_request_id: requestId, p_approve: approve });
    if (error) {
      console.error("respond_friend_request failed:", error.message);
      refreshFriendRequests(supabase, user.id, epochRef.current);
      return;
    }
    if (approve) refreshFriendIds(supabase, user.id, epochRef.current);
  }

  // Shared by both directions of "unfriend": the person who clicked Remove,
  // and -- via the DELETE listener below -- the person who got removed.
  // Tears down their channel ourselves, since removing the DB row doesn't by
  // itself close a subscription we already opened; without this they could
  // reappear from a stray late event.
  function dropFriendLocally(friendId: string) {
    friendChannelsRef.current.get(friendId)?.unsubscribe();
    friendChannelsRef.current.delete(friendId);
    setFriendIds((prev) => prev.filter((id) => id !== friendId));
    setPresenceById((prev) => {
      const next = { ...prev };
      delete next[friendId];
      return next;
    });
    setFriendUsernames((prev) => {
      const next = { ...prev };
      delete next[friendId];
      return next;
    });
    setFriendCheckInMinutes((prev) => {
      const next = { ...prev };
      delete next[friendId];
      return next;
    });
    setFriendLongestStreak((prev) => {
      const next = { ...prev };
      delete next[friendId];
      return next;
    });
    setFriendAvatars((prev) => {
      const next = { ...prev };
      delete next[friendId];
      return next;
    });
  }

  async function handleRemoveFriend(friendId: string, username: string) {
    const supabase = supabaseRef.current;
    if (!supabase) return;
    const { error } = await supabase.rpc("remove_friend", { friend_username: username });
    if (error) {
      setAddFriendStatus(error.message);
      return;
    }
    dropFriendLocally(friendId);
  }

  // Your own entry sorted first -- presenceById's key order is just
  // insertion order (whichever channel synced first), which put "you" in
  // a different spot than a viewer would expect every time. Arena ignores
  // this ordering entirely (position there comes from arenaTargets, not
  // array order), so this only actually changes anything on the Friends
  // tab's "Who's online" grid.
  const online = Object.entries(presenceById)
    .filter(([, p]) => !!p.topic)
    .sort(([idA], [idB]) => (idA === user?.id ? -1 : idB === user?.id ? 1 : 0));

  // Arena step 2 (DEV_HISTORY.md §4 "Arena"): every few seconds, give YOUR OWN
  // avatar a new random wander target. Only runs while the Arena tab is
  // open -- nothing to nudge if you're not looking at it.
  //
  // Step 4: this used to randomize every online id, including friends --
  // "everyone hallucinates their own private version of everyone else,"
  // since each viewer's browser ran its own independent RNG for every
  // avatar it could see. Scoped to just your own id now that friends'
  // real positions arrive via Broadcast (the effect below this one) --
  // fabricating a friend's position locally would now fight with the
  // authoritative value their own browser is sending.
  //
  // Deliberately does NOT seed arenaTargets synchronously on mount (a
  // setState call directly in an effect body, flagged by
  // react-hooks/set-state-in-effect, and genuinely the wrong tool here --
  // a newly-live avatar's starting spot before the first tick is handled
  // below in the render itself, via fallbackArenaTarget's deterministic
  // per-id hash, not via state at all).
  useEffect(() => {
    if (activeTab !== "arena" || !user) return;

    const interval = setInterval(() => {
      // Step 3: leave YOUR OWN just-clicked target alone for a bit instead
      // of immediately overwriting it with a new random one. Strictly
      // longer than the interval itself, not just equal to it, so a
      // click/launch reliably survives at least one full tick instead of
      // racing it.
      if (Date.now() - lastOwnArenaClickRef.current < ARENA_WANDER_INTERVAL_MS + 1000) return;
      setArenaTargets((prev) => ({ ...prev, [user.id]: randomArenaTarget() }));
    }, ARENA_WANDER_INTERVAL_MS);
    return () => clearInterval(interval);
    // user?.id, not user -- Clerk hands back a new `user` object reference
    // on routine token refresh (every ~1 min) even though the id never
    // changes; depending on the whole object here tore this interval down
    // and recreated it (resetting its 6s countdown to zero) on every one
    // of those refreshes, which could starve it from ever completing a
    // full cycle. Same reasoning as every other identity-dependent effect
    // in this file already uses user?.id/sessionReady for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, user?.id]);

  // Arena step 4 (DEV_HISTORY.md §4 "Arena"): broadcasts your OWN position
  // whenever it changes, for ANY reason -- a wander tick, a click, a
  // launch all funnel through the same setArenaTargets call, so this one
  // effect covers all three without needing a separate broadcast call at
  // every site that can move you. Reuses your existing private presence
  // channel (ownChannelRef) and topic -- no new channel, no new topic
  // naming, same self-or-friend authorization boundary as Presence
  // itself (schema.sql's new broadcast RLS policies). One event per
  // actual position change, not per animation frame -- rotation/launch's
  // own flicker stays a purely local flourish, never broadcast.
  useEffect(() => {
    if (!user) return;
    const mine = arenaTargets[user.id];
    if (!mine) return;
    ownChannelRef.current?.send({ type: "broadcast", event: "arena-move", payload: mine });
    // user?.id, not user -- same reference-stability reason as the wander
    // effect just above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id, arenaTargets[user?.id ?? ""]]);

  // Everyone NOT actively studying right now collapses into one Offline
  // list -- connected-but-idle and never-connected read as the same thing
  // to a viewer ("not actually here"), so idle no longer gets its own
  // half-online treatment under "Who's online" (a real, reported mismatch:
  // a friend who'd merely opened the app without starting a session was
  // showing up in the "online" section, face-down and labeled OFFLINE/IDLE
  // right next to friends who were genuinely live).
  const offline = friendIds.filter((id) => !online.some(([onlineId]) => onlineId === id));

  const connectionState = connectionStateFrom(status);
  const addFriendState = addFriendStateFrom(addFriendStatus);
  // Which button renders. While an action is in flight, pinned to that
  // action rather than derived purely from `sessionActive` -- Presence's own
  // "sync" event can flip `sessionActive` before the slower database write
  // finishes, which otherwise briefly shows the wrong button mid-action.
  const showStopButton = sessionAction === "stopping" ? true : sessionAction === "starting" ? false : sessionActive;
  // Primary, large figure: plain elapsed time on the CURRENT task, matching
  // presence's own started_at -- the same thing the friend-card below shows,
  // so the two never disagree. No countdown here: a self-set timer counting
  // down the whole session doesn't make sense restarting at full length
  // every time a task switch resets this value.
  const ownTimeFigure = sessionActive ? timeAgo(presenceById[user?.id ?? ""]?.started_at ?? null, "", correctedNow()) : null;
  // Secondary, smaller figure: the OVERALL session (sessionStartedAtRef,
  // untouched by Switch Task) -- this is where the optional self-set
  // countdown belongs, since that timer was always meant to apply to the
  // whole study session, not any one task within it.
  const ownSessionTotalFigure = sessionActive
    ? timeLeft(sessionStartedAtRef.current, presenceById[user?.id ?? ""]?.duration_minutes ?? null, correctedNow()) ??
      timeAgo(sessionStartedAtRef.current, "", correctedNow())
    : null;

  // "Late" is judged against the check-in owner's OWN interval (self:
  // checkInMinutes; a friend: friendCheckInMinutes[id], defaulting to the
  // same 30 used server-side until that friend's profile row has loaded).
  // Recomputed on every render -- driven by the existing 30s tick interval
  // above, not a new timer. correctedNow(), not Date.now() -- last_checkin_at
  // is a server timestamp, so this must use the SAME clock-corrected "now"
  // as every other elapsed-time calculation, or a viewer's own wrong clock
  // could call someone late (or not) incorrectly.
  function isLateFor(p: Presence, minutes: number): boolean {
    if (!p.topic || !p.last_checkin_at) return false;
    return correctedNow() - new Date(p.last_checkin_at).getTime() > minutes * 60000;
  }

  const myPresence = user ? presenceById[user.id] : undefined;
  const checkInDue = sessionActive && myPresence ? isLateFor(myPresence, checkInMinutes) : false;
  const sessionDays = groupSessionLogByDay(sessionLog);
  const weeklyStats = computeWeeklyStats(sessionLog);
  const weeklyTotalMinutes = weeklyStats.reduce((sum, d) => sum + d.minutes, 0);

  return (
    <main className="page-shell">
      {/* Separate floating pop-up windows, to the left of the main one --
          not content nested inside it. Persist across every tab (not just
          Profile), so a check-in alert here is never missed just because
          you switched to Session or Friends -- same reasoning the old
          global banner (now removed, this replaces it) was built on.
          Each one starts docked in normal flex flow; dragging its heading
          (see useDraggable) undocks it to a free-floating position: fixed
          spot instead. */}
      {(joined || guestMode) && (
        <div className="side-windows">
          <div
            className="panel"
            style={notifDrag.pos ? { position: "fixed", left: notifDrag.pos.x, top: notifDrag.pos.y, width: 240, zIndex: 20 } : undefined}
          >
            <h3
              className="section-heading"
              style={{ marginTop: 0, cursor: "grab", userSelect: "none", touchAction: "none" }}
              onPointerDown={notifDrag.onPointerDown}
              onPointerMove={notifDrag.onPointerMove}
              onPointerUp={notifDrag.onPointerUp}
            >
              Notifications
            </h3>
            {/* Guest: the box stays, since it's useful to show what the
                app has rather than hide it entirely -- but there's
                nothing real to show without an account, so this
                replaces the content, not just one branch inside it. */}
            {guestMode ? (
              <div className="state-box state-empty">
                <span className="state-icon">⚪</span> Sign in or create an account to see notifications.
              </div>
            ) : friendAcceptedFlash ? (
              <div className="state-box state-success">
                <span className="state-icon">✓</span>
                <span>{friendAcceptedFlash} has accepted your friend request</span>
                <button
                  className="btn-secondary btn-small"
                  onClick={() => setFriendAcceptedFlash(null)}
                  style={{ marginLeft: "auto" }}
                  aria-label="Dismiss"
                >
                  ✕
                </button>
              </div>
            ) : incomingRequests.length > 0 ? (
              <div className="state-box state-connecting">
                <span>
                  {incomingRequests[0].requester_username} sent you a friend request
                  {incomingRequests.length > 1 && ` (+${incomingRequests.length - 1} more)`}
                </span>
                <div style={{ display: "flex", gap: "var(--space-2, 8px)", marginLeft: "auto" }}>
                  <button className="btn-primary btn-small" onClick={() => handleRespondRequest(incomingRequests[0].id, true)}>
                    Approve
                  </button>
                  <button className="btn-secondary btn-small" onClick={() => handleRespondRequest(incomingRequests[0].id, false)}>
                    Deny
                  </button>
                </div>
              </div>
            ) : (
              <div className="state-box state-empty">
                <span className="state-icon">⚪</span> No new notifications.
              </div>
            )}
          </div>

          <div
            className="panel"
            style={
              timelineDrag.pos ? { position: "fixed", left: timelineDrag.pos.x, top: timelineDrag.pos.y, width: 240, zIndex: 20 } : undefined
            }
          >
            <h3
              className="section-heading"
              style={{ marginTop: 0, cursor: "grab", userSelect: "none", touchAction: "none" }}
              onPointerDown={timelineDrag.onPointerDown}
              onPointerMove={timelineDrag.onPointerMove}
              onPointerUp={timelineDrag.onPointerUp}
            >
              Your Timeline
            </h3>
            {guestMode ? (
              <div className="state-box state-empty">
                <span className="state-icon">⚪</span> Sign in or create an account to see your timeline.
              </div>
            ) : (
              <>
                <ul className="card-grid" style={{ flexDirection: "column" }}>
                  {sessionDays.map((day, i) => (
                    <div key={day.dateKey}>
                      {/* A month heading only the first time that month appears --
                          sessionDays is already sorted newest-first, so a plain
                          "did the month change since the last entry" check is
                          enough, no separate grouping pass needed. */}
                      {(i === 0 || sessionDays[i - 1].monthKey !== day.monthKey) && (
                        <h4
                          className="type-label"
                          style={{ marginTop: i === 0 ? 0 : "var(--space-3, 16px)", marginBottom: "var(--space-2, 8px)" }}
                        >
                          {day.monthLabel}
                        </h4>
                      )}
                      <DayGroupCard
                        day={day}
                        expanded={!!expandedDays[day.dateKey]}
                        onToggleExpand={() => setExpandedDays((prev) => ({ ...prev, [day.dateKey]: !prev[day.dateKey] }))}
                      />
                    </div>
                  ))}
                </ul>
                {sessionDays.length === 0 && (
                  <div className="state-box state-empty">
                    <span className="state-icon">⚪</span> No completed sessions yet.
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
      <div className="main-window-col">
      {(joined || guestMode) && (
        <nav className="tab-bar">
          <button
            type="button"
            className={`tab-bar-btn${activeTab === "session" ? " is-active" : ""}`}
            onClick={() => setActiveTab("session")}
          >
            Session
          </button>
          <button
            type="button"
            className={`tab-bar-btn${activeTab === "friends" ? " is-active" : ""}`}
            onClick={() => setActiveTab("friends")}
          >
            <span className="tab-badge-wrap">
              Friends
              {incomingRequests.length > 0 && <span className="tab-badge">{incomingRequests.length}</span>}
            </span>
          </button>
          <button
            type="button"
            className={`tab-bar-btn${activeTab === "arena" ? " is-active" : ""}`}
            onClick={() => setActiveTab("arena")}
          >
            Arena
          </button>
          <button
            type="button"
            className={`tab-bar-btn${activeTab === "profile" ? " is-active" : ""}`}
            onClick={() => setActiveTab("profile")}
          >
            Profile
          </button>
        </nav>
      )}
      {/* has-tabs flattens window-chrome's own top corners (globals.css) --
          when a tab sits flush above it, that tab's straight bottom-left/
          right edges need to meet a straight top edge, not one already
          curving away into window-chrome's own rounded corner; the tab
          bar's own corners are what round the top of the whole assembly
          in that case instead. */}
      <div className={`window-chrome${joined || guestMode ? " has-tabs" : ""}`}>
        <div className="window-titlebar">
          <span className="window-dot window-dot-red" />
          <span className="window-dot window-dot-yellow" />
          <span className="window-dot window-dot-green" />
          {/* Mirrors the active tab, same as a browser's address bar
              reflecting the current route -- purely cosmetic, reads
              nothing new and writes nothing anywhere. */}
          <span className="window-path">/{joined || guestMode ? activeTab : "study-hub"}</span>
        </div>
        <div className="window-body">
      <div className="panel topbar">
        {/* Site-wide "home" affordance -- same idea as clicking a logo on
            any ordinary website. */}
        <div
          className="brand"
          onClick={() => setActiveTab("session")}
          style={{ cursor: "pointer" }}
          title="Back to Session"
        >
          Study-Hub
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "var(--space-3)", flexWrap: "wrap" }}>
          {joined && user && (
            <span className="chip">
              <span className="chip-dot" />
              {user.firstName || user.username}
            </span>
          )}
          {joined && (
            <span className="chip" title={`Longest: ${longestStreak} day${longestStreak === 1 ? "" : "s"}`}>
              🔥 {currentStreak} day{currentStreak === 1 ? "" : "s"}
            </span>
          )}
          {/* For anyone who's dragged the floating side windows around
              and/or wandered to another tab and wants back to a known
              state, rather than manually undoing it themselves. */}
          {joined && (
            <button
              type="button"
              className="btn-secondary btn-small"
              onClick={handleResetLayout}
              title="Re-dock the floating windows and return to Session"
            >
              Reset
            </button>
          )}
          {/* Guest: no account yet to open Clerk's account menu for --
              a plain chip plus a button into AuthModal's own sign-in
              mode, instead of UserButton (which has nothing meaningful
              to show for a signed-out visitor). */}
          {guestMode && (
            <>
              <span className="chip">Guest</span>
              <button type="button" className="btn-secondary btn-small" onClick={() => setAuthModalMode("sign-in")}>
                Sign In
              </button>
            </>
          )}
          {/* The click also opens Clerk's own account menu (UserButton owns
              that behavior) -- both fire off the same click, by design. */}
          {!guestMode && (
            <span onClick={() => setActiveTab("profile")} style={{ cursor: "pointer", display: "inline-flex" }}>
              <UserButton />
            </span>
          )}
        </div>
      </div>

      {!joined && isSignedIn && (
        <div className="state-box state-connecting">
          <span className="state-icon spin">◐</span> Connecting…
        </div>
      )}


      {(joined || guestMode) && (
        <div className="tab-content">
          {activeTab === "session" && (
            <div className="panel">
              <div className="field">
                <div className="input-wrap">
                  <input
                    className="text-input"
                    placeholder="What are you working on?"
                    value={topic}
                    onChange={(e) => setTopic(e.target.value)}
                  />
                </div>
              </div>
              <div className="field">
                <div className="input-wrap">
                  <input
                    className="text-input"
                    type="number"
                    min={1}
                    placeholder="Timer in minutes (optional)"
                    value={durationInput}
                    onChange={(e) => setDurationInput(e.target.value)}
                  />
                </div>
              </div>

              {/* Guest: no account to track Presence/sessions against at
                  all, so this reuses only the shared topic/duration
                  inputs above, not the real handleStart/handleStop (those
                  insert into Supabase, which a Guest has no row in). No
                  Switch Task either -- deliberately simpler than the
                  signed-in flow, see the guestSession state's own comment. */}
              {guestMode ? (
                <div style={{ display: "flex", alignItems: "center", gap: "var(--space-3)", flexWrap: "wrap" }}>
                  {!guestSession || guestSession.endedAt ? (
                    <button className="btn-primary" onClick={handleGuestStart}>
                      Start Session
                    </button>
                  ) : (
                    <>
                      <button className="btn-secondary" onClick={handleGuestStop}>
                        Stop
                      </button>
                      <span className="badge">LIVE</span>
                      <span className="type-display">Started {timeAgo(guestSession.startedAt)}</span>
                    </>
                  )}
                </div>
              ) : (
                <>
                  <div style={{ display: "flex", alignItems: "center", gap: "var(--space-3)", flexWrap: "wrap" }}>
                    {!showStopButton ? (
                      <button className="btn-primary" onClick={handleStart} disabled={sessionAction !== "idle"}>
                        {sessionAction === "starting" ? "Starting…" : "Start Session"}
                      </button>
                    ) : (
                      <>
                        <button className="btn-secondary" onClick={handleStop} disabled={sessionAction !== "idle"}>
                          {sessionAction === "stopping" ? "Stopping…" : "Stop"}
                        </button>
                        <button
                          className="btn-secondary"
                          onClick={handleSwitchTask}
                          disabled={
                            sessionAction !== "idle" || !topic.trim() || topic.trim() === presenceById[user?.id ?? ""]?.topic
                          }
                          title="Type a new task above, then switch -- stays part of the same study session"
                        >
                          {sessionAction === "switching" ? "Switching…" : "Switch Task"}
                        </button>
                        <span className="badge">LIVE</span>
                        {ownTimeFigure && <span className="type-display">{ownTimeFigure}</span>}
                      </>
                    )}
                  </div>
                  {showStopButton && ownSessionTotalFigure && (
                    <div className="type-label" style={{ marginTop: "var(--space-1, 4px)" }}>
                      Total session: {ownSessionTotalFigure}
                    </div>
                  )}

                  <div
                    className={`state-box state-${connectionState === "connected" ? "success" : connectionState === "error" ? "error" : "connecting"}`}
                  >
                    {connectionState === "connected" && <span className="state-icon">✓</span>}
                    {connectionState === "connecting" && <span className="state-icon spin">◐</span>}
                    {connectionState === "error" && <span className="state-icon">✕</span>}
                    <span>
                      {connectionState === "connected" && "Connected"}
                      {connectionState === "connecting" && "Connecting…"}
                      {connectionState === "error" && "Connection issue — retrying…"}
                    </span>
                  </div>
                </>
              )}
            </div>
          )}

          {activeTab === "friends" && guestMode && (
            <>
              <h3 className="section-heading">Add a friend</h3>
              {/* Disabled, not a click-through into the gate modal -- the
                  placeholder text itself is the explanation here, and the
                  sign-in/sign-up paths already live in the topbar and the
                  Profile tab's own prompt. Nothing to wire up: a disabled
                  input/button needs no onClick at all. */}
              <div className="add-friend-row">
                <div className="input-wrap">
                  <input className="text-input" placeholder="Sign in or create an account to add a friend" disabled />
                </div>
                <button className="btn-primary" disabled>
                  Add
                </button>
              </div>
            </>
          )}

          {activeTab === "friends" && !guestMode && (
            <>
              {/* Only rendered at all when there's something to approve or
                  deny -- an empty "Friend requests" section every time
                  nobody's asked would be one more permanently-empty box
                  on a tab that already has two of those below. */}
              {incomingRequests.length > 0 && (
                <>
                  <h3 className="section-heading">Friend requests</h3>
                  <ul className="friend-request-list">
                    {incomingRequests.map((r) => (
                      <li key={r.id} className="friend-request-row">
                        <span>{r.requester_username}</span>
                        <div style={{ display: "flex", gap: "var(--space-2, 8px)" }}>
                          <button className="btn-primary btn-small" onClick={() => handleRespondRequest(r.id, true)}>
                            Approve
                          </button>
                          <button className="btn-secondary btn-small" onClick={() => handleRespondRequest(r.id, false)}>
                            Deny
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </>
              )}

              <h3 className="section-heading">Who&apos;s online</h3>
              <ul className="card-grid">
                {online.map(([id, p]) => (
                  <FriendCard
                    key={id}
                    name={p.name}
                    isYou={id === user?.id}
                    topic={p.topic}
                    startedAt={p.started_at}
                    durationMinutes={p.duration_minutes}
                    late={isLateFor(p, id === user?.id ? checkInMinutes : (friendCheckInMinutes[id] ?? 30))}
                    lastCheckinAt={p.last_checkin_at}
                    nowMs={correctedNow()}
                    // Same raw longest_streak value either way -- just read
                    // from a different piece of state depending on whose
                    // row it is (your own vs. a fetched friend's).
                    longestStreak={id === user?.id ? longestStreak : friendLongestStreak[id]}
                    avatarShape={id === user?.id ? avatarShape : friendAvatars[id]?.shape}
                    avatarColor={id === user?.id ? avatarColor : friendAvatars[id]?.color}
                    avatarPattern={id === user?.id ? avatarPattern : friendAvatars[id]?.pattern}
                    username={id !== user?.id ? friendUsernames[id] : undefined}
                    onRemove={id !== user?.id && friendUsernames[id] ? (u) => handleRemoveFriend(id, u) : undefined}
                  />
                ))}
              </ul>
              {online.length === 0 && (
                <div className="state-box state-empty">
                  <span className="state-icon">⚪</span> No friends online yet.
                </div>
              )}

              <h3 className="section-heading">Offline friends (testing only)</h3>
              <ul className="card-grid">
                {offline.map((id) => (
                  <FriendCard
                    key={id}
                    // Bug found via live testing: this fell back to the
                    // raw Clerk user id (e.g. "user_3Mspt...") for the
                    // brief window right after a new friendship appears
                    // (an approved/accepted request) and before the
                    // separate profiles fetch for that id resolves --
                    // exposing an internal identifier that's never meant
                    // to be user-facing anywhere else in this app. "Friend"
                    // is a loading placeholder, not a permanent label --
                    // it's replaced the instant that fetch lands, same as
                    // before, just never with the id in the meantime.
                    name={friendUsernames[id] ?? "Friend"}
                    isYou={false}
                    topic={null}
                    startedAt={null}
                    durationMinutes={null}
                    longestStreak={friendLongestStreak[id]}
                    avatarShape={friendAvatars[id]?.shape}
                    avatarColor={friendAvatars[id]?.color}
                    avatarPattern={friendAvatars[id]?.pattern}
                    username={friendUsernames[id]}
                    onRemove={friendUsernames[id] ? (u) => handleRemoveFriend(id, u) : undefined}
                  />
                ))}
              </ul>
              {offline.length === 0 && (
                <div className="state-box state-empty">
                  <span className="state-icon">⚪</span> No offline friends.
                </div>
              )}

              {outgoingPending.length > 0 && (
                <>
                  <h3 className="section-heading">Pending</h3>
                  {/* Not a full FriendCard -- there's genuinely no avatar
                      to show. profiles' own SELECT policy only allows
                      reading your own row or an existing friend's row, and
                      that relationship doesn't exist yet; showing a
                      generic, reduced-opacity placeholder instead of a
                      real card is the same boundary as search_usernames
                      only ever returning a username, not a preview of
                      someone you're not friends with yet. */}
                  <ul className="card-grid">
                    {outgoingPending.map((r) => (
                      <li key={r.id} className="friend-card-pending">
                        <span>{r.recipient_username}</span>
                        <span className="type-label">Pending approval</span>
                      </li>
                    ))}
                  </ul>
                </>
              )}

              <h3 className="section-heading">Add a friend</h3>
              <div className="add-friend-row">
                <div className="input-wrap" ref={addFriendInputWrapRef}>
                  <input
                    className={`text-input${addFriendInput ? " has-clear" : ""}`}
                    placeholder="their username"
                    value={addFriendInput}
                    onChange={(e) => setAddFriendInput(e.target.value)}
                    onFocus={() => setSuggestionsVisible(true)}
                    // Delayed, not immediate -- a suggestion button's own
                    // onMouseDown below fires before this blur, but only
                    // if the list is still in the DOM when that mousedown
                    // happens. Hiding synchronously here would remove it
                    // first and the click would never register.
                    onBlur={() => setTimeout(() => setSuggestionsVisible(false), 150)}
                  />
                  {addFriendInput && (
                    <button
                      type="button"
                      className="input-clear"
                      onClick={() => {
                        setAddFriendInput("");
                        setUsernameSuggestions(null);
                      }}
                      aria-label="Clear"
                    >
                      ✕
                    </button>
                  )}
                  {showSuggestionsDropdown &&
                    suggestionsRect &&
                    createPortal(
                      <ul
                        className="username-suggestions"
                        style={{ top: suggestionsRect.top, left: suggestionsRect.left, width: suggestionsRect.width }}
                      >
                        {usernameSuggestions === null ? (
                          <li className="username-suggestion-empty">Searching…</li>
                        ) : usernameSuggestions.length === 0 ? (
                          <li className="username-suggestion-empty">no user with that name</li>
                        ) : (
                          usernameSuggestions.map((name) => (
                            <li key={name}>
                              <button
                                type="button"
                                className="username-suggestion"
                                // Keeps the input focused instead of
                                // letting this click's own focus shift
                                // trigger onBlur above first.
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() => {
                                  setAddFriendInput(name);
                                  setSuggestionsVisible(false);
                                }}
                              >
                                {name}
                              </button>
                            </li>
                          ))
                        )}
                      </ul>,
                      document.body,
                    )}
                </div>
                <button
                  className={`btn-primary${addFriendState === "success" ? " is-selected" : ""}`}
                  onClick={handleAddFriend}
                  disabled={!addFriendInput.trim() || addFriendState === "connecting"}
                >
                  {addFriendState === "success" ? "✓ Sent" : "Request"}
                </button>
              </div>
              {addFriendStatus && (
                <div
                  className={`state-box state-${addFriendState === "success" ? "success" : addFriendState === "connecting" ? "connecting" : "error"}`}
                >
                  {addFriendState === "success" && <span className="state-icon">✓</span>}
                  {addFriendState === "connecting" && <span className="state-icon spin">◐</span>}
                  {addFriendState === "error" && <span className="state-icon">✕</span>}
                  <span>{addFriendStatus}</span>
                </div>
              )}
            </>
          )}

          {activeTab === "profile" && guestMode && (
            <div className="panel">
              <h3 className="section-heading" style={{ marginTop: 0 }}>
                Create an account
              </h3>
              <p className="type-body">
                Your avatar, check-in interval, and study history all live under a real account — there&apos;s nothing
                to show here yet as a guest.
              </p>
              <button className="btn-primary" onClick={() => setAuthModalMode("sign-up")}>
                Sign up
              </button>
            </div>
          )}

          {activeTab === "profile" && !guestMode && (
            <>
              <div className="panel">
                <div className="field">
                  <label className="type-label" style={{ display: "block", marginBottom: "var(--space-1)" }}>
                    Check in every (5–180 min)
                  </label>
                  <div className="input-wrap">
                    <input
                      className="text-input"
                      type="number"
                      min={5}
                      max={180}
                      value={checkInMinutesInput}
                      // Bound to the string draft, not the committed number --
                      // stores exactly what's typed, including empty, so clearing
                      // the field to enter a fresh value doesn't snap to a stuck
                      // "0" that new digits then get appended after. Typing (or
                      // holding the spinner arrows) only updates this local draft
                      // -- no network call per keystroke. The actual write, and
                      // the clamp to 5-180, happens once, on blur, via
                      // handleUpdateCheckInMinutes. Writing on every onChange
                      // would fire a Postgres UPDATE per keystroke/click --
                      // exactly the kind of unbounded request volume from a
                      // single UI control this schema has otherwise been careful
                      // to avoid.
                      onChange={(e) => setCheckInMinutesInput(e.target.value)}
                      onBlur={() => handleUpdateCheckInMinutes(checkInMinutesInput)}
                    />
                  </div>
                </div>
              </div>

              {/* Avatar picker -- shape + color feed the Arena tab's render
                  of your own avatar. Persisted to `profiles` and visible to
                  friends live (see the AVATAR_SHAPES comment). */}
              <div className="panel">
                <h3 className="section-heading" style={{ marginTop: 0 }}>
                  Avatar
                </h3>
                <div style={{ display: "flex", alignItems: "center", gap: "var(--space-4, 18px)", flexWrap: "wrap" }}>
                  <AvatarSprite shape={avatarShape} color={avatarColor} pattern={avatarPattern} size={80} />
                  <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-2, 8px)" }}>
                    <div>
                      <div className="type-label" style={{ marginBottom: "var(--space-1, 4px)" }}>
                        Shape
                      </div>
                      <div style={{ display: "flex", gap: "var(--space-2, 8px)" }}>
                        {AVATAR_SHAPES.map((shape) => (
                          <button
                            key={shape}
                            type="button"
                            className={`btn-secondary btn-small${shape === avatarShape ? " is-selected" : ""}`}
                            onClick={() => handleSetAvatarShape(shape)}
                            aria-label={shape}
                            title={titleCase(shape)}
                            style={{ padding: "var(--space-1, 4px)" }}
                          >
                            <AvatarSprite shape={shape} color={avatarColor} pattern={avatarPattern} size={32} />
                          </button>
                        ))}
                      </div>
                    </div>
                    <div>
                      <div className="type-label" style={{ marginBottom: "var(--space-1, 4px)" }}>
                        Color
                      </div>
                      <div style={{ display: "flex", gap: "var(--space-2, 8px)" }}>
                        {AVATAR_COLORS.map((color, i) => (
                          <button
                            key={color}
                            type="button"
                            aria-label={AVATAR_COLOR_NAMES[i]}
                            title={AVATAR_COLOR_NAMES[i]}
                            onClick={() => handleSetAvatarColor(color)}
                            style={{
                              width: 28,
                              height: 28,
                              borderRadius: "50%",
                              background: color,
                              border: `var(--border-width) solid var(--border-color)`,
                              outline: color === avatarColor ? "3px solid var(--shadow-color)" : "none",
                              outlineOffset: 2,
                              cursor: "pointer",
                            }}
                          />
                        ))}
                      </div>
                    </div>
                    <div>
                      <div className="type-label" style={{ marginBottom: "var(--space-1, 4px)" }}>
                        Pattern
                      </div>
                      <div style={{ display: "flex", gap: "var(--space-2, 8px)", flexWrap: "wrap" }}>
                        {AVATAR_PATTERNS.map((pattern) => (
                          <button
                            key={pattern}
                            type="button"
                            className={`btn-secondary btn-small${pattern === avatarPattern ? " is-selected" : ""}`}
                            onClick={() => handleSetAvatarPattern(pattern)}
                            aria-label={pattern}
                            title={titleCase(pattern)}
                            style={{ padding: "var(--space-1, 4px)" }}
                          >
                            {pattern === "none" ? (
                              <span className="type-label" style={{ padding: "0 var(--space-1, 4px)" }}>
                                None
                              </span>
                            ) : (
                              <AvatarSprite shape={avatarShape} color={avatarColor} pattern={pattern} size={32} />
                            )}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Where Your Timeline used to sit, before it moved into the
                  floating side window (above/left, .side-windows). */}
              <div className="panel">
                <h3 className="section-heading" style={{ marginTop: 0 }}>
                  Stats
                </h3>
                <div className="type-label" style={{ marginBottom: "var(--space-2, 8px)" }}>
                  This week
                </div>
                <WeeklyStatsChart days={weeklyStats} />
                <div style={{ marginTop: "var(--space-4, 18px)", display: "flex", flexDirection: "column", gap: "var(--space-2, 8px)" }}>
                  <div className="type-body">📅 This week: {formatLongest(weeklyTotalMinutes)}</div>
                  <div className="type-body">
                    🔥 Current streak: {currentStreak} day{currentStreak === 1 ? "" : "s"}
                  </div>
                  <div className="type-body">
                    🏆 Longest streak: {longestStreak} day{longestStreak === 1 ? "" : "s"}
                  </div>
                  <div className="type-body">⏱ Longest session: {formatLongest(longestSessionMinutes)}</div>
                </div>
              </div>
            </>
          )}

          {/* Arena MVP (DEV_HISTORY.md §4 "Arena"): every currently-live friend
              (including yourself, same as the Friends tab's `online`
              array -- no new query) rendered as a dot that wanders on its
              own (step 2) and that you can click-to-move, for your own
              avatar only (step 3). Deliberately not a .panel: the room
              itself needs a fixed, contained footprint to read as "a
              room," not a content card that grows with its contents the
              way every other tab's panels do. */}
          {activeTab === "arena" && (
            <div className="arena-layout">
              <div
                className="arena-room"
                ref={arenaRoomRef}
                onClick={handleArenaClick}
                style={{ background: ARENA_BACKGROUNDS.find((bg) => bg.id === arenaBackground)?.css }}
              >
              {online.length === 0 ? (
                // online filters presenceById to topic-truthy entries, which
                // includes the viewer's own id once they're actually in a
                // session -- so this branch can only be showing at all when
                // the viewer themselves isn't live yet, not just when no
                // friends happen to be. One message covers both causes.
                <div className="state-box state-empty" style={{ margin: "auto", maxWidth: 320, textAlign: "center" }}>
                  <span>Start a session to enter the arena! You&apos;ll see friends who are also in an active session in the arena.</span>
                </div>
              ) : (
                online.map(([id, p]) => {
                  // Falls back to a deterministic per-id spot until the
                  // wander effect's first tick (up to 5s after the tab
                  // opens or this avatar goes live) actually moves it.
                  const liveTarget = arenaTargets[id] ?? fallbackArenaTarget(id);
                  // Friends only -- self-view already has its own
                  // deliberate click/drag/launch controls, which this
                  // isn't meant to fight with.
                  const isLate = id !== user?.id && isLateFor(p, friendCheckInMinutes[id] ?? 30);
                  // Bug found via live testing: a late friend's avatar kept
                  // wandering/broadcasting a new position every tick same
                  // as anyone else's, which reads as "still here and fine"
                  // -- the opposite of what a missed check-in is supposed
                  // to communicate. frozenArenaPositionRef caches the last
                  // position seen WHILE NOT late, and that's what keeps
                  // getting rendered once they go late, instead of
                  // whatever arenaTargets/Broadcast says next -- their own
                  // browser can't be stopped from sending updates (it isn't
                  // ours to control), but this viewer can simply stop
                  // looking at them until the dot clears.
                  if (!isLate) frozenArenaPositionRef.current[id] = liveTarget;
                  const target = isLate ? (frozenArenaPositionRef.current[id] ?? liveTarget) : liveTarget;
                  return (
                    <ArenaAvatar
                      key={id}
                      name={p.name}
                      topic={p.topic}
                      x={target.x}
                      y={target.y}
                      late={isLate}
                      // Your own entry gets your live in-progress pick;
                      // a friend's comes from their synced profile row
                      // (falls back to the profiles table defaults until
                      // that fetch resolves).
                      shape={id === user?.id ? avatarShape : friendAvatars[id]?.shape}
                      color={id === user?.id ? avatarColor : friendAvatars[id]?.color}
                      pattern={id === user?.id ? avatarPattern : friendAvatars[id]?.pattern}
                      rotation={id === user?.id ? avatarRotation : undefined}
                      isRotateDragging={id === user?.id ? isRotateDragging : undefined}
                      onRotateStart={id === user?.id ? handleAvatarRotateStart : undefined}
                      onRotateMove={id === user?.id ? handleAvatarRotateMove : undefined}
                      onRotateEnd={id === user?.id ? handleAvatarRotateEnd : undefined}
                      transitionDuration={id === user?.id ? ownMoveTransition.duration : undefined}
                      transitionEase={id === user?.id ? ownMoveTransition.ease : undefined}
                      isLaunching={id === user?.id ? isLaunching : undefined}
                    />
                  );
                })
              )}
              </div>

              <div className="panel arena-sidebar">
                <h3 className="section-heading" style={{ marginTop: 0 }}>
                  Background
                </h3>
                {/* A row that wraps, same pattern as the Shape/Color/Pattern
                    pickers (profile tab) -- small swatches instead of
                    full-width 40px-tall bars, which on a narrow viewport
                    turned four stacked bars into a disproportionate amount
                    of scroll for a secondary preference. */}
                <div style={{ display: "flex", gap: "var(--space-2, 8px)", flexWrap: "wrap" }}>
                  {ARENA_BACKGROUNDS.map((bg) => (
                    <button
                      key={bg.id}
                      type="button"
                      className={`arena-bg-swatch${bg.id === arenaBackground ? " is-selected" : ""}`}
                      style={{ background: bg.css }}
                      onClick={() => (guestMode ? setGateModalTrigger("arena") : setArenaBackground(bg.id))}
                      title={bg.label}
                      aria-label={bg.label}
                    />
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
        </div>
      </div>
      </div>
      {/* Bug found via live testing while this was still an inline
          Notifications-panel box: it's one line in a side panel you might
          not even be looking at while heads-down studying -- the exact
          scenario a check-in reminder exists for. Moved to a centered
          modal (no backdrop-dismiss, only "Yes, still here" closes it) so
          it can't be missed the way a side panel can. Suppressed while
          guestMode (checkInDue is already false for a guest session,
          which has no check-in concept at all) and while the first-run
          overlay is up, so the two modals can never stack. */}
      {checkInDue && !guestSession && (
        <div className="modal-backdrop">
          <div className="modal-card panel">
            <h3 className="section-heading" style={{ marginTop: 0 }}>
              Still studying?
            </h3>
            <p className="type-body">You haven&apos;t checked in for a while -- let your friends know you&apos;re still here.</p>
            <button className="btn-primary" onClick={handleCheckIn} style={{ width: "100%" }}>
              Yes, still here
            </button>
          </div>
        </div>
      )}

      {gateModalTrigger && (
        <GuestGateModal
          trigger={gateModalTrigger}
          onClose={() => setGateModalTrigger(null)}
          onSignUp={() => {
            setGateModalTrigger(null);
            setAuthModalMode("sign-up");
          }}
        />
      )}

      {authModalMode && (
        <AuthModal
          initialMode={authModalMode}
          onClose={() => setAuthModalMode(null)}
          // No further coordination needed here -- completing sign-up OR
          // sign-in changes user.id, which remounts this whole component
          // (see the comment on guestSession's own declaration). Whatever
          // this callback set would be wiped before the next render
          // anyway, so it only closes the modal on THIS about-to-be-
          // discarded instance; the first-run overlay below picks up
          // correctly on the fresh mount because it's keyed off
          // guestSession, not a flag this callback would have set.
          onSignedIn={() => setAuthModalMode(null)}
        />
      )}

      {joined && guestSession && (
        <div className="modal-backdrop">
          <div className="panel modal-card" style={{ maxWidth: 420 }}>
            <h3 className="type-heading" style={{ marginTop: 0 }}>
              Finish setting up
            </h3>
            <div className="field">
              <div className="type-label" style={{ marginBottom: "var(--space-1)" }}>
                Avatar
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "var(--space-3, 18px)", flexWrap: "wrap" }}>
                <AvatarSprite shape={avatarShape} color={avatarColor} pattern={avatarPattern} size={56} />
                <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-2, 8px)" }}>
                  <div style={{ display: "flex", gap: "var(--space-2, 8px)", flexWrap: "wrap" }}>
                    {AVATAR_SHAPES.map((shape) => (
                      <button
                        key={shape}
                        type="button"
                        className={`btn-secondary btn-small${shape === avatarShape ? " is-selected" : ""}`}
                        onClick={() => handleSetAvatarShape(shape)}
                        aria-label={shape}
                        title={titleCase(shape)}
                        style={{ padding: "var(--space-1, 4px)" }}
                      >
                        <AvatarSprite shape={shape} color={avatarColor} pattern={avatarPattern} size={28} />
                      </button>
                    ))}
                  </div>
                  <div style={{ display: "flex", gap: "var(--space-2, 8px)", flexWrap: "wrap" }}>
                    {AVATAR_COLORS.map((color, i) => (
                      <button
                        key={color}
                        type="button"
                        aria-label={AVATAR_COLOR_NAMES[i]}
                        title={AVATAR_COLOR_NAMES[i]}
                        onClick={() => handleSetAvatarColor(color)}
                        style={{
                          width: 24,
                          height: 24,
                          borderRadius: "50%",
                          background: color,
                          border: `var(--border-width) solid var(--border-color)`,
                          outline: color === avatarColor ? "3px solid var(--shadow-color)" : "none",
                          outlineOffset: 2,
                          cursor: "pointer",
                        }}
                      />
                    ))}
                  </div>
                </div>
              </div>
            </div>
            <div className="field">
              <label className="type-label" style={{ display: "block", marginBottom: "var(--space-1)" }}>
                Check in every (5–180 min)
              </label>
              <div className="input-wrap">
                <input
                  className="text-input"
                  type="number"
                  min={5}
                  max={180}
                  value={checkInMinutesInput}
                  onChange={(e) => setCheckInMinutesInput(e.target.value)}
                  onBlur={() => handleUpdateCheckInMinutes(checkInMinutesInput)}
                />
              </div>
            </div>
            <div style={{ display: "flex", gap: "var(--space-2, 8px)", justifyContent: "flex-end" }}>
              <button type="button" className="btn-secondary" onClick={finishFirstRunSetup}>
                Skip for now
              </button>
              <button type="button" className="btn-primary" onClick={finishFirstRunSetup}>
                Finish
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
