jest.mock('../src/native/NativeTasks', () => ({
  __esModule: true,
  default: {
    readConversation: jest.fn(),
    readCompletedTurns: jest.fn(),
    readCheckpoint: jest.fn(),
    saveCheckpoint: jest.fn(),
  },
}));

import NativeTasks from '../src/native/NativeTasks';
import { conversation } from '../src/conversation';
import { instructions, requestSize, runAgent } from '../src/agent';
import type { AgentTools, Message } from '../src/agent';

type Stored = {
  id: string;
  prompt: string;
  reply: string | null;
  status: string;
  detail: null;
  taskIds: string[];
  session?: string;
};

let turns: Stored[] = [];
let checkpoints: { summary: string; covers: string }[] = [];

const add = (count: number, status = 'COMPLETED') => {
  for (let i = 0; i < count; i++) {
    const id = String(turns.length + 1);
    turns.push({
      id,
      prompt: `Prompt ${id} ${'x'.repeat(200)}`,
      reply: status === 'COMPLETED' ? `Reply ${id}` : null,
      status,
      detail: null,
      taskIds: [],
    });
  }
};

const summarize = (summary = 'Earlier: user owns a dog named Rex.') =>
  jest.fn(async (_: string, input: Message[]) =>
    input[input.length - 1].content.startsWith('Summarize')
      ? JSON.stringify([{ tool: 'finish', message: summary }])
      : JSON.stringify([{ tool: 'finish', message: 'unused' }]),
  );

// Each stored turn adds roughly 95 estimated tokens to the request.
const base = requestSize([]).tokens;
const budget = {
  requestTokens: base + 1_700,
  historyTokens: base + 1_000,
  compactAt: base + 700,
  payloadBytes: Infinity,
};

beforeEach(() => {
  jest.clearAllMocks();
  turns = [];
  checkpoints = [];
  jest
    .mocked(NativeTasks.readConversation)
    .mockImplementation(async (before, limit) =>
      JSON.stringify(
        turns
          .filter(turn => before === null || Number(turn.id) < Number(before))
          .reverse()
          .slice(0, limit),
      ),
    );
  jest
    .mocked(NativeTasks.readCompletedTurns)
    .mockImplementation(async (after, limit) =>
      JSON.stringify(
        turns
          .filter(
            turn =>
              turn.status === 'COMPLETED' &&
              Number(turn.id) > Number(after ?? 0),
          )
          .slice(0, limit),
      ),
    );
  jest
    .mocked(NativeTasks.readCheckpoint)
    .mockImplementation(async () =>
      checkpoints.length
        ? JSON.stringify(checkpoints[checkpoints.length - 1])
        : null,
    );
  jest
    .mocked(NativeTasks.saveCheckpoint)
    .mockImplementation(async (summary, covers) => {
      checkpoints.push({ summary, covers });
    });
});

test('normal turns extend the previous input as a prefix', async () => {
  const model = summarize();
  add(1);
  add(1, 'FAILED');
  add(1);
  const first = await conversation.context(model, budget);
  add(1, 'INTERRUPTED');
  add(1);
  const second = await conversation.context(model, budget);

  expect(first.map(message => message.content)).toEqual([
    turns[0].prompt,
    'Reply 1',
    turns[2].prompt,
    'Reply 3',
  ]);
  expect(second.slice(0, first.length)).toEqual(first);
  expect(second).toHaveLength(6);
  expect(model).not.toHaveBeenCalled();
});

test('compaction appends its request to the same prefix and switches to the saved checkpoint', async () => {
  const model = summarize();
  add(8);
  const before = await conversation.context(model, {
    ...budget,
    compactAt: Infinity,
  });
  add(5);
  const after = await conversation.context(model, budget);

  expect(model).toHaveBeenCalledTimes(1);
  const request = model.mock.calls[0][1];
  expect(request.slice(0, before.length)).toEqual(before);
  expect(request[request.length - 1].content).toMatch(/^Summarize/);
  const covers = turns[(request.length - 1) / 2 - 1].id;
  expect(checkpoints).toEqual([
    { summary: 'Earlier: user owns a dog named Rex.', covers },
  ]);
  expect(after[0].content).toContain('user owns a dog named Rex');
  expect(after[1].content).toBe(turns[Number(covers)].prompt);
  expect(after.length).toBe(1 + 2 * (turns.length - Number(covers)));

  // A later turn reuses the checkpoint without summarizing again.
  add(1);
  const next = await conversation.context(model, budget);
  expect(next.slice(0, after.length)).toEqual(after);
  expect(model).toHaveBeenCalledTimes(1);
});

const prefixOf = (checkpoint: string, from: number) => [
  {
    role: 'user',
    content: `Summary of earlier conversation turns:\n${checkpoint}`,
  },
  ...turns.slice(from).flatMap(turn => [
    { role: 'user', content: turn.prompt },
    { role: 'assistant', content: turn.reply },
  ]),
];

test.each([
  ['the model fails', () => jest.fn().mockRejectedValue(new Error('offline'))],
  [
    'the reply runs a tool',
    () => jest.fn().mockResolvedValue(JSON.stringify([{ tool: 'observe_ui' }])),
  ],
  ['the reply is not valid', () => jest.fn().mockResolvedValue('not json')],
])(
  'keeps the previous checkpoint without saving when %s',
  async (_, makeModel) => {
    checkpoints = [{ summary: 'Earlier summary.', covers: '2' }];
    add(10);
    const model = makeModel();
    const input = await conversation.context(model, budget);

    expect(model).toHaveBeenCalledTimes(1);
    expect(NativeTasks.saveCheckpoint).not.toHaveBeenCalled();
    expect(input).toEqual(prefixOf('Earlier summary.', 2));
  },
);

test('keeps the previous checkpoint when saving is rejected', async () => {
  jest.mocked(NativeTasks.saveCheckpoint).mockRejectedValue(new Error('older'));
  checkpoints = [{ summary: 'Earlier summary.', covers: '2' }];
  add(10);
  const input = await conversation.context(summarize(), budget);

  expect(NativeTasks.saveCheckpoint).toHaveBeenCalledTimes(1);
  expect(checkpoints).toEqual([{ summary: 'Earlier summary.', covers: '2' }]);
  expect(input).toEqual(prefixOf('Earlier summary.', 2));
});

test('skips summarizing when the summary request itself is over the limit', async () => {
  add(10);
  const model = summarize();
  const input = await conversation.context(model, {
    ...budget,
    requestTokens: budget.compactAt,
    historyTokens: Infinity,
  });

  expect(model).not.toHaveBeenCalled();
  expect(input).toHaveLength(20);
});

test('summarizes a turn longer than the history budget when the summary request fits', async () => {
  add(2);
  turns[0].prompt = 'x'.repeat(3_600);
  const model = summarize();

  const input = await conversation.context(model, budget);

  expect(model).toHaveBeenCalledTimes(1);
  expect(checkpoints).toHaveLength(1);
  expect(input[0].content).toContain('user owns a dog named Rex');
  expect(requestSize(input).tokens).toBeLessThanOrEqual(budget.historyTokens);
});

test('summarizes past a long turn only as many turns as fit with the summary request', async () => {
  add(2);
  turns[0].prompt = 'x'.repeat(3_600);
  turns[1].prompt = 'y'.repeat(1_000);
  const history = turns.flatMap<Message>(turn => [
    { role: 'user', content: turn.prompt },
    { role: 'assistant', content: turn.reply! },
  ]);
  const model = summarize();

  await conversation.context(model, {
    ...budget,
    requestTokens: Infinity,
    payloadBytes: requestSize(history).bytes,
  });

  expect(model).toHaveBeenCalledTimes(1);
  expect(model.mock.calls[0][1]).toHaveLength(3);
  expect(checkpoints).toEqual([
    { summary: 'Earlier: user owns a dog named Rex.', covers: '1' },
  ]);
});

test('past the hard limit without a summary, sends the newest turns that fit', async () => {
  const model = jest.fn().mockRejectedValue(new Error('offline'));
  add(30);
  const input = await conversation.context(model, budget);

  expect(requestSize(input).tokens).toBeLessThanOrEqual(budget.historyTokens);
  expect(input[input.length - 1].content).toBe('Reply 30');
  expect(input[0].content).not.toBe(turns[0].prompt);

  const idleModel = summarize();
  expect(
    await conversation.compactIdle(
      idleModel,
      budget,
      new AbortController().signal,
    ),
  ).toBe(false);
  expect(idleModel).not.toHaveBeenCalled();
});

test('the HTTP payload bound limits history apart from the token budget', async () => {
  const model = jest.fn().mockRejectedValue(new Error('offline'));
  add(30);
  const payloadBytes = requestSize([]).bytes + 2_000;
  const input = await conversation.context(model, {
    requestTokens: Infinity,
    historyTokens: Infinity,
    compactAt: Infinity,
    payloadBytes,
  });

  expect(requestSize(input).bytes).toBeLessThanOrEqual(payloadBytes);
  expect(input[input.length - 1].content).toBe('Reply 30');
  expect(input.length).toBeLessThan(60);
});

// Turns up to `last` form session 1 and later ones session `last + 1`.
const splitSessions = (last: number) =>
  turns.forEach(turn => {
    turn.session = Number(turn.id) <= last ? '1' : String(last + 1);
  });

test('context holds only the current session and leaves an earlier checkpoint behind', async () => {
  add(3);
  checkpoints = [{ summary: 'Earlier session.', covers: '2' }];
  add(2);
  add(1, 'RUNNING');
  splitSessions(3);
  const model = summarize();

  expect(
    (await conversation.context(model, budget)).map(message => message.content),
  ).toEqual([turns[3].prompt, 'Reply 4', turns[4].prompt, 'Reply 5']);

  checkpoints.push({ summary: 'This session.', covers: '4' });
  expect(
    (await conversation.context(model, budget)).map(message => message.content),
  ).toEqual([
    'Summary of earlier conversation turns:\nThis session.',
    turns[4].prompt,
    'Reply 5',
  ]);
  expect(model).not.toHaveBeenCalled();
});

test('a long session compacts only its own turns', async () => {
  add(3);
  add(10);
  splitSessions(3);
  const model = summarize();

  const input = await conversation.context(model, budget);
  const request = model.mock.calls[0][1];

  expect(request[0].content).toBe(turns[3].prompt);
  expect(JSON.stringify(request)).not.toContain('Reply 3"');
  expect(Number(checkpoints[0].covers)).toBeGreaterThan(4);
  expect(input[0].content).toContain('user owns a dog named Rex');

  add(1);
  splitSessions(3);
  const next = await conversation.context(model, budget);
  const idleModel = summarize('Later summary.');
  expect(
    await conversation.compactIdle(
      idleModel,
      budget,
      new AbortController().signal,
    ),
  ).toBe(true);
  expect(idleModel.mock.calls[0][1].slice(0, -1)).toEqual(next);
  expect(next[0]).toEqual(input[0]);
});

test('context starts from a stored checkpoint without summarizing again', async () => {
  checkpoints = [{ summary: 'User owns a dog named Rex.', covers: '3' }];
  add(4);
  const model = summarize();
  const input = await conversation.context(model, budget);

  expect(input.map(message => message.content)).toEqual([
    'Summary of earlier conversation turns:\nUser owns a dog named Rex.',
    turns[3].prompt,
    'Reply 4',
  ]);
  expect(model).not.toHaveBeenCalled();
});

test('successive model calls reuse the previous request as a prefix, across compaction', async () => {
  const calls: Message[][] = [];
  const model = jest.fn(async (system: string, input: Message[]) => {
    expect(system).toBe(instructions);
    calls.push(input);
    const last = input[input.length - 1].content;
    return JSON.stringify([
      {
        tool: 'finish',
        message: last.startsWith('Summarize')
          ? 'Summary of everything.'
          : `Answer to ${last.slice(0, 8)}`,
      },
    ]);
  });
  const tools = { listMemories: async () => [] } as unknown as AgentTools;
  // Stands in for App: save the prompt, build context, run, save the reply.
  async function ask(prompt: string) {
    const input = await conversation.context(model, budget);
    const reply = await runAgent(prompt, model, tools, false, input, budget);
    turns.push({
      id: String(turns.length + 1),
      prompt,
      reply,
      status: 'COMPLETED',
      detail: null,
      taskIds: [],
    });
  }

  for (let i = 0; i < 12; i++) await ask(`Prompt ${i} ${'x'.repeat(200)}`);

  const summary = calls.findIndex(input =>
    input[input.length - 1].content.startsWith('Summarize'),
  );
  expect(summary).toBeGreaterThan(0);
  // Every request extends the previous one, including the summary request, except the first after compaction.
  calls.forEach((input, i) => {
    expect(requestSize(input).tokens).toBeLessThanOrEqual(budget.requestTokens);
    if (i === 0 || i === summary + 1) return;
    expect(input.slice(0, calls[i - 1].length)).toEqual(calls[i - 1]);
  });
  expect(calls[summary + 1]).toEqual([
    {
      role: 'user',
      content: 'Summary of earlier conversation turns:\nSummary of everything.',
    },
    { role: 'user', content: expect.stringMatching(/^Prompt \d+ /) },
  ]);
});

test('idle compaction summarizes the input the next prompt would send and saves it', async () => {
  const model = summarize();
  checkpoints = [{ summary: 'Earlier summary.', covers: '2' }];
  add(6);
  const before = await conversation.context(model, budget);
  const saved = await conversation.compactIdle(
    model,
    budget,
    new AbortController().signal,
  );

  expect(saved).toBe(true);
  const request = model.mock.calls[0][1];
  expect(request.slice(0, -1)).toEqual(before);
  expect(request[request.length - 1].content).toMatch(/^Summarize/);
  expect(checkpoints[checkpoints.length - 1]).toEqual({
    summary: 'Earlier: user owns a dog named Rex.',
    covers: '6',
  });
  // The next prompt starts from the idle checkpoint without summarizing again.
  expect(await conversation.context(model, budget)).toEqual([
    {
      role: 'user',
      content:
        'Summary of earlier conversation turns:\nEarlier: user owns a dog named Rex.',
    },
  ]);
  expect(model).toHaveBeenCalledTimes(1);
});

test('an idle summary that arrives after its signal aborts is not saved', async () => {
  add(4);
  const controller = new AbortController();
  const model = jest.fn(async () => {
    controller.abort();
    return JSON.stringify([{ tool: 'finish', message: 'Stale summary.' }]);
  });

  expect(await conversation.compactIdle(model, budget, controller.signal)).toBe(
    false,
  );
  expect(NativeTasks.saveCheckpoint).not.toHaveBeenCalled();
});

test('a failed idle summary keeps the previous checkpoint and context', async () => {
  checkpoints = [{ summary: 'Earlier summary.', covers: '2' }];
  add(4);
  const model = jest.fn().mockRejectedValue(new Error('No live connection.'));

  expect(
    await conversation.compactIdle(model, budget, new AbortController().signal),
  ).toBe(false);
  expect(NativeTasks.saveCheckpoint).not.toHaveBeenCalled();
  expect(await conversation.context(summarize(), budget)).toEqual(
    prefixOf('Earlier summary.', 2),
  );
});
