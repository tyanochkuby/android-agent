import { localTime } from './agent';
import type { AgentTools, Screenshot } from './agent';
import { googleTools } from './google';
import { memories } from './memories';
import NativeTasks from './native/NativeTasks';
import { readSession, searchHistory } from './sessions';

let nextDeadline = 0;
export const inferenceDeadline: NonNullable<
  AgentTools['inferenceDeadline']
> = milliseconds => {
  const id = String(++nextDeadline);
  return {
    expired: NativeTasks.waitForInferenceDeadline(id, milliseconds),
    cancel: () => {
      NativeTasks.cancelInferenceDeadline(id).catch(() => {});
    },
  };
};

// Every request reads the clock afresh.
export const clock = { localTime: () => localTime(new Date()) };

type Timer = {
  id: string;
  label: string | null;
  seconds: number;
  endsAt: number;
};

// The model gets the time left rather than a wall-clock end, which would need the device's time zone.
const withRemaining = ({ endsAt, ...timer }: Timer) => ({
  ...timer,
  remainingSeconds: Math.max(0, Math.round((endsAt - Date.now()) / 1000)),
});

// Timers need neither the screen nor Android Agent in front, so voice requests use them too.
export const timerTools = {
  setTimer: async (seconds: number, label?: string) =>
    withRemaining(
      JSON.parse(await NativeTasks.startTimer(seconds, label ?? null)),
    ),
  listTimers: async () =>
    (JSON.parse(await NativeTasks.listTimers()) as Timer[]).map(withRemaining),
  cancelTimer: async (id: string) =>
    withRemaining(JSON.parse(await NativeTasks.cancelTimer(id))),
};

export const memoryTools = {
  listMemories: memories.list,
  remember: memories.remember,
  forget: memories.forget,
};

// Earlier sessions stay on the phone, so every connection, typed or spoken, can read them.
export const historyTools = { readSession, searchHistory };

// A `grant` is the screen sharing the user allowed for a voice request; without one, UI sessions need
// Android Agent in front.
export const agentTools = (grant: string | null = null): AgentTools => ({
  inferenceDeadline,
  ...clock,
  ...timerTools,
  ...memoryTools,
  ...historyTools,
  ...googleTools,
  findApps: async name => JSON.parse(await NativeTasks.findApps(name)),
  openSettings: page => NativeTasks.openSettingsPage(page, grant),
  openApp: (app, attachOnly = false, url) =>
    NativeTasks.startUi(app, grant, attachOnly, url ?? null),
  screenStillAllowed: async () =>
    (await NativeTasks.screenAccessActive(grant)) === 'true',
  async observeUi() {
    const deadline = Date.now() + 5_000;
    let raw: string | null;
    do {
      raw = await NativeTasks.observeUi();
    } while (raw === null && Date.now() < deadline);
    return raw === null ? null : JSON.parse(raw);
  },
  async captureUi() {
    const deadline = Date.now() + 5_000;
    let raw: string | null;
    do {
      raw = await NativeTasks.captureUi();
    } while (raw === null && Date.now() < deadline);
    return raw === null ? null : JSON.parse(raw);
  },
  async listScreenshots() {
    return JSON.parse(await NativeTasks.listScreenshots(grant)) as Screenshot[];
  },
  actUi: (snapshot, index, witness, text, action) =>
    NativeTasks.actUi(snapshot, index, witness, text, action ?? null),
  closeUi: () => NativeTasks.stopUi(),
  report: ({ attempted, failed }) =>
    console.info(`Agent turn ran ${attempted} tool calls, ${failed} failed.`),
});
