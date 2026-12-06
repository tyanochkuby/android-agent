jest.mock('../src/native/NativeTasks', () => ({
  __esModule: true,
  default: {
    readConversation: jest.fn(),
    readSessions: jest.fn(),
    readSessionTurns: jest.fn(),
    searchTurns: jest.fn(),
  },
}));

import NativeTasks from '../src/native/NativeTasks';
import { localTime } from '../src/agent';
import { requestSize } from '../src/agent';
import { readSession, searchHistory, sessionIndex } from '../src/sessions';

const at = new Date(2026, 11, 5, 14, 2).getTime();
const when = localTime(new Date(at));

const turn = (id: number, prompt = `Prompt ${id}`, reply = `Reply ${id}`) => ({
  id: String(id),
  prompt,
  reply,
  startedAt: at,
  session: '812',
});

beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(NativeTasks.readConversation)
    .mockResolvedValue(JSON.stringify([{ ...turn(900), status: 'RUNNING' }]));
});

test('lists the sessions before the current one, or nothing without any', async () => {
  jest.mocked(NativeTasks.readSessions).mockResolvedValueOnce('[]');
  expect(await sessionIndex()).toEqual([]);

  jest.mocked(NativeTasks.readSessions).mockResolvedValueOnce(
    JSON.stringify([
      {
        id: '812',
        startedAt: at,
        endedAt: at,
        turns: 6,
        prompt: `Plan a trip\nto ${'Berlin '.repeat(20)}`,
      },
      { id: '1', startedAt: null, endedAt: null, turns: 1, prompt: 'Hi' },
    ]),
  );
  expect(await sessionIndex()).toEqual([
    {
      role: 'user',
      content: `Earlier sessions, newest first. read_session reads one and search_history searches them all.
- 812 · ${when}, 6 turns: "Plan a trip to ${'Berlin '.repeat(20).slice(0, 65)}…"
- 1 · earlier, 1 turn: "Hi"`,
    },
  ]);
  expect(NativeTasks.readSessions).toHaveBeenLastCalledWith('812', 10);
});

test('reads a session in pages of 20 turns', async () => {
  const saved = Array.from({ length: 25 }, (_, index) => turn(index + 1));
  jest
    .mocked(NativeTasks.readSessionTurns)
    .mockImplementation(async (session, after, limit) =>
      JSON.stringify(
        saved
          .filter(
            stored =>
              stored.session === session &&
              Number(stored.id) > Number(after ?? 0),
          )
          .slice(0, limit),
      ),
    );

  const first = await readSession('812');
  expect(first).toMatch(
    new RegExp(`^Session 812:\n\n${when}\nUser: Prompt 1\nAgent: Reply 1\n\n`),
  );
  expect(first).toContain('Prompt 20');
  expect(first).not.toContain('Prompt 21');
  expect(first).toMatch(/More turns follow. Read them with "after":"20".$/);

  const second = await readSession('812', '20');
  expect(second).toMatch(/^Session 812 after turn 20:\n\n/);
  expect(second).toContain('Prompt 25');
  expect(second).not.toContain('More turns follow');

  expect(await readSession('812', '25')).toBe('No more turns in session 812.');
  await expect(readSession('7')).rejects.toThrow('No session');
});

test('caps a page near 12,000 bytes, counting non-Latin text by its UTF-8 size', async () => {
  const saved = Array.from({ length: 5 }, (_, index) =>
    turn(index + 1, '字'.repeat(2_000), 'y'.repeat(2_000)),
  );
  jest
    .mocked(NativeTasks.readSessionTurns)
    .mockResolvedValue(JSON.stringify(saved));

  const page = await readSession('812');

  expect(page.match(/User: /g)).toHaveLength(1);
  expect(page).toMatch(/Read them with "after":"1".$/);
});

// The bytes a page adds to the request once it is a tool result.
const resultBytes = (page: string) =>
  requestSize([
    { role: 'user', content: JSON.stringify({ toolResults: [page] }) },
  ]).bytes -
  requestSize([{ role: 'user', content: '{"toolResults":[]}' }]).bytes;

test.each([
  ['non-Latin text', '字'],
  ['backslashes', '\\'],
  ['control characters', '\u001b'],
])(
  'keeps a page of %s within about 12,000 bytes as a tool result',
  async (_, character) => {
    jest
      .mocked(NativeTasks.readSessionTurns)
      .mockResolvedValue(
        JSON.stringify([
          turn(1, character.repeat(2_000), character.repeat(2_000)),
          turn(2, character.repeat(2_000), character.repeat(2_000)),
        ]),
      );

    const page = await readSession('812');

    expect(resultBytes(page)).toBeLessThan(12_300);
  },
);

test('keeps the start of both the prompt and the reply of a turn longer than a page', async () => {
  jest
    .mocked(NativeTasks.readSessionTurns)
    .mockResolvedValue(
      JSON.stringify([turn(1, '字'.repeat(2_000), '答'.repeat(2_000))]),
    );

  const page = await readSession('812');

  expect(page).toMatch(/User: 字+…\nAgent: 答+…$/);
  expect(resultBytes(page)).toBeLessThan(12_300);
  expect(resultBytes(page)).toBeGreaterThan(11_000);
});

test('never splits an emoji when cutting a page or a snippet', async () => {
  const lone =
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  jest
    .mocked(NativeTasks.readSessionTurns)
    .mockResolvedValue(
      JSON.stringify([turn(1, `a${'😀'.repeat(4_000)}`, 'Done.')]),
    );
  expect(await readSession('812')).not.toMatch(lone);

  const prompt = `${'a'.repeat(20)}😀${' '.repeat(59)}needle`;
  jest
    .mocked(NativeTasks.searchTurns)
    .mockResolvedValue(
      JSON.stringify([{ ...turn(815, prompt, 'Ok.'), promptMatch: 81 }]),
    );
  const found = await searchHistory('needle');
  expect(found).not.toMatch(lone);
  expect(found).toContain('😀 needle');

  jest
    .mocked(NativeTasks.searchTurns)
    .mockResolvedValue(
      JSON.stringify([
        { ...turn(816, `${'b'.repeat(159)}😀 tail`, 'Ok.'), promptMatch: 0 },
      ]),
    );
  const ending = await searchHistory('b');
  expect(ending).not.toMatch(lone);
  expect(ending).toContain(`${'b'.repeat(159)}😀…`);

  jest.mocked(NativeTasks.readSessions).mockResolvedValue(
    JSON.stringify([
      {
        id: '700',
        startedAt: null,
        endedAt: null,
        turns: 1,
        prompt: `${'c'.repeat(79)}😀 more`,
      },
    ]),
  );
  const [index] = await sessionIndex();
  expect(index.content).not.toMatch(lone);
  expect(index.content).toContain(`${'c'.repeat(79)}😀…`);
});

test('shows each match with its session, time and text around the first word found', async () => {
  jest.mocked(NativeTasks.searchTurns).mockResolvedValue(
    JSON.stringify([
      {
        ...turn(
          815,
          `${'a'.repeat(100)} flights to Berlin ${'b'.repeat(200)}`,
          'Booked.',
        ),
        promptMatch: 101,
        replyMatch: null,
      },
    ]),
  );

  expect(await searchHistory('berlin flights')).toBe(
    `Turns containing "berlin flights", newest first:
- Session 812 · ${when}
  User: …${'a'.repeat(59)} flights to Berlin ${'b'.repeat(82)}…
  Agent: Booked.`,
  );
  expect(NativeTasks.searchTurns).toHaveBeenCalledWith('berlin flights', 10);

  jest.mocked(NativeTasks.searchTurns).mockResolvedValue('[]');
  expect(await searchHistory('Paris')).toBe(
    'No saved turn contains every word of "Paris".',
  );
});
