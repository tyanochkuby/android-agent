import NativeTasks from './native/NativeTasks';

export type AppTarget = 'CALCULATOR' | 'MAPS';

export const appLabels = { CALCULATOR: 'Calculator', MAPS: 'Google Maps' };

type Target =
  | { type: 'app'; app: AppTarget }
  | { type: 'fromSearch'; stepId: string };

type Action =
  | { type: 'clock.startTimer'; seconds: number }
  | { type: 'apps.search'; query: string }
  | { type: 'apps.open'; target: Target }
  | { type: 'apps.observe'; target: Target };

export type TaskRequest = {
  id: string;
  steps: { id: string; action: Action; after?: string[] }[];
  failurePolicy?: 'FAIL_FAST' | 'CONTINUE_INDEPENDENT';
};

export type Phase =
  | 'QUEUED'
  | 'RUNNING'
  | 'PAUSED'
  | 'SUCCEEDED'
  | 'ISSUED'
  | 'FAILED'
  | 'UNKNOWN'
  | 'SKIPPED';

export const phaseLabels: Record<Phase, string> = {
  QUEUED: 'Waiting',
  RUNNING: 'In progress',
  PAUSED: 'Needs you',
  SUCCEEDED: 'Done',
  ISSUED: 'Sent, not confirmed',
  FAILED: 'Failed',
  UNKNOWN: "Couldn't confirm",
  SKIPPED: 'Skipped',
};

type Result =
  | { type: 'matches'; apps: AppTarget[] }
  | { type: 'window'; app: AppTarget; active: boolean; observedAt: number };

export type Task = {
  request: TaskRequest;
  states: Record<
    string,
    { phase: Phase; result: Result | null; detail: string | null }
  >;
  cancelled: boolean;
};

export const tasks = {
  // Pass the running conversation turn to link the task to it.
  async submit(
    request: TaskRequest,
    turn: string | null = null,
  ): Promise<Task> {
    return JSON.parse(await NativeTasks.submit(JSON.stringify(request), turn));
  },
  async read(id: string | null = null): Promise<Task | null> {
    const snapshot = await NativeTasks.read(id);
    return snapshot === null ? null : JSON.parse(snapshot);
  },
  // Pages through journaled tasks newest first; pass the last task ID as `before` for the next page.
  async list(limit: number, before: string | null = null): Promise<Task[]> {
    return JSON.parse(await NativeTasks.list(before, limit));
  },
  async waitForTimer(id: string) {
    const task: Task = JSON.parse(await NativeTasks.waitForTask(id));
    return task.states.timer;
  },
  async resume(id: string): Promise<Task> {
    return JSON.parse(await NativeTasks.resume(id));
  },
  async cancel(id: string): Promise<Task> {
    return JSON.parse(await NativeTasks.cancel(id));
  },
  openAccessibilitySettings: () => NativeTasks.openAccessibilitySettings(),
  isAppControlOn: () => NativeTasks.isAppControlOn(),
};

// Names a step by its action, so steps read the same whatever ID the caller gave them.
export function stepLabel(request: TaskRequest, stepId: string) {
  const action = (id: string) =>
    request.steps.find(step => step.id === id)?.action;
  const app = (target: Target) => {
    if (target.type === 'app') return appLabels[target.app];
    const search = action(target.stepId);
    return search?.type === 'apps.search' ? search.query : 'the app';
  };
  const step = action(stepId);
  switch (step?.type) {
    case 'clock.startTimer':
      return `${durationText(step.seconds)} timer`;
    case 'apps.search':
      return `Find ${step.query}`;
    case 'apps.open':
      return `Open ${app(step.target)}`;
    case 'apps.observe':
      return `Read ${app(step.target)}`;
    default:
      return 'Step';
  }
}

function durationText(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (!minutes) return `${rest} s`;
  return rest ? `${minutes} min ${rest} s` : `${minutes} min`;
}
