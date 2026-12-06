import type { SessionSummary } from '../src/conversation';
import {
  dividerLabel,
  groupBySession,
  monthWeeks,
  rankSessions,
  sessionTime,
} from '../src/sessionBrowser';

const now = new Date(2026, 11, 7, 12).getTime();

test('says when a session started relative to today', () => {
  expect(sessionTime(new Date(2026, 11, 7, 14, 2).getTime(), now)).toBe(
    'Today 14:02',
  );
  expect(sessionTime(new Date(2026, 11, 6, 9, 15).getTime(), now)).toBe(
    'Yesterday 09:15',
  );
  expect(sessionTime(new Date(2026, 11, 5, 14, 2).getTime(), now)).toBe(
    'Sat 5 Dec 14:02',
  );
  expect(sessionTime(new Date(2025, 11, 5, 14, 2).getTime(), now)).toBe(
    'Fri 5 Dec 2025 14:02',
  );
  expect(sessionTime(null, now)).toBe('Earlier');
  expect(
    dividerLabel(new Date(2026, 11, 6, 9, 15).getTime(), 'Berlin move', now),
  ).toBe('Yesterday 09:15 · Berlin move');
});

test('lays out a month Monday first', () => {
  const weeks = monthWeeks(2026, 11);
  expect(weeks).toHaveLength(5);
  expect(weeks[0]).toEqual([null, 1, 2, 3, 4, 5, 6]);
  expect(weeks[4]).toEqual([28, 29, 30, 31, null, null, null]);
});

test('ranks title matches above first prompts and summaries, and matches titles loosely', () => {
  const session = (
    id: string,
    title: string | null,
    prompt: string,
    summary: string | null,
  ): SessionSummary => ({
    id,
    startedAt: null,
    endedAt: null,
    turns: 1,
    prompt,
    title,
    summary,
  });
  const sessions = [
    session('4', 'Weekend plans', 'Saturday?', 'Booked a dinner table.'),
    session('3', null, 'Dinner for four', null),
    session('2', 'Car service', 'Book it', 'Booked.'),
    session('1', 'Dinner ideas', 'What can I cook?', 'Picked a recipe.'),
  ];
  expect(rankSessions(sessions, 'Dinner').map(({ id }) => id)).toEqual([
    '1',
    '3',
    '4',
  ]);
  expect(rankSessions(sessions, 'dnr ideas').map(({ id }) => id)).toEqual([
    '1',
  ]);
  expect(rankSessions(sessions, ' ')).toEqual([]);
});

test('groups turns by session in order of appearance', () => {
  const turns = [
    { id: '9', session: '7' },
    { id: '5', session: '4' },
    { id: '8', session: '7' },
  ];
  expect(groupBySession(turns)).toEqual([
    { session: '7', turns: [turns[0], turns[2]] },
    { session: '4', turns: [turns[1]] },
  ]);
});
