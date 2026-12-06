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
  // Milliseconds since the epoch; null for turns saved before sessions.
  startedAt?: number | null;
  // The ID of the session the turn belongs to, which is its first turn's ID.
  session?: string | null;
};

// A session with completed turns: when its first and last turns started, its first prompt, and its
// title and summary once idle naming saved them.
export type SessionSummary = {
  id: string;
  startedAt: number | null;
  endedAt: number | null;
  turns: number;
  prompt: string;
  title: string | null;
  summary: string | null;
};

type StoredTurn = Omit<Turn, 'tasks'> & { taskIds: string[] };
export type Completed = Pick<
  Turn,
  'id' | 'prompt' | 'reply' | 'startedAt' | 'session'
> & {
  // Where a search found its first word in the prompt and the reply, when it did.
  promptMatch?: number | null;
  replyMatch?: number | null;
};
type Checkpoint = { summary: string; covers: string };

export type Outcome = { reply: string } | { failure: string };

// The most sessions native reads at once.
const sessionPage = 20;
const summaryHeading = 'Summary of earlier conversation turns:\n';
const summaryRequest = `Summarize the conversation above, including any earlier summary, so the summary can replace it. Keep names, facts, preferences, decisions and outcomes the user may refer to later. Do not call Android tools. Reply with only a finish call whose message is the summary, at most 2,000 characters.`;

async function readTurns(limit: number, before: string | null = null) {
  const turns: StoredTurn[] = JSON.parse(
    await NativeTasks.readConversation(before, limit),
  );
  return turns;
}

// Sessions before the session `before`, newest first, read a page at a time while `more` accepts the
// oldest session read so far.
async function sessionsDown(
  before: string | null,
  more: (oldest: SessionSummary) => boolean,
) {
  const all: SessionSummary[] = [];
  for (;;) {
    const page = await conversation.sessions(before, sessionPage);
    all.push(...page);
    const oldest = page.at(-1);
    if (page.length < sessionPage || !oldest || !more(oldest)) return all;
    before = oldest.id;
  }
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
  // The current session: the newest turn's, which is the running prompt's while one runs.
  async session() {
    const [latest] = await readTurns(1);
    return latest?.session ?? null;
  },
  // Sessions with completed turns before the session `before`, newest first.
  async sessions(before: string | null, limit: number) {
    const sessions: SessionSummary[] = JSON.parse(
      await NativeTasks.readSessions(before, limit),
    );
    return sessions;
  },
  // Every session with completed turns, newest first, for browsing and searching them all.
  allSessions: () => sessionsDown(null, () => true),
  // The titles of the named sessions among `ids`, by ID, read from the newest of `ids` down to the oldest.
  async titles(ids: string[]) {
    const titles = new Map<string, string>();
    if (!ids.length) return titles;
    const sorted = ids.map(BigInt).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const sessions = await sessionsDown(
      String(sorted[sorted.length - 1] + BigInt(1)),
      oldest => BigInt(oldest.id) > sorted[0],
    );
    for (const { id, title } of sessions)
      if (title && ids.includes(id)) titles.set(id, title);
    return titles;
  },
  // Sessions whose newest completed turn came after the turn their name covers, newest first.
  async unnamedSessions(before: string | null, limit: number) {
    const sessions: SessionSummary[] = JSON.parse(
      await NativeTasks.readUnnamedSessions(before, limit),
    );
    return sessions;
  },
  // Saves the title and summary of `session`, written from its prompts up to the completed turn `through`.
  // Rejects a blank or long name and a name covering fewer turns than the saved one.
  nameSession: (
    session: string,
    title: string,
    summary: string,
    through: string,
  ) => NativeTasks.saveSessionName(session, title, summary, through),
  // Completed turns of `session` after the turn `after`, oldest first.
  async sessionTurns(session: string, after: string | null, limit: number) {
    const turns: Completed[] = JSON.parse(
      await NativeTasks.readSessionTurns(session, after, limit),
    );
    return turns;
  },
  // Completed turns whose prompt or reply contains every word of `query`, newest first.
  async search(query: string, limit: number) {
    const turns: Completed[] = JSON.parse(
      await NativeTasks.searchTurns(query, limit),
    );
    return turns;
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
  // Returns model input from the current session's completed turns: the checkpoint, then exact
  // turns after its coverage. Past `budget.compactAt` estimated tokens it first summarizes that
  // input through `model` and switches to the saved summary.
  async context(
    model: Model,
    budget: ContextBudget,
    signal?: AbortSignal,
  ): Promise<Message[]> {
    const limit = budget.historyTokens;
    const start = await sessionStart();
    let checkpoint = start.checkpoint;
    let read = await uncovered(
      checkpoint?.covers ?? start.floor,
      within(checkpoint, limit, budget),
    );
    if (
      !read.complete ||
      requestSize(prefix(checkpoint, read.turns)).tokens > budget.compactAt
    ) {
      // A turn longer than the history budget alone would never be summarized, so read past it.
      const batch = read.turns.length
        ? read.turns
        : (
            await uncovered(checkpoint?.covers ?? start.floor, turns =>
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
        read = await uncovered(next.covers, within(next, limit, budget));
      }
    }
    // Past the limit, send the newest turns that fit without moving the checkpoint.
    const turns = read.complete
      ? read.turns
      : await newest(
          within(checkpoint, limit, budget),
          checkpoint?.covers ?? start.floor,
        );
    return prefix(checkpoint, turns);
  },
  // Summarizes the same input a following prompt would send and saves it as the checkpoint.
  // Drops results that arrive after cancellation. Once submitted, the local checkpoint write
  // can finish independently. Resolves whether a checkpoint was saved.
  async compactIdle(model: Model, budget: ContextBudget, signal: AbortSignal) {
    const { checkpoint, floor } = await sessionStart();
    const { turns, complete } = await uncovered(
      checkpoint?.covers ?? floor,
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

// The turn before the current session, or null when every turn is in it, and the latest
// checkpoint when it covers part of the current session. A checkpoint of an earlier session is
// left behind with it.
async function sessionStart() {
  const session = await conversation.session();
  const saved = await NativeTasks.readCheckpoint();
  const checkpoint: Checkpoint | null =
    saved === null ? null : JSON.parse(saved);
  if (session === null) return { floor: null, checkpoint };
  const first = BigInt(session);
  return {
    floor: String(first - BigInt(1)),
    checkpoint:
      checkpoint && BigInt(checkpoint.covers) >= first ? checkpoint : null,
  };
}

// Reads completed turns after the turn `after`, oldest first, while `keep` accepts them.
async function uncovered(
  after: string | null,
  keep: (turns: Completed[]) => boolean,
) {
  const turns: Completed[] = [];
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
