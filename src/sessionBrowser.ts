import type { SessionSummary, Turn } from './conversation';
import {
  insertRankedSearchResult,
  normalizeSearchQuery,
  scoreQueryMatch,
} from './searchRanking';
import type { RankedSearchResult } from './searchRanking';

const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const months = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
// Any title match ranks above any first-prompt match, which ranks above any summary match. A loose
// title match comes last.
const fieldTier = 1_000;
const searchLimit = 50;

const pad = (value: number) => String(value).padStart(2, '0');

const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

// The local day of `time` as YYYY-MM-DD, which keys calendar days.
export function dayKey(time: Date | number) {
  const date = new Date(time);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )}`;
}

// A day in full, such as "Thu 5 Dec 2026", for the calendar and its screen reader labels.
export function fullDay(time: Date | number) {
  const date = new Date(time);
  return `${weekdays[date.getDay()]} ${date.getDate()} ${months[
    date.getMonth()
  ].slice(0, 3)} ${date.getFullYear()}`;
}

// A day relative to `now`: "Today", "Yesterday", "Thu 5 Dec", or "Thu 5 Dec 2025" in another year.
export function dayLabel(time: number, now = Date.now()) {
  const date = new Date(time);
  const today = new Date(now);
  const yesterday = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() - 1,
  );
  if (dayKey(date) === dayKey(today)) return 'Today';
  if (dayKey(date) === dayKey(yesterday)) return 'Yesterday';
  const day = fullDay(date);
  return date.getFullYear() === today.getFullYear() ? day.slice(0, -5) : day;
}

// When a session started, such as "Today 14:02" or "Thu 5 Dec 14:02", or "Earlier" for sessions
// saved before turns had start times.
export function sessionTime(
  startedAt: number | null | undefined,
  now?: number,
) {
  if (startedAt == null) return 'Earlier';
  const date = new Date(startedAt);
  return `${dayLabel(startedAt, now)} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`;
}

// The chat divider above a session's first turn: when it started and, once named, its title.
export const dividerLabel = (
  startedAt: number | null | undefined,
  title?: string | null,
  now?: number,
) =>
  title
    ? `${sessionTime(startedAt, now)} · ${title}`
    : sessionTime(startedAt, now);

// Whether `turn` is the first of its session, where the chat shows a divider.
export const startsSession = (turn: Turn) =>
  turn.session != null && turn.session === turn.id;

// How the session browser names a session: its title, or else its first prompt.
export const sessionName = ({ title, prompt }: SessionSummary) =>
  title ?? flat(prompt);

// A count of `noun`, such as "1 turn", "4 turns" or "no sessions".
export const counted = (count: number, noun: string) =>
  `${count || 'no'} ${noun}${count === 1 ? '' : 's'}`;

// Sessions that started on the local day `day`, as dayKey gives it.
export const sessionsOn = (sessions: SessionSummary[], day: string) =>
  sessions.filter(
    ({ startedAt }) => startedAt != null && dayKey(startedAt) === day,
  );

// How many sessions started on each local day, by dayKey.
export function sessionsPerDay(sessions: SessionSummary[]) {
  const days = new Map<string, number>();
  for (const { startedAt } of sessions) {
    if (startedAt == null) continue;
    const day = dayKey(startedAt);
    days.set(day, (days.get(day) ?? 0) + 1);
  }
  return days;
}

// The month of `month` (0 for January) in `year`, such as "December 2026".
export const monthLabel = (year: number, month: number) =>
  `${months[month]} ${year}`;

// The weeks of a month for a calendar grid, Monday first: day numbers, with null before the first and
// after the last day.
export function monthWeeks(year: number, month: number) {
  const lead = (new Date(year, month, 1).getDay() + 6) % 7;
  const length = new Date(year, month + 1, 0).getDate();
  const cells: (number | null)[] = [
    ...Array.from({ length: lead }, () => null),
    ...Array.from({ length }, (_, index) => index + 1),
  ];
  while (cells.length % 7) cells.push(null);
  return Array.from({ length: cells.length / 7 }, (_, week) =>
    cells.slice(week * 7, week * 7 + 7),
  );
}

// Up to 50 sessions matching `query` by title, first prompt or summary, best first. Among equal
// scores the order of `sessions` stays, so pass them newest first.
export function rankSessions(sessions: SessionSummary[], query: string) {
  const normalized = normalizeSearchQuery(query);
  if (!normalized) return [];
  const ranked: RankedSearchResult<SessionSummary>[] = [];
  for (const session of sessions) {
    const score = scoreSession(session, normalized);
    if (score !== null) {
      insertRankedSearchResult(
        ranked,
        { item: session, score, tieBreaker: '' },
        searchLimit,
      );
    }
  }
  return ranked.map(({ item }) => item);
}

// Lower is better, null when no field matches.
function scoreSession(session: SessionSummary, query: string) {
  const field = (text: string | null, tier: number) =>
    scoreQueryMatch({
      value: flat(text ?? '').toLowerCase(),
      query,
      exactBase: tier,
      prefixBase: tier + 2,
      boundaryBase: tier + 4,
      includesBase: tier + 6,
    });
  const scores = [
    field(session.title, 0),
    field(session.prompt, fieldTier),
    field(session.summary, fieldTier * 2),
    scoreQueryMatch({
      value: (session.title ?? '').toLowerCase(),
      query,
      exactBase: fieldTier * 3,
      fuzzyBase: fieldTier * 3,
    }),
  ].filter(score => score !== null);
  return scores.length ? Math.min(...scores) : null;
}

// Turns grouped by session in order of their first appearance, each group keeping its turns' order.
export function groupBySession<T extends { session?: string | null }>(
  turns: T[],
) {
  const groups = new Map<string, T[]>();
  for (const turn of turns) {
    const session = turn.session ?? '';
    groups.set(session, [...(groups.get(session) ?? []), turn]);
  }
  return [...groups].map(([session, grouped]) => ({ session, turns: grouped }));
}
