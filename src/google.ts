import type { GoogleApp, NewTask } from './agent';
import NativeTasks from './native/NativeTasks';

// Google tools need neither the screen nor Android Agent in front, so voice requests use them too.
export const googleTools = {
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
  loadGoogleTools: async (app: GoogleApp, names: string[]) =>
    JSON.parse(await NativeTasks.loadGoogleTools(app, names)) as unknown[],
  callGoogle: async (app: GoogleApp, name: string, args: object) =>
    JSON.parse(await NativeTasks.callGoogle(app, name, JSON.stringify(args))),
};

// The Google account and apps the agent reaches, shown and changed in Settings.
export const googleAccount = {
  read: () => NativeTasks.googleAccount(),
  signIn: () => NativeTasks.googleSignIn(),
  signOut: () => NativeTasks.googleSignOut(),
  apps: async () => JSON.parse(await NativeTasks.googleApps()) as GoogleApp[],
  enable: (app: GoogleApp) => NativeTasks.enableGoogleApp(app),
  disable: (app: GoogleApp) => NativeTasks.disableGoogleApp(app),
};
