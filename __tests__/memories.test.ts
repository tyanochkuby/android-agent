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

test('remembers a fact once and forgets it', async () => {
  const tea = await memories.remember('Likes genmaicha');

  expect(tea.id).toMatch(/^m-[a-z0-9]{6}$/);
  await expect(memories.remember('Likes genmaicha')).resolves.toEqual(tea);
  await expect(memories.list()).resolves.toEqual([tea]);

  await expect(memories.forget(tea.id)).resolves.toEqual(tea);
  await expect(memories.list()).resolves.toEqual([]);
  await expect(memories.forget(tea.id)).rejects.toThrow(`No memory ${tea.id}.`);
});

test('refuses a memory when full', async () => {
  stored = JSON.stringify({
    memories: Array.from({ length: maxMemories }, (_, index) => ({
      id: `m-${String(index).padStart(6, '0')}`,
      text: `Fact ${index}`,
    })),
    dreamt: {},
  });

  await expect(memories.remember('One more')).rejects.toThrow(
    'Memory is full. Forget something first.',
  );
});

test('keeps changes made at the same time', async () => {
  const old = await memories.remember('Likes sencha');

  await Promise.all([
    memories.remember('Likes genmaicha'),
    memories.forget(old.id),
    memories.remember('Takes coffee black'),
  ]);

  expect((await memories.list()).map(memory => memory.text)).toEqual([
    'Likes genmaicha',
    'Takes coffee black',
  ]);
});

test('saves a dream on the latest memories', async () => {
  const tea = await memories.remember('Likes genmaicha');

  await Promise.all([
    memories.dream('chatgpt:a', '7', new AbortController().signal, saved => [
      ...saved,
      { id: 'm-veg001', text: 'Is vegetarian', learned: '2026-12-06' },
    ]),
    memories.remember('Takes coffee black'),
  ]);

  expect(await memories.read()).toEqual({
    memories: [
      tea,
      { id: 'm-veg001', text: 'Is vegetarian', learned: '2026-12-06' },
      expect.objectContaining({ text: 'Takes coffee black' }),
    ],
    dreamt: { 'chatgpt:a': '7' },
  });
});

test("makes a learned fact the user's when they ask for it", async () => {
  stored = JSON.stringify({
    memories: [
      { id: 'm-veg001', text: 'Is vegetarian', learned: '2026-12-06' },
    ],
    dreamt: { 'chatgpt:a': '3' },
  });

  await expect(memories.remember('is vegetarian')).resolves.toEqual({
    id: 'm-veg001',
    text: 'is vegetarian',
  });
  await expect(memories.remember('IS VEGETARIAN')).resolves.toEqual({
    id: 'm-veg001',
    text: 'is vegetarian',
  });
  expect(await memories.list()).toEqual([
    { id: 'm-veg001', text: 'is vegetarian' },
  ]);
});

test('tells subscribers about changes', async () => {
  const listener = jest.fn();
  const unsubscribe = memories.subscribe(listener);

  const tea = await memories.remember('Likes genmaicha');
  unsubscribe();
  await memories.forget(tea.id);

  expect(listener).toHaveBeenCalledTimes(1);
  expect(listener).toHaveBeenCalledWith([tea]);
});
