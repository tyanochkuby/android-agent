import { finishMessage, fits, instructions, requestSize } from './agent';
import type { ContextBudget, Message, Model } from './agent';
import NativeTasks from './native/NativeTasks';
import { tasks } from './tasks';
import type { Task } from './tasks';

export type Turn = {
  id: string;
  prompt: string;
  reply: string | null;
  status: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'INTERRUPTED';
  detail: string | null;
  tasks: Task[];
  owner?: string | null;
};

type StoredTurn = Omit<Turn, 'tasks'> & { taskIds: string[] };
type Completed = Pick<Turn, 'id' | 'prompt' | 'reply'>;
type Checkpoint = { summary: string; covers: string };

export type Outcome = { reply: string } | { failure: string };

const summaryHeading = 'Summary of earlier conversation turns:\n';
const summaryRequest = `Summarize the conversation above, including any earlier summary, so the summary can replace it. Keep names, facts, preferences, decisions and outcomes the user may refer to later. Do not call Android tools. Reply with only a finish call whose message is the summary, at most 2,000 characters.`;

async function readTurns(limit: number, before: string | null = null) {
  const turns: StoredTurn[] = JSON.parse(
    await NativeTasks.readConversation(before, limit),
  );
  return turns;
}

export const conversation = {
  // Pages through turns newest first, with the tasks each turn submitted; pass the last turn ID as `before` for the next page.
  async read(limit: number, before: string | null = null): Promise<Turn[]> {
    const turns = await readTurns(limit, before);
    return Promise.all(
      turns.map(async ({ taskIds, ...turn }) => {
        const linked = await Promise.all(
          taskIds.map(id => tasks.read(id).catch(() => null)),
        );
        return { ...turn, tasks: linked.filter(task => task !== null) };
      }),
    );
  },
  // ID of the newest saved turn, or null for an empty journal.
  async latestId() {
    const [latest] = await readTurns(1);
    return latest?.id ?? null;
  },
  // Returns model input from the newest completed turns after `since` that fit the history
  // budget, without the checkpoint, which may cover earlier turns.
  async since(since: string | null, budget: ContextBudget, owner: string) {
    return prefix(
      null,
      await newest(within(null, budget.historyTokens, budget), since, owner),
    );
  },
  // The newest completed turns of `owner` after `after` that `keep` accepts, oldest first.
  completedSince: (
    after: string | null,
    owner: string,
    keep: (turns: Completed[]) => boolean,
  ) => newest(keep, after, owner),
  // Saves the prompt as a running turn and returns its ID.
  start: (prompt: string, attempt: string, owner: string | null) =>
    NativeTasks.startTurn(prompt, attempt, owner),
  // Returns model input from completed turns: the checkpoint, then exact turns after its coverage.
  // Past `budget.compactAt` estimated tokens it first summarizes that input through `model` and
  // switches to the saved summary.
  async context(
    model: Model,
    budget: ContextBudget,
    signal?: AbortSignal,
  ): Promise<Message[]> {
    const limit = budget.historyTokens;
    const saved = await NativeTasks.readCheckpoint();
    let checkpoint: Checkpoint | null =
      saved === null ? null : JSON.parse(saved);
    let read = await uncovered(checkpoint, within(checkpoint, limit, budget));
    if (
      !read.complete ||
      requestSize(prefix(checkpoint, read.turns)).tokens > budget.compactAt
    ) {
      // A turn longer than the history budget alone would never be summarized, so read past it.
      const batch = read.turns.length
        ? read.turns
        : (
            await uncovered(checkpoint, turns =>
              fits(
                summaryInput(checkpoint, turns),
                budget.requestTokens,
                budget,
              ),
            )
          ).turns;
      const next = await compact(model, checkpoint, batch, budget, signal);
      if (next) {
        checkpoint = next;
        read = await uncovered(checkpoint, within(checkpoint, limit, budget));
      }
    }
    // Past the limit, send the newest turns that fit without moving the checkpoint.
    const turns = read.complete
      ? read.turns
      : await newest(
          within(checkpoint, limit, budget),
          checkpoint?.covers ?? null,
        );
    return prefix(checkpoint, turns);
  },
  // Summarizes the same input a following prompt would send and saves it as the checkpoint.
  // Drops results that arrive after cancellation. Once submitted, the local checkpoint write
  // can finish independently. Resolves whether a checkpoint was saved.
  async compactIdle(model: Model, budget: ContextBudget, signal: AbortSignal) {
    const saved = await NativeTasks.readCheckpoint();
    const checkpoint: Checkpoint | null =
      saved === null ? null : JSON.parse(saved);
    const { turns, complete } = await uncovered(
      checkpoint,
      within(checkpoint, budget.historyTokens, budget),
    );
    // The foreground fallback uses the newest turns. An oldest-first batch would miss its prefix.
    if (!complete || signal.aborted) return false;
    return (await compact(model, checkpoint, turns, budget, signal)) !== null;
  },
  // Saves the outcome of a running turn. Retrying after a rejected or unacknowledged save is safe:
  // a save that already landed succeeds again.
  finish: (id: string, outcome: Outcome) =>
    'reply' in outcome
      ? NativeTasks.completeTurn(id, outcome.reply)
      : NativeTasks.failTurn(id, outcome.failure.slice(0, 2_000)),
};

function prefix(checkpoint: Checkpoint | null, turns: Completed[]): Message[] {
  return [
    ...(checkpoint
      ? [
          {
            role: 'user' as const,
            content: summaryHeading + checkpoint.summary,
          },
        ]
      : []),
    ...turns.flatMap<Message>(({ prompt, reply }) => [
      { role: 'user', content: prompt },
      { role: 'assistant', content: reply ?? '' },
    ]),
  ];
}

// Reads completed turns after the checkpoint, oldest first, while `keep` accepts them.
async function uncovered(
  checkpoint: Checkpoint | null,
  keep: (turns: Completed[]) => boolean,
) {
  const turns: Completed[] = [];
  let after = checkpoint?.covers ?? null;
  for (;;) {
    const page: Completed[] = JSON.parse(
      await NativeTasks.readCompletedTurns(after, 20),
    );
    for (const turn of page) {
      if (!keep([...turns, turn])) {
        return { turns, complete: false };
      }
      turns.push(turn);
    }
    if (page.length < 20) return { turns, complete: true };
    after = page[page.length - 1].id;
  }
}

// Whether turns fit in `limit` tokens with the checkpoint.
const within =
  (checkpoint: Checkpoint | null, limit: number, budget: ContextBudget) =>
  (turns: Completed[]) =>
    fits(prefix(checkpoint, turns), limit, budget);

// Reads the newest completed turns after `after` that `keep` accepts, oldest first.
async function newest(
  keep: (turns: Completed[]) => boolean,
  after: string | null,
  owner?: string,
) {
  const turns: Completed[] = [];
  let before: string | null = null;
  for (;;) {
    const page = await readTurns(20, before);
    for (const turn of page) {
      if (after !== null && BigInt(turn.id) <= BigInt(after)) {
        return turns;
      }
      if (turn.status !== 'COMPLETED' || (owner && turn.owner !== owner))
        continue;
      if (!keep([turn, ...turns])) return turns;
      turns.unshift(turn);
    }
    if (page.length < 20) return turns;
    before = page[page.length - 1].id;
  }
}

const summaryInput = (
  checkpoint: Checkpoint | null,
  turns: Completed[],
): Message[] => [
  ...prefix(checkpoint, turns),
  { role: 'user', content: summaryRequest },
];

// Asks for a summary of the same prefix and saves it with its coverage. Returns null and keeps the
// current checkpoint when the reply is not a lone finish call, `signal` aborted or saving fails.
// Never runs tools.
async function compact(
  model: Model,
  checkpoint: Checkpoint | null,
  turns: Completed[],
  budget: ContextBudget,
  signal?: AbortSignal,
): Promise<Checkpoint | null> {
  const input = summaryInput(checkpoint, turns);
  if (
    signal?.aborted ||
    !turns.length ||
    !fits(input, budget.requestTokens, budget)
  )
    return null;
  try {
    const summary = finishMessage(await model(instructions, input, signal));
    if (!summary || signal?.aborted) return null;
    const next = { summary, covers: turns[turns.length - 1].id };
    await NativeTasks.saveCheckpoint(next.summary, next.covers);
    return next;
  } catch {
    return null;
  }
}
