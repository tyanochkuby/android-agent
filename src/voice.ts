import type { AgentTools } from './agent';
import { agentTools, inferenceDeadline } from './agentTools';
import NativeTasks from './native/NativeTasks';
import { ask, exclusive } from './prompts';

async function refuse(): Promise<never> {
  throw new Error(
    'Voice prompts are text-only. Open Android Agent to run Android actions.',
  );
}

// Voice prompts run while another app is in front, so they take no Android actions unless screen
// sharing is on and Android granted the request its source app.
const textOnly: AgentTools = {
  inferenceDeadline,
  startTimer: refuse,
  openApp: refuse,
  observeUi: refuse,
  captureUi: refuse,
  listScreenshots: refuse,
  actUi: refuse,
  closeUi: async () => {},
};

const received = new Set<string>();

// Headless task for one final transcript. Runs it through the same path as typed prompts and hands the
// reply or failure back to Android. Without `screen` the prompt is text-only. With it, the agent can
// read `screen.source`, the app the user asked from, and open other apps under the native `grant`.
// A repeated `id` is ignored, so a duplicate delivery never
// starts a second turn. Nothing is queued: a busy runtime reports busy.
export async function voiceTurn({
  id,
  transcript,
  screen,
  deadline,
}: {
  id: string;
  transcript: string;
  screen?: { grant: string; source: string };
  deadline?: number;
}) {
  if (received.has(id)) return;
  received.add(id);
  let text: string;
  try {
    const run = exclusive(() => {
      const startTimer = async (seconds: number) => ({
        status: await NativeTasks.startVoiceTimer(id, seconds),
        detail: 'Sent a timer request to Clock. Check Clock for the countdown.',
      });
      const voice = {
        deadline,
        acceptReply: async (reply: string) =>
          (await NativeTasks.acceptVoiceReply(id, reply)) === 'true',
      };
      return screen
        ? ask(
            transcript.trim(),
            screen,
            turn => ({
              ...agentTools(turn, screen.grant),
              startTimer,
            }),
            voice,
          )
        : ask(
            transcript.trim(),
            false,
            () => ({ ...textOnly, startTimer }),
            voice,
          );
    });
    if (run) {
      const { outcome } = await run;
      if ('reply' in outcome) return;
      text = outcome.failure;
    } else {
      text =
        'Android Agent is finishing another prompt. Try again when it is done.';
    }
  } catch (error) {
    text =
      (error instanceof Error && error.message) || 'Could not save the prompt.';
  }
  await NativeTasks.finishVoiceTurn(id, text, true);
}
