import {
  contextBudget,
  createWorkflowDeadline,
  memoryMessages,
  runAgent,
  ScreenAccessEnded,
  WorkflowTimeout,
} from './agent';
import type { AgentTools, Model, Screen } from './agent';
import { chatgpt } from './chatgpt';
import { companion, CompanionConnectionEnded } from './companion';
import { conversation } from './conversation';
import type { Outcome } from './conversation';
import { dream, idleDreamer } from './dream';
import { idleCompactor } from './idleCompaction';
import { memories } from './memories';
import { nameSessions } from './sessionNames';
import { sessionIndex } from './sessions';
import { settings } from './settings';
import type { Session } from './settings';

// One runtime-wide queue of one: typed prompts, voice prompts and the screen's other requests
// share it, so a voice turn finds the screen busy and the other way round. State lives at module
// level so in-flight work survives a remounted screen or a closed Activity.
let current: Promise<unknown> | null = null;
let startAttempt: string | null = null;
let unsaved: { id: string; outcome: Outcome } | null = null;
const listeners = new Set<() => void>();

export const compactor = idleCompactor();
export const dreamer = idleDreamer();

export const prompts = {
  get busy() {
    return current !== null;
  },
  // An outcome whose save failed. It is saved again before the next prompt starts.
  get unsaved() {
    return unsaved;
  },
  // `listener` runs when work starts, when a prompt is saved and when work settles.
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

function changed() {
  listeners.forEach(listener => listener());
}

// Runs `operation` unless other work is running, and returns undefined when it is.
export function exclusive<T>(operation: () => Promise<T>) {
  if (current) return undefined;
  compactor.stop();
  dreamer.stop();
  const run = Promise.resolve()
    .then(operation)
    .finally(() => {
      current = null;
      changed();
    });
  current = run;
  changed();
  return run;
}

// Recheck after foreground work settles, since it may have signed in or switched connections.
export async function recoverChatGPTConnection(account: string) {
  const { session } = await settings.read();
  if (!session?.chatgpt || session.id !== account) return;
  const nativeAccount = await chatgpt.status();
  if (nativeAccount?.signedIn && nativeAccount.account === account) return;
  while (current) await current.catch(() => {});
  await exclusive(async () => {
    const { session: saved } = await settings.read();
    if (!saved?.chatgpt || saved.id !== account) return;
    const latest = await chatgpt.status();
    if (!latest?.signedIn || latest.account !== account) {
      await settings.disconnect();
    }
  });
}

// The model of `session`. With `live`, the request is background work that `live` aborts; on the
// companion it then runs only on an already open model connection.
export function connectedModel(
  pairingCode: string,
  session: Session,
  onUsage?: (inputTokens: number | undefined) => void,
  live?: AbortSignal,
): Model {
  if (session.chatgpt) return chatgpt.model(session.id, onUsage, live);
  const bridge = companion(pairingCode.trim(), session.id, onUsage);
  return live ? bridge.liveModel(live) : bridge.model;
}

// The earlier-sessions index of a request on `contextWindow` and its budget, whose history leaves
// room for the memories and the index that come before it.
export async function requestPrefix(contextWindow: number | null) {
  const index = await sessionIndex();
  const budget = contextBudget(contextWindow, [
    ...memoryMessages(await memories.list()),
    ...index,
  ]);
  return { index, budget };
}

// The connection a turn was answered on. Dreaming learns from each connection's turns separately.
function historyOwner(session: Session) {
  return `${session.chatgpt ? 'chatgpt' : 'companion'}:${session.id}`;
}

// Dreams over the saved connection's turns since its last dream, then names sessions with new turns, and
// resolves or rejects with the dream's outcome; naming retries on a later pass when it fails. `signal` cancels both. With `live`, it is background work, and the companion
// runs it only on an already open connection. Skips while a reply's save waits for a retry, so the position
// can't move past that turn.
export async function dreamNow(signal: AbortSignal, live = false) {
  if (unsaved) return null;
  const { session, pairingCode } = await settings.read();
  if (!session) throw new Error('Sign in with ChatGPT in Android Agent.');
  const owner = historyOwner(session);
  const budget = contextBudget(session.contextWindow);
  const model = connectedModel(
    pairingCode,
    session,
    undefined,
    live ? signal : undefined,
  );
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(
    2,
    '0',
  )}-${String(now.getDate()).padStart(2, '0')}`;
  const dreaming = dream(
    model,
    {
      owner,
      latestId: conversation.latestId,
      turnsAfter: (after, keep) =>
        conversation.completedSince(after, owner, keep),
      budget,
    },
    signal,
    today,
  );
  // Naming runs whether or not the dream worked, and its failure never hides the dream's result.
  await dreaming.catch(() => {});
  await nameSessions(model, budget, signal).catch(() => {});
  return dreaming;
}

async function save(id: string, outcome: Outcome) {
  try {
    await conversation.finish(id, outcome);
    unsaved = null;
    return true;
  } catch {
    unsaved = { id, outcome };
    return false;
  }
}

// Saves `message` as a running turn, runs the agent on the saved connection and saves
// the reply or failure against the turn. Rejects only when the prompt could not be saved; the
// turn is never retried. Call inside `exclusive`.
export async function ask(
  message: string,
  screen: Screen,
  device: AgentTools,
  voice?: {
    deadline?: number;
    acceptReply: (reply: string) => Promise<boolean>;
  },
) {
  compactor.report(undefined);
  const config = await settings.read();
  if (unsaved) await save(unsaved.id, unsaved.outcome);
  const owner = config.session && historyOwner(config.session);
  // Starting succeeds only when no turn is running, so an outcome still unsaved here is stale.
  const attempt = (startAttempt ??= `${Date.now()}-${Math.random()
    .toString(36)
    .slice(2)}`);
  const id = await conversation.start(message, attempt, owner ?? null);
  startAttempt = null;
  unsaved = null;
  changed();

  let outcome: Outcome;
  try {
    const { session } = config;
    if (!session || !owner) {
      throw new Error('Sign in with ChatGPT in Android Agent.');
    }
    // Memories, then the earlier-sessions index, then the current session, then the prompt.
    const { index, budget } = await requestPrefix(session.contextWindow);
    const deadline = createWorkflowDeadline(
      device.inferenceDeadline,
      voice?.deadline,
    );
    const model = connectedModel(config.pairingCode, session, compactor.report);
    const history = await deadline.run(signal =>
      conversation.context(model, budget, signal),
    );
    const reply = await runAgent(
      message,
      model,
      device,
      screen,
      [...index, ...history],
      budget,
      deadline,
    );
    deadline.check();
    if (voice && !(await voice.acceptReply(reply))) throw new WorkflowTimeout();
    outcome = { reply };
  } catch (error) {
    compactor.report(undefined);
    // The native vault knows whether a failed refresh discarded the credentials.
    const disconnected =
      !(
        error instanceof WorkflowTimeout || error instanceof ScreenAccessEnded
      ) &&
      (config.session?.chatgpt
        ? await chatgpt.status().then(
            account =>
              !account?.signedIn || account.account !== config.session?.id,
            () => false,
          )
        : error instanceof CompanionConnectionEnded);
    if (disconnected) {
      await settings.disconnect().catch(() => {});
    }
    outcome = {
      failure:
        (error instanceof Error && error.message.trim()) ||
        'The agent stopped.',
    };
  }
  return { turn: id, outcome, saved: await save(id, outcome) };
}
