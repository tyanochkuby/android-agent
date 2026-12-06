import type { NewTask } from './agent';
import NativeTasks from './native/NativeTasks';

// Google Tasks need neither the screen nor Android Agent in front, so voice requests use them too.
export const googleTasksTools = {
  addTask: async ({ title, notes, date, time }: NewTask) =>
    JSON.parse(
      await NativeTasks.addGoogleTask(
        title,
        notes ?? null,
        date ?? null,
        time ?? null,
      ),
    ),
  listTasks: async (completed: boolean) =>
    JSON.parse(await NativeTasks.listGoogleTasks(completed)) as unknown[],
  completeTask: async (id: string) =>
    JSON.parse(await NativeTasks.completeGoogleTask(id)),
};

// The Google account the agent reaches Tasks with, shown and changed in Settings.
export const googleAccount = {
  read: () => NativeTasks.googleAccount(),
  signIn: () => NativeTasks.googleSignIn(),
  signOut: () => NativeTasks.googleSignOut(),
};
