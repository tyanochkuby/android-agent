import { contextBudget } from '../src/agent';
import type { Memory, Model } from '../src/agent';
import {
  applyDream,
  dream,
  dreamDelayMs,
  dreamInput,
  idleDreamer,
  parseDream,
} from '../src/dream';
import type { DreamSource, DreamTurn } from '../src/dream';
import { maxMemories, memories } from '../src/memories';
import NativeTasks from '../src/native/NativeTasks';

jest.mock('../src/native/NativeTasks', () => ({
  readMemories: jest.fn(),
  saveMemories: jest.fn(),
}));

let stored: string | null = null;

beforeEach(() => {
  stored = null;
  jest.mocked(NativeTasks.readMemories).mockImplementation(async () => stored);
  jest.mocked(NativeTasks.saveMemories).mockImplementation(async value => {
    stored = value;
  });
});

const asked: Memory = { id: 'm-tea001', text: 'Likes genmaicha' };
const learned: Memory = {
  id: 'm-pzn001',
  text: 'Lives in Poznań',
  learned: '2026-11-01',
};
const turns = [
  { id: '4', prompt: 'I moved to Berlin last week', reply: 'Congratulations!' },
  { id: '5', prompt: 'Set a pasta timer', reply: 'Timer set.' },
];
const owner = 'chatgpt:a';
const budget = contextBudget(null);
const source = (
  latestId: string | null,
  turnsAfter: DreamSource['turnsAfter'],
) => ({ owner, latestId: async () => latestId, turnsAfter, budget });
// Reads like the conversation does: the newest turns that `keep` accepts.
const newestOf =
  (all: DreamTurn[]): DreamSource['turnsAfter'] =>
  async (_after, keep) => {
    const read: DreamTurn[] = [];
    for (const turn of [...all].reverse()) {
      if (!keep([turn, ...read])) break;
      read.unshift(turn);
    }
    return read;
  };
const finish = (message: object) =>
  JSON.stringify([{ tool: 'finish', message: JSON.stringify(message) }]);

describe('dreamInput', () => {
  test("sends only the user's messages, then the memories marked by source, then the request", () => {
    const input = dreamInput([asked, learned], turns);

    expect(input.slice(0, 2)).toEqual([
      { role: 'user', content: 'I moved to Berlin last week' },
      { role: 'user', content: 'Set a pasta timer' },
    ]);
    expect(input).toHaveLength(3);
    expect(JSON.stringify(input)).not.toContain('Congratulations!');
    expect(input[2].content).toContain('- m-tea001 (asked): Likes genmaicha');
    expect(input[2].content).toContain('- m-pzn001 (learned): Lives in Poznań');
  });
});

describe('parseDream', () => {
  test('reads the changes from a finish call', () => {
    const changes = {
      add: ['Is vegetarian'],
      update: [{ id: 'm-pzn001', text: 'Lives in Berlin' }],
      forget: ['m-old001'],
    };

    expect(parseDream(finish(changes))).toEqual(changes);
  });

  test('refuses a reply that is not a finish call with the changes', () => {
    expect(parseDream('[{"tool":"list_timers"}]')).toBeNull();
    expect(parseDream(finish({ add: 'Is vegetarian' }))).toBeNull();
    expect(
      parseDream(JSON.stringify([{ tool: 'finish', message: 'Nothing new.' }])),
    ).toBeNull();
  });
});

describe('applyDream', () => {
  const today = '2026-12-06';

  test('adds, updates and forgets learned memories', () => {
    const old = { id: 'm-old001', text: 'Has a cold', learned: '2026-11-02' };

    const next = applyDream(
      [asked, learned, old],
      {
        add: ['Is vegetarian'],
        update: [{ id: 'm-pzn001', text: 'Lives in Berlin' }],
        forget: ['m-old001'],
      },
      today,
    );

    expect(next).toEqual([
      asked,
      { id: 'm-pzn001', text: 'Lives in Berlin', learned: today },
      {
        id: expect.stringMatching(/^m-[a-z0-9]{6}$/),
        text: 'Is vegetarian',
        learned: today,
      },
    ]);
  });

  test('skips an update that repeats another memory', () => {
    expect(
      applyDream(
        [asked, learned],
        {
          add: [],
          update: [{ id: 'm-pzn001', text: ' likes GENMAICHA ' }],
          forget: [],
        },
        today,
      ),
    ).toEqual([asked, learned]);

    const other = { id: 'm-old001', text: 'Has a cold', learned: '2026-11-02' };
    expect(
      applyDream(
        [learned, other],
        {
          add: [],
          update: [
            { id: 'm-pzn001', text: 'Lives in Berlin' },
            { id: 'm-old001', text: 'lives in berlin' },
          ],
          forget: [],
        },
        today,
      ),
    ).toEqual([{ ...learned, text: 'Lives in Berlin', learned: today }, other]);
  });

  test('never changes what the user asked to keep', () => {
    expect(
      applyDream(
        [asked],
        {
          add: [],
          update: [{ id: 'm-tea001', text: 'Likes sencha' }],
          forget: ['m-tea001'],
        },
        today,
      ),
    ).toEqual([asked]);
  });

  test('skips duplicates, empty or long facts, unknown IDs and facts past the limit', () => {
    const full = Array.from({ length: maxMemories - 1 }, (_, index) => ({
      id: `m-${String(index).padStart(6, '0')}`,
      text: `Fact ${index}`,
    }));

    const next = applyDream(
      full,
      {
        add: [
          'fact 3',
          ' ',
          'x'.repeat(201),
          ' Is vegetarian ',
          'Runs on Sundays',
        ],
        update: [{ id: 'm-nope01', text: 'Lives in Berlin' }],
        forget: ['m-nope02'],
      },
      today,
    );

    expect(next).toHaveLength(maxMemories);
    expect(next.at(-1)).toMatchObject({
      text: 'Is vegetarian',
      learned: today,
    });
  });
});

describe('dream', () => {
  const changes = {
    add: ['Is vegetarian'],
    update: [{ id: 'm-pzn001', text: 'Lives in Berlin' }],
    forget: [],
  };

  test('learns from the turns since the last dream and moves past them', async () => {
    stored = JSON.stringify({
      memories: [asked, learned],
      dreamt: { [owner]: '3', 'companion:b': '9' },
    });
    const turnsAfter = jest.fn().mockResolvedValue(turns);
    const model = jest
      .fn<ReturnType<Model>, Parameters<Model>>()
      .mockResolvedValue(finish(changes));

    await expect(
      dream(
        model,
        source('5', turnsAfter),
        new AbortController().signal,
        '2026-12-06',
      ),
    ).resolves.toEqual({ added: 1, updated: 1, forgotten: 0 });

    expect(turnsAfter).toHaveBeenCalledWith('3', expect.any(Function));
    expect(model.mock.calls[0][1]).toEqual(dreamInput([asked, learned], turns));
    expect(await memories.read()).toEqual({
      memories: [
        asked,
        { id: 'm-pzn001', text: 'Lives in Berlin', learned: '2026-12-06' },
        expect.objectContaining({ text: 'Is vegetarian' }),
      ],
      dreamt: { [owner]: '5', 'companion:b': '9' },
    });
  });

  test("keeps each connection's place, so one connection never skips another's turns", async () => {
    stored = JSON.stringify({ memories: [], dreamt: { 'companion:b': '9' } });
    const turnsAfter = jest.fn();

    await dream(
      jest.fn<ReturnType<Model>, Parameters<Model>>(),
      source('7', turnsAfter),
      new AbortController().signal,
      '2026-12-06',
    );

    expect(turnsAfter).not.toHaveBeenCalled();
    expect(JSON.parse(stored!).dreamt).toEqual({
      'companion:b': '9',
      [owner]: '7',
    });
  });

  describe('within the request budget', () => {
    const tooLong = 'x'.repeat(budget.requestTokens * 3);
    const nothing = finish({ add: [], update: [], forget: [] });

    test('leaves the oldest turns out', async () => {
      stored = JSON.stringify({ memories: [], dreamt: { [owner]: '3' } });
      const model = jest
        .fn<ReturnType<Model>, Parameters<Model>>()
        .mockResolvedValue(nothing);

      await dream(
        model,
        source(
          '5',
          newestOf([{ id: '4', prompt: tooLong, reply: null }, turns[1]]),
        ),
        new AbortController().signal,
        '2026-12-06',
      );

      expect(model.mock.calls[0][1]).toEqual(dreamInput([], [turns[1]]));
      expect(JSON.parse(stored!).dreamt).toEqual({ [owner]: '5' });
    });

    test('counts only the prompts it sends, not the replies', async () => {
      stored = JSON.stringify({ memories: [], dreamt: { [owner]: '3' } });
      const chatty = { id: '4', prompt: 'I moved to Berlin', reply: tooLong };
      const model = jest
        .fn<ReturnType<Model>, Parameters<Model>>()
        .mockResolvedValue(nothing);

      await dream(
        model,
        source('4', newestOf([chatty])),
        new AbortController().signal,
        '2026-12-06',
      );

      expect(model.mock.calls[0][1]).toEqual(dreamInput([], [chatty]));
    });

    test('moves past a prompt too long to read', async () => {
      stored = JSON.stringify({ memories: [], dreamt: { [owner]: '3' } });
      const model = jest.fn<ReturnType<Model>, Parameters<Model>>();

      await expect(
        dream(
          model,
          source('4', newestOf([{ id: '4', prompt: tooLong, reply: null }])),
          new AbortController().signal,
          '2026-12-06',
        ),
      ).resolves.toBeNull();

      expect(model).not.toHaveBeenCalled();
      expect(JSON.parse(stored!).dreamt).toEqual({ [owner]: '4' });
    });
  });

  test('starts after the newest turn instead of reading the whole history', async () => {
    stored = JSON.stringify({ memories: [asked], dreamt: {} });
    const model = jest.fn<ReturnType<Model>, Parameters<Model>>();
    const turnsAfter = jest.fn();

    await expect(
      dream(
        model,
        source('42', turnsAfter),
        new AbortController().signal,
        '2026-12-06',
      ),
    ).resolves.toBeNull();

    expect(model).not.toHaveBeenCalled();
    expect(turnsAfter).not.toHaveBeenCalled();
    expect(await memories.read()).toEqual({
      memories: [asked],
      dreamt: { [owner]: '42' },
    });
  });

  test('skips the model when nothing is new', async () => {
    stored = JSON.stringify({ memories: [], dreamt: { [owner]: '3' } });
    const model = jest.fn<ReturnType<Model>, Parameters<Model>>();

    await expect(
      dream(
        model,
        source('3', async () => []),
        new AbortController().signal,
        '2026-12-06',
      ),
    ).resolves.toBeNull();
    expect(model).not.toHaveBeenCalled();
  });

  test('keeps everything when the reply is invalid, fails or comes after cancelling', async () => {
    stored = JSON.stringify({ memories: [asked], dreamt: { [owner]: '3' } });
    const before = stored;
    const controller = new AbortController();
    const late = jest.fn<ReturnType<Model>, Parameters<Model>>(async () => {
      controller.abort();
      return finish(changes);
    });

    for (const model of [
      jest
        .fn<ReturnType<Model>, Parameters<Model>>()
        .mockResolvedValue('nonsense'),
      jest
        .fn<ReturnType<Model>, Parameters<Model>>()
        .mockRejectedValue(new Error('offline')),
    ]) {
      await expect(
        dream(
          model,
          source('5', async () => turns),
          new AbortController().signal,
          '2026-12-06',
        ),
      ).rejects.toThrow();
    }
    await expect(
      dream(
        late,
        source('5', async () => turns),
        controller.signal,
        '2026-12-06',
      ),
    ).resolves.toBeNull();

    expect(stored).toBe(before);
  });
});

describe('dream cancellation', () => {
  const changes = { add: ['Is vegetarian'], update: [], forget: [] };

  test('saves nothing when cancelled while its save waits for another change', async () => {
    stored = JSON.stringify({ memories: [], dreamt: { [owner]: '3' } });
    let release = () => {};
    jest.mocked(NativeTasks.saveMemories).mockImplementationOnce(
      value =>
        new Promise<void>(resolve => {
          release = () => {
            stored = value;
            resolve();
          };
        }),
    );
    const controller = new AbortController();
    const slowSave = memories.remember('Takes coffee black');
    const dreaming = dream(
      jest
        .fn<ReturnType<Model>, Parameters<Model>>()
        .mockResolvedValue(finish(changes)),
      source('5', async () => turns),
      controller.signal,
      '2026-12-06',
    );
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    controller.abort();
    release();

    await expect(dreaming).resolves.toBeNull();
    await slowSave;
    expect(await memories.read()).toEqual({
      memories: [expect.objectContaining({ text: 'Takes coffee black' })],
      dreamt: { [owner]: '3' },
    });
  });

  test('marks no starting turn once cancelled', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      dream(
        jest.fn<ReturnType<Model>, Parameters<Model>>(),
        source('42', jest.fn()),
        controller.signal,
        '2026-12-06',
      ),
    ).resolves.toBeNull();
    expect(stored).toBeNull();
  });
});

describe('idleDreamer', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('dreams once the app has been idle long enough', () => {
    const dreamer = idleDreamer();
    const run = jest.fn(async () => {});

    dreamer.start(run);
    jest.advanceTimersByTime(dreamDelayMs - 1);
    expect(run).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);

    expect(run).toHaveBeenCalledTimes(1);
  });

  test('stops waiting, and cancels a dream already running', () => {
    const dreamer = idleDreamer();
    const run = jest.fn(async (_signal: AbortSignal) => {});

    dreamer.start(run);
    dreamer.stop();
    jest.advanceTimersByTime(dreamDelayMs);
    expect(run).not.toHaveBeenCalled();

    dreamer.start(run);
    jest.advanceTimersByTime(dreamDelayMs);
    dreamer.stop();

    expect(run.mock.calls[0][0].aborted).toBe(true);
  });
});
