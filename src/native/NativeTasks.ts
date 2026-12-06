import type { TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

export interface Spec extends TurboModule {
  submit(request: string, turn: string | null): Promise<string>;
  read(id: string | null): Promise<string | null>;
  list(before: string | null, limit: number): Promise<string>;
  readConversation(before: string | null, limit: number): Promise<string>;
  readCompletedTurns(after: string | null, limit: number): Promise<string>;
  // Sessions with completed turns, newest first, below the session `before`, as JSON.
  readSessions(before: string | null, limit: number): Promise<string>;
  // A session's completed turns, oldest first, after the turn `after`, as JSON.
  readSessionTurns(
    session: string,
    after: string | null,
    limit: number,
  ): Promise<string>;
  // Sessions whose newest completed turn came after the turn their name covers, newest first, as JSON.
  readUnnamedSessions(before: string | null, limit: number): Promise<string>;
  // Names a session from its prompts up to the completed turn `through`.
  saveSessionName(
    session: string,
    title: string,
    summary: string,
    through: string,
  ): Promise<void>;
  // Completed turns containing every word of `query`, newest first, as JSON.
  searchTurns(query: string, limit: number): Promise<string>;
  readCheckpoint(): Promise<string | null>;
  saveCheckpoint(summary: string, covers: string): Promise<void>;
  startTurn(
    prompt: string,
    attempt: string,
    owner: string | null,
  ): Promise<string>;
  completeTurn(id: string, reply: string): Promise<void>;
  failTurn(id: string, detail: string): Promise<void>;
  resume(id: string): Promise<string>;
  cancel(id: string): Promise<string>;
  findApps(name: string): Promise<string>;
  openSettingsPage(page: string, grant: string | null): Promise<string>;
  startUi(
    app: string,
    grant: string | null,
    attachOnly: boolean,
    url: string | null,
  ): Promise<void>;
  observeUi(): Promise<string | null>;
  actUi(
    snapshot: string,
    element: number,
    witness: number,
    text: string | null,
    action: string | null,
  ): Promise<string>;
  stopUi(): Promise<void>;
  waitForInferenceDeadline(id: string, milliseconds: number): Promise<void>;
  cancelInferenceDeadline(id: string): Promise<void>;
  // "true" or "false".
  beginTypedScreenAccess(): Promise<string | null>;
  endTypedScreenAccess(grant: string): Promise<void>;
  screenSharing(): Promise<string>;
  setScreenSharing(enabled: boolean): Promise<void>;
  screenAccessActive(grant: string | null): Promise<string>;
  captureUi(): Promise<string | null>;
  listScreenshots(grant: string | null): Promise<string>;
  openAccessibilitySettings(): Promise<void>;
  // Whether Android Agent's accessibility service is connected, which other-app actions need.
  isAppControlOn(): Promise<boolean>;
  readSettings(): Promise<string | null>;
  saveSettings(settings: string): Promise<void>;
  // The agent's memories as a JSON list, or null before the first one.
  readMemories(): Promise<string | null>;
  saveMemories(memories: string): Promise<void>;
  speechModelStatus(): Promise<string | null>;
  installSpeechModel(): Promise<void>;
  chatgptStatus(): Promise<string | null>;
  chatgptSignIn(): Promise<string>;
  chatgptCancelSignIn(): Promise<void>;
  chatgptConnect(): Promise<string>;
  chatgptSignOut(): Promise<string>;
  chatgptRespond(
    account: string,
    instructions: string,
    input: string,
  ): Promise<string>;
  // Each resolves a timer, or a list of them, as JSON.
  startTimer(seconds: number, label: string | null): Promise<string>;
  listTimers(): Promise<string>;
  cancelTimer(id: string): Promise<string>;
  // The signed-in Google account's email, or null.
  googleAccount(): Promise<string | null>;
  googleSignIn(): Promise<string>;
  googleSignOut(): Promise<void>;
  // The Google apps the user turned on besides Tasks, as a JSON array of IDs such as "calendar".
  googleApps(): Promise<string>;
  // Asks Google for the app's access when needed, so it needs Android Agent in front.
  enableGoogleApp(app: string): Promise<void>;
  disableGoogleApp(app: string): Promise<void>;
  // Resolves the named tools' descriptions and input schemas as a JSON array.
  loadGoogleTools(app: string, names: string[]): Promise<string>;
  // Takes and resolves JSON.
  callGoogle(app: string, name: string, args: string): Promise<string>;
  // Each resolves a Google Task, or a list of them, as JSON. date is YYYY-MM-DD and time HH:MM.
  addGoogleTask(
    title: string,
    notes: string | null,
    date: string | null,
    time: string | null,
  ): Promise<string>;
  listGoogleTasks(completed: boolean): Promise<string>;
  completeGoogleTask(id: string): Promise<string>;
  acceptVoiceReply(id: string, reply: string): Promise<string>;
  finishVoiceTurn(id: string, text: string, failed: boolean): Promise<void>;
}

export default TurboModuleRegistry.getEnforcing<Spec>('NativeTasks');
