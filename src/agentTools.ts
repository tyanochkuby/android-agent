import type { AgentTools, Screenshot } from './agent';
import NativeTasks from './native/NativeTasks';
import { tasks } from './tasks';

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

// Tasks submitted by these tools are linked to the conversation turn `turn`. A `grant` is the screen
// sharing the user allowed for a voice request; without one, UI sessions need Android Agent in front.
export const agentTools = (
  turn: string | null,
  grant: string | null = null,
): AgentTools => ({
  inferenceDeadline,
  async startTimer(seconds) {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await tasks.submit(
      {
        id,
        steps: [{ id: 'timer', action: { type: 'clock.startTimer', seconds } }],
      },
      turn,
    );
    return tasks.waitForTimer(id);
  },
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
