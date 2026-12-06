import type { Memory, Model } from '../src/agent';
import {
  applyDream,
  dream,
  dreamDelayMs,
  dreamInput,
  idleDreamer,
  parseDream,
} from '../src/dream';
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
    stored = JSON.stringify({ memories: [asked, learned], dreamt: '3' });
    const turnsAfter = jest.fn().mockResolvedValue(turns);
    const source = { latestId: async () => '5', turnsAfter };
    const model = jest
      .fn<ReturnType<Model>, Parameters<Model>>()
      .mockResolvedValue(finish(changes));

    await expect(
      dream(model, source, new AbortController().signal, '2026-12-06'),
    ).resolves.toEqual({ added: 1, updated: 1, forgotten: 0 });

    expect(turnsAfter).toHaveBeenCalledWith('3');
    expect(model.mock.calls[0][1]).toEqual(dreamInput([asked, learned], turns));
    expect(await memories.read()).toEqual({
      memories: [
        asked,
        { id: 'm-pzn001', text: 'Lives in Berlin', learned: '2026-12-06' },
        expect.objectContaining({ text: 'Is vegetarian' }),
      ],
      dreamt: '5',
    });
  });

  test('starts after the newest turn instead of reading the whole history', async () => {
    stored = JSON.stringify({ memories: [asked], dreamt: null });
    const model = jest.fn<ReturnType<Model>, Parameters<Model>>();
    const turnsAfter = jest.fn();

    await expect(
      dream(
        model,
        { latestId: async () => '42', turnsAfter },
        new AbortController().signal,
        '2026-12-06',
      ),
    ).resolves.toBeNull();

    expect(model).not.toHaveBeenCalled();
    expect(turnsAfter).not.toHaveBeenCalled();
    expect(await memories.read()).toEqual({ memories: [asked], dreamt: '42' });
  });

  test('skips the model when nothing is new', async () => {
    stored = JSON.stringify({ memories: [], dreamt: '3' });
    const model = jest.fn<ReturnType<Model>, Parameters<Model>>();

    await expect(
      dream(
        model,
        { latestId: async () => '3', turnsAfter: async () => [] },
        new AbortController().signal,
        '2026-12-06',
      ),
    ).resolves.toBeNull();
    expect(model).not.toHaveBeenCalled();
  });

  test('keeps everything when the reply is invalid, fails or comes after cancelling', async () => {
    stored = JSON.stringify({ memories: [asked], dreamt: '3' });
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
          { latestId: async () => '5', turnsAfter: async () => turns },
          new AbortController().signal,
          '2026-12-06',
        ),
      ).rejects.toThrow();
    }
    await expect(
      dream(
        late,
        { latestId: async () => '5', turnsAfter: async () => turns },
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
    stored = JSON.stringify({ memories: [], dreamt: '3' });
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
      { latestId: async () => '5', turnsAfter: async () => turns },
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
      dreamt: '3',
    });
  });

  test('marks no starting turn once cancelled', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      dream(
        jest.fn<ReturnType<Model>, Parameters<Model>>(),
        { latestId: async () => '42', turnsAfter: jest.fn() },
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
