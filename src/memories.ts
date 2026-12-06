import type { Memory } from './agent';
import NativeTasks from './native/NativeTasks';

export const maxMemories = 50;

// The memories, oldest first, and the newest turn dreaming has read for each history owner.
export type MemoryState = {
  memories: Memory[];
  dreamt: Record<string, string>;
};

const listeners = new Set<(memories: Memory[]) => void>();
let pending: Promise<unknown> = Promise.resolve();

// Runs one change after another, so a forget from Settings can't undo a save from a running request.
function serially<T>(change: () => Promise<T>) {
  const next = pending.then(change);
  pending = next.catch(() => {});
  return next;
}

async function read(): Promise<MemoryState> {
  const saved = await NativeTasks.readMemories();
  return saved === null ? { memories: [], dreamt: {} } : JSON.parse(saved);
}

async function save(next: MemoryState) {
  await NativeTasks.saveMemories(JSON.stringify(next));
  listeners.forEach(listener => listener(next.memories));
}

export const sameText = (a: string, b: string) =>
  a.toLowerCase() === b.toLowerCase();

export function newMemoryId() {
  return `m-${Math.random().toString(36).slice(2, 8).padEnd(6, '0')}`;
}

// The memories on this phone. Every connection receives them with each request.
export const memories = {
  read,
  list: async () => (await read()).memories,
  remember: (text: string) =>
    serially(async () => {
      const state = await read();
      // Asking for a learned fact makes it the user's, so dreaming no longer changes it.
      const known = state.memories.find(memory => sameText(memory.text, text));
      if (known && !known.learned) return known;
      if (known) {
        const kept = { id: known.id, text };
        await save({
          ...state,
          memories: state.memories.map(memory =>
            memory === known ? kept : memory,
          ),
        });
        return kept;
      }
      if (state.memories.length >= maxMemories) {
        throw new Error('Memory is full. Forget something first.');
      }
      const memory = { id: newMemoryId(), text };
      await save({ ...state, memories: [...state.memories, memory] });
      return memory;
    }),
  forget: (id: string) =>
    serially(async () => {
      const state = await read();
      const memory = state.memories.find(saved => saved.id === id);
      if (!memory) throw new Error(`No memory ${id}.`);
      await save({
        ...state,
        memories: state.memories.filter(saved => saved !== memory),
      });
      return memory;
    }),
  // Saves a dream: `change` maps the latest memories to the new ones, and `owner`'s newest read turn moves
  // forward to `dreamt` with them. Resolves false without saving once `signal` has ended the dream, even
  // while the save waited its turn.
  dream: (
    owner: string,
    dreamt: string,
    signal: AbortSignal,
    change: (memories: Memory[]) => Memory[],
  ) =>
    serially(async () => {
      const state = await read();
      if (signal.aborted) return false;
      await save({
        memories: change(state.memories),
        dreamt: { ...state.dreamt, [owner]: dreamt },
      });
      return true;
    }),
  subscribe(listener: (memories: Memory[]) => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
