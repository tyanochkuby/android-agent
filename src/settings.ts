import NativeTasks from './native/NativeTasks';

// The current connection and the paired companion. Kept on the device so a voice prompt can run
// while Android Agent is closed.
export type Settings = {
  pairingCode: string;
  session?: Session;
};

// Present while connected. With `chatgpt`, `id` is the account signed in on this phone; otherwise
// it is a companion session. `contextWindow` is null when the model's window is unknown.
export type Session = {
  id: string;
  contextWindow: number | null;
  chatgpt?: true;
};

export const emptySettings: Settings = { pairingCode: '' };

const listeners = new Set<(settings: Settings) => void>();

export const settings = {
  async read(): Promise<Settings> {
    const saved = await NativeTasks.readSettings();
    return saved === null ? emptySettings : JSON.parse(saved);
  },
  // Listeners see the new settings before they are written.
  async save(next: Settings) {
    listeners.forEach(listener => listener(next));
    await NativeTasks.saveSettings(JSON.stringify(next));
  },
  // Ends the connection; keeps the pairing code.
  async disconnect() {
    const { pairingCode } = await settings.read();
    await settings.save({ pairingCode });
  },
  subscribe(listener: (settings: Settings) => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
