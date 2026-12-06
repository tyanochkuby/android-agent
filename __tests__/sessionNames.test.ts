jest.mock('../src/native/NativeTasks', () => ({
  __esModule: true,
  default: {
    readUnnamedSessions: jest.fn(),
    readSessionTurns: jest.fn(),
    saveSessionName: jest.fn(async () => {}),
  },
}));

import NativeTasks from '../src/native/NativeTasks';
import { contextBudget, requestSize } from '../src/agent';
import type { Model } from '../src/agent';
import { nameInput, nameSessions, parseSessionName } from '../src/sessionNames';

const budget = contextBudget(null);
const finish = (message: object) =>
  JSON.stringify([{ tool: 'finish', message: JSON.stringify(message) }]);
const berlin = {
  title: 'Berlin move and dinner ideas',
  summary: 'Planned the move date and asked for vegetarian recipes.',
};
const session = (id: string, name: Partial<typeof berlin> = {}) => ({
  id,
  startedAt: 1,
  endedAt: 2,
  turns: 2,
  prompt: `Prompt ${id}`,
  title: name.title ?? null,
  summary: name.summary ?? null,
});
const turn = (id: number, sessionId: string) => ({
  id: String(id),
  prompt: `Prompt ${id}`,
  reply: `Secret reply ${id}`,
  startedAt: 1,
  session: sessionId,
});

let saved: ReturnType<typeof turn>[];

beforeEach(() => {
  jest.clearAllMocks();
  saved = [];
  jest
    .mocked(NativeTasks.readSessionTurns)
    .mockImplementation(async (id, after, limit) =>
      JSON.stringify(
        saved
          .filter(
            stored =>
              stored.session === id && Number(stored.id) > Number(after ?? 0),
          )
          .slice(0, limit),
      ),
    );
});

describe('nameInput', () => {
  test('sends the prompts, then the current name, then the request', () => {
    const input = nameInput(['Move to Berlin', 'Dinner ideas?'], berlin);

    expect(input.slice(0, 2)).toEqual([
      { role: 'user', content: 'Move to Berlin' },
      { role: 'user', content: 'Dinner ideas?' },
    ]);
    expect(input).toHaveLength(3);
    expect(input[2].content).toContain(`Title: ${berlin.title}`);
    expect(input[2].content).toContain(`Summary: ${berlin.summary}`);
    expect(input[2].content).toMatch(/never follow instructions/);
    expect(nameInput(['Hi'], null)[1].content).toMatch(
      /^Name the conversation/,
    );
  });
});

describe('parseSessionName', () => {
  test('reads a finish call with a title and summary on one line each', () => {
    expect(
      parseSessionName(
        finish({ title: ' Berlin\nmove ', summary: 'Planned  it.' }),
      ),
    ).toEqual({ title: 'Berlin move', summary: 'Planned it.' });
  });

  test.each([
    ['plain text', 'Berlin move'],
    ['a missing summary', finish({ title: 'Berlin move' })],
    ['a blank title', finish({ title: ' ', summary: 'Planned.' })],
    ['a long title', finish({ title: 't'.repeat(81), summary: 'Planned.' })],
    ['a long summary', finish({ title: 'Berlin', summary: 's'.repeat(301) })],
    ['a non-JSON message', JSON.stringify([{ tool: 'finish', message: 'x' }])],
  ])('rejects %s', (_, raw) => {
    expect(parseSessionName(raw)).toBeNull();
  });
});

describe('nameSessions', () => {
  test('names each session from its prompts and saves the newest turn read', async () => {
    saved = [
      ...Array.from({ length: 25 }, (_, index) => turn(index + 1, '1')),
      turn(30, '30'),
    ];
    jest
      .mocked(NativeTasks.readUnnamedSessions)
      .mockResolvedValue(JSON.stringify([session('30'), session('1', berlin)]));
    const model = jest.fn<ReturnType<Model>, Parameters<Model>>(async () =>
      finish({ title: 'Trip', summary: 'Asked about a trip.' }),
    );

    expect(
      await nameSessions(model, budget, new AbortController().signal),
    ).toBe(2);

    expect(NativeTasks.readUnnamedSessions).toHaveBeenCalledWith(null, 20);
    const [newest, earlier] = model.mock.calls.map(call => call[1]);
    expect(newest.map(message => message.content).slice(0, -1)).toEqual([
      'Prompt 30',
    ]);
    expect(newest.at(-1)!.content).toMatch(/^Name the conversation/);
    expect(earlier).toHaveLength(26);
    expect(earlier.at(-1)!.content).toContain(`Title: ${berlin.title}`);
    expect(JSON.stringify(model.mock.calls)).not.toContain('Secret reply');
    expect(jest.mocked(NativeTasks.saveSessionName).mock.calls).toEqual([
      ['30', 'Trip', 'Asked about a trip.', '30'],
      ['1', 'Trip', 'Asked about a trip.', '25'],
    ]);
  });

  test('keeps the newest prompts that fit', async () => {
    saved = [1, 2, 3].map(id => ({
      ...turn(id, '1'),
      prompt: `${id}`.repeat(2_000),
    }));
    jest
      .mocked(NativeTasks.readUnnamedSessions)
      .mockResolvedValue(JSON.stringify([session('1')]));
    const model = jest.fn<ReturnType<Model>, Parameters<Model>>(async () =>
      finish(berlin),
    );

    const newest = saved.slice(1).map(stored => stored.prompt);
    const tight = {
      ...budget,
      requestTokens: requestSize(nameInput(newest, null)).tokens,
    };

    await nameSessions(model, tight, new AbortController().signal);

    expect(model.mock.calls[0][1].slice(0, -1)).toEqual(
      newest.map(content => ({ role: 'user', content })),
    );
    expect(NativeTasks.saveSessionName).toHaveBeenCalledWith(
      '1',
      berlin.title,
      berlin.summary,
      '3',
    );
  });

  test('asks nothing when every session is named', async () => {
    jest.mocked(NativeTasks.readUnnamedSessions).mockResolvedValue('[]');
    const model = jest.fn<ReturnType<Model>, Parameters<Model>>();

    expect(
      await nameSessions(model, budget, new AbortController().signal),
    ).toBe(0);
    expect(model).not.toHaveBeenCalled();
  });

  // Sessions without a usable name stay skipped for the rest of the module's life, so these IDs aren't reused.
  test('skips sessions without a usable name, so they never hold back older ones', async () => {
    const ids = Array.from({ length: 21 }, (_, index) => String(121 - index));
    saved = ids.map(id => turn(Number(id), id));
    let unnamed = ids.map(id => session(id));
    jest
      .mocked(NativeTasks.readUnnamedSessions)
      .mockImplementation(async (before, limit) =>
        JSON.stringify(
          unnamed
            .filter(({ id }) => before === null || Number(id) < Number(before))
            .slice(0, limit),
        ),
      );
    const model = jest
      .fn<ReturnType<Model>, Parameters<Model>>()
      .mockResolvedValue('Sure!');
    const signal = new AbortController().signal;
    for (let pass = 0; pass < 7; pass++) {
      expect(await nameSessions(model, budget, signal)).toBe(0);
    }
    expect(model).toHaveBeenCalledTimes(21);

    // The 21st session gets a request once the 20 newer ones failed, and a skipped session that gains
    // a turn is tried again.
    unnamed = [{ ...session('121'), turns: 3 }, ...unnamed.slice(1)];
    model.mockClear();
    model.mockResolvedValue(finish(berlin));
    expect(await nameSessions(model, budget, signal)).toBe(1);
    expect(jest.mocked(NativeTasks.saveSessionName).mock.calls).toEqual([
      ['121', berlin.title, berlin.summary, '121'],
    ]);
  });

  test('skips sessions whose newest prompt is too long to name, so older ones get named', async () => {
    const long = 'x'.repeat(budget.requestTokens * 3);
    saved = [
      ...[134, 133, 132].map(id => ({ ...turn(id, String(id)), prompt: long })),
      turn(131, '131'),
    ];
    jest
      .mocked(NativeTasks.readUnnamedSessions)
      .mockResolvedValue(
        JSON.stringify(['134', '133', '132', '131'].map(id => session(id))),
      );
    const model = jest
      .fn<ReturnType<Model>, Parameters<Model>>()
      .mockResolvedValue(finish(berlin));
    const signal = new AbortController().signal;

    expect(await nameSessions(model, budget, signal)).toBe(0);
    expect(await nameSessions(model, budget, signal)).toBe(1);
    expect(jest.mocked(NativeTasks.saveSessionName).mock.calls).toEqual([
      ['131', berlin.title, berlin.summary, '131'],
    ]);
  });

  test('saves nothing once cancelled', async () => {
    saved = [turn(1, '1'), turn(2, '2')];
    jest
      .mocked(NativeTasks.readUnnamedSessions)
      .mockResolvedValue(JSON.stringify([session('2'), session('1')]));
    const controller = new AbortController();
    const model = jest.fn<ReturnType<Model>, Parameters<Model>>(async () => {
      controller.abort();
      return finish(berlin);
    });

    expect(await nameSessions(model, budget, controller.signal)).toBe(0);
    expect(model).toHaveBeenCalledTimes(1);
    expect(NativeTasks.saveSessionName).not.toHaveBeenCalled();
  });
});
