import React from 'react';
import { AppState, Platform } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import App from '../App';
import NativeTasks from '../src/native/NativeTasks';
import type { TaskRequest } from '../src/tasks';
import * as companionModule from '../src/companion';
import { companion, CompanionConnectionEnded } from '../src/companion';
import { instructions, localTime } from '../src/agent';
import type { Model } from '../src/agent';
import { dreamDelayMs } from '../src/dream';
import { dreamNow } from '../src/prompts';
import { idleDelayMs } from '../src/idleCompaction';
import { voiceTurn } from '../src/voice';
import { settings } from '../src/settings';
import type { SessionSummary } from '../src/conversation';
import { fullDay, monthLabel } from '../src/sessionBrowser';

jest.mock(
  'react-native-safe-area-context',
  () => require('react-native-safe-area-context/jest/mock').default,
);

// These tests compare exact model input, so the prompt goes without the local time.
jest.mock('../src/agentTools', () => {
  const actual = jest.requireActual('../src/agentTools');
  return {
    ...actual,
    clock: {},
    agentTools: (...args: Parameters<typeof actual.agentTools>) => ({
      ...actual.agentTools(...args),
      localTime: undefined,
    }),
  };
});
jest.mock('../src/native/NativeTasks', () => ({
  __esModule: true,
  default: {
    submit: jest.fn(),
    waitForInferenceDeadline: jest.fn(() => new Promise(() => {})),
    cancelInferenceDeadline: jest.fn(async () => {}),
    read: jest.fn(),
    resume: jest.fn(),
    cancel: jest.fn(),
    openAccessibilitySettings: jest.fn(),
    isAppControlOn: jest.fn(async () => true),
    googleAccount: jest.fn(async () => null),
    googleSignIn: jest.fn(),
    googleSignOut: jest.fn(),
    googleApps: jest.fn(async () => '[]'),
    enableGoogleApp: jest.fn(),
    disableGoogleApp: jest.fn(),
    startTimer: jest.fn(),
    readConversation: jest.fn(),
    readCompletedTurns: jest.fn(),
    readCheckpoint: jest.fn(),
    saveCheckpoint: jest.fn(),
    readSessions: jest.fn(async () => '[]'),
    readSessionTurns: jest.fn(),
    searchTurns: jest.fn(async () => '[]'),
    readUnnamedSessions: jest.fn(async () => '[]'),
    saveSessionName: jest.fn(async () => {}),
    startTurn: jest.fn(),
    completeTurn: jest.fn(),
    failTurn: jest.fn(),
    readSettings: jest.fn(),
    saveSettings: jest.fn(),
    readMemories: jest.fn(async () => null),
    saveMemories: jest.fn(async () => {}),
    finishVoiceTurn: jest.fn(),
    acceptVoiceReply: jest.fn(async () => 'true'),
    speechModelStatus: jest.fn(async () => null),
    beginTypedScreenAccess: jest.fn(async () => null),
    screenSharing: jest.fn(async () => 'false'),
    setScreenSharing: jest.fn(async () => {}),
    captureUi: jest.fn(),
    listScreenshots: jest.fn(),
    chatgptStatus: jest.fn(async () => null),
    chatgptSignIn: jest.fn(),
    chatgptCancelSignIn: jest.fn(),
    chatgptConnect: jest.fn(),
    chatgptSignOut: jest.fn(),
    chatgptRespond: jest.fn(),
  },
}));

const submit = jest.mocked(NativeTasks.submit);
const read = jest.mocked(NativeTasks.read);
const resume = jest.mocked(NativeTasks.resume);

type StoredTurn = {
  id: string;
  prompt: string;
  reply: string | null;
  status: string;
  detail: string | null;
  taskIds: string[];
  owner?: string | null;
  session: string;
  startedAt: number;
};
let turns: StoredTurn[];

function finish(status: string, field: 'reply' | 'detail') {
  return async (id: string, text: string) => {
    const turn = turns.find(saved => saved.id === id)!;
    // Like the native store, repeating a save that already landed succeeds.
    if (turn.status === status && turn[field] === text) return;
    if (turn.status !== 'RUNNING') throw new Error('No longer running.');
    Object.assign(turn, { status, [field]: text });
  };
}

let storedSettings: string | null;

beforeEach(() => {
  jest.spyOn(Platform, 'Version', 'get').mockReturnValue(36);
  storedSettings = null;
  jest
    .mocked(NativeTasks.readSettings)
    .mockImplementation(async () => storedSettings);
  jest.mocked(NativeTasks.saveSettings).mockImplementation(async value => {
    storedSettings = value;
  });
  jest.mocked(NativeTasks.readMemories).mockResolvedValue(null);
  submit.mockReset();
  read.mockReset();
  resume.mockReset();
  read.mockResolvedValue(null);
  turns = [];
  jest.mocked(NativeTasks.readSessions).mockResolvedValue('[]');
  jest
    .mocked(NativeTasks.readConversation)
    .mockImplementation(async (before, limit) => {
      const older = turns.filter(
        turn => before === null || Number(turn.id) < Number(before),
      );
      return JSON.stringify(older.reverse().slice(0, limit));
    });
  jest
    .mocked(NativeTasks.readCompletedTurns)
    .mockImplementation(async (after, limit) =>
      JSON.stringify(
        turns
          .filter(
            turn =>
              turn.status === 'COMPLETED' &&
              Number(turn.id) > Number(after ?? 0),
          )
          .slice(0, limit),
      ),
    );
  jest.mocked(NativeTasks.readCheckpoint).mockResolvedValue(null);
  jest
    .mocked(NativeTasks.startTurn)
    .mockImplementation(async (prompt, _attempt, owner) => {
      if (turns.some(turn => turn.status === 'RUNNING')) {
        throw new Error('Finish the current prompt first.');
      }
      const id = String(turns.length + 1);
      const now = Date.now();
      const latest = turns.at(-1);
      turns.push({
        id,
        prompt,
        owner,
        reply: null,
        status: 'RUNNING',
        detail: null,
        taskIds: [],
        startedAt: now,
        // Native starts a new session 30 minutes after the previous turn started.
        session:
          latest && now - latest.startedAt < 30 * 60_000 ? latest.session : id,
      });
      return id;
    });
  jest
    .mocked(NativeTasks.completeTurn)
    .mockImplementation(finish('COMPLETED', 'reply'));
  jest
    .mocked(NativeTasks.failTurn)
    .mockImplementation(finish('FAILED', 'detail'));
});

afterEach(() => {
  jest.spyOn(Platform, 'Version', 'get').mockRestore();
});

test('hides screen sharing on Android 13', async () => {
  jest.spyOn(Platform, 'Version', 'get').mockReturnValue(33);
  await render(<App />);
  expect(screen.queryByRole('switch', { name: 'Use other apps' })).toBeNull();
  await openSettings();
  expect(screen.queryByRole('switch', { name: 'Use other apps' })).toBeNull();
  expect(
    screen.getByText('Using other apps needs Android 14 or later.'),
  ).toBeTruthy();
});

async function connectCompanion(model: jest.Mock) {
  const bridge = jest.spyOn(require('../src/companion'), 'companion');
  bridge.mockReturnValue({
    signIn: jest.fn(),
    check: jest
      .fn()
      .mockResolvedValue({ ready: true, sessionId: 'test-session' }),
    model,
    liveModel: jest.fn(),
  } satisfies ReturnType<typeof companion>);
  await pair('a'.repeat(32));
  return bridge;
}

const openSettings = () =>
  fireEvent.press(screen.getByRole('button', { name: 'Settings' }));

// The header's back button comes before the one in the connection card.
const backToChat = () =>
  fireEvent.press(screen.getAllByRole('button', { name: 'Back to chat' })[0]);

async function pair(code: string) {
  await openSettings();
  await fireEvent.changeText(
    screen.getByLabelText('Companion pairing code'),
    code,
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Connect' }));
  await backToChat();
}

async function ask(prompt: string) {
  await fireEvent.changeText(screen.getByLabelText('Agent prompt'), prompt);
  await fireEvent.press(screen.getByRole('button', { name: 'Send' }));
}

test('release builds sign in on the phone and never offer the companion', async () => {
  const release = jest.replaceProperty(
    companionModule,
    'companionAvailable',
    false,
  );
  await render(<App />);
  expect(
    screen.getByRole('button', { name: 'Sign in with ChatGPT' }),
  ).toBeTruthy();
  await openSettings();
  expect(screen.queryByLabelText('Companion pairing code')).toBeNull();
  release.restore();
});

test('a paused task requires an explicit continuation', async () => {
  const request: TaskRequest = {
    id: 'restored',
    steps: [
      {
        id: 'open',
        action: { type: 'apps.open', target: { type: 'app', app: 'MAPS' } },
      },
    ],
  };
  read.mockResolvedValue(
    JSON.stringify({ request, states: { open: { phase: 'PAUSED' } } }),
  );
  resume.mockResolvedValue(
    JSON.stringify({ request, states: { open: { phase: 'SUCCEEDED' } } }),
  );

  await render(<App />);
  expect(resume).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Continue task' }));
  expect(resume).toHaveBeenCalledWith('restored');
});

test('shows a request error and allows another request', async () => {
  const request: TaskRequest = {
    id: 'restored',
    steps: [
      {
        id: 'open',
        action: { type: 'apps.open', target: { type: 'app', app: 'MAPS' } },
      },
    ],
  };
  read.mockResolvedValue(
    JSON.stringify({ request, states: { open: { phase: 'PAUSED' } } }),
  );
  resume.mockRejectedValueOnce(new Error('Could not resume the task.'));
  resume.mockResolvedValue(
    JSON.stringify({ request, states: { open: { phase: 'SUCCEEDED' } } }),
  );

  await render(<App />);
  await fireEvent.press(screen.getByRole('button', { name: 'Continue task' }));
  expect(screen.getByText('Could not resume the task.')).toBeTruthy();

  await fireEvent.press(screen.getByRole('button', { name: 'Continue task' }));
  expect(resume).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('Could not resume the task.')).toBeNull();
});

test('foreground events share an in-flight status read', async () => {
  const subscribe = jest.mocked(AppState.addEventListener);
  let finishRead: (value: null) => void = () => {};
  read.mockReturnValueOnce(
    new Promise(resolve => {
      finishRead = resolve;
    }),
  );

  await render(<App />);
  const onAppStateChanged = subscribe.mock.lastCall![1];
  await act(async () => {
    onAppStateChanged('background');
    onAppStateChanged('active');
    onAppStateChanged('active');
    expect(read).toHaveBeenCalledTimes(1);
    finishRead(null);
  });
  await act(async () => {
    onAppStateChanged('active');
  });
  expect(read).toHaveBeenCalledTimes(2);
});

test('shows recovered window evidence alongside an unknown launch outcome', async () => {
  read.mockResolvedValue(
    JSON.stringify({
      request: { id: 'restored', steps: [{ id: 'open' }] },
      states: {
        open: {
          phase: 'UNKNOWN',
          result: { type: 'window', app: 'MAPS', active: true, observedAt: 1 },
        },
      },
    }),
  );

  await render(<App />);
  expect(screen.getByText("Step · Couldn't confirm")).toBeTruthy();
  expect(
    screen.getByText('Google Maps was open when the app restarted'),
  ).toBeTruthy();
});

test('starts companion sign-in and runs a prompt once plan usage is enabled', async () => {
  const bridge = jest.spyOn(require('../src/companion'), 'companion');
  const signIn = jest.fn().mockResolvedValue({ signingIn: true });
  const check = jest
    .fn()
    .mockResolvedValueOnce({ ready: false, signingIn: false })
    .mockResolvedValue({ ready: true, sessionId: 'test-session' });
  const model = jest
    .fn()
    .mockResolvedValue(
      '[{"tool":"finish","message":"Ready for Android tasks."}]',
    );
  bridge.mockReturnValue({
    signIn,
    check,
    model,
    liveModel: jest.fn(),
  } satisfies ReturnType<typeof companion>);
  try {
    await render(<App />);
    await openSettings();
    await fireEvent.changeText(
      screen.getByLabelText('Companion pairing code'),
      'a'.repeat(32),
    );
    await fireEvent.press(screen.getByRole('button', { name: 'Connect' }));
    expect(
      screen.getByText(/Finish signing in to ChatGPT in the browser/),
    ).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Connect' }));
    const sharing = screen.getByRole('switch', { name: 'Use other apps' });
    expect(sharing.props.accessibilityState.checked).toBe(false);
    await fireEvent.press(sharing);
    expect(NativeTasks.setScreenSharing).toHaveBeenCalledWith(true);
    expect(
      screen.getByRole('switch', { name: 'Use other apps' }).props
        .accessibilityState.checked,
    ).toBe(true);
    expect(screen.getByText(/screenshots to ChatGPT/)).toBeTruthy();
    await backToChat();
    expect(
      screen.getByRole('switch', { name: 'Use other apps' }).props
        .accessibilityState.checked,
    ).toBe(true);
    await ask('What can you do?');
    expect(screen.getByText('Ready for Android tasks.')).toBeTruthy();
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(2);
    expect(model).toHaveBeenCalledWith(
      expect.stringContaining('get_screen'),
      [{ role: 'user', content: 'What can you do?' }],
      expect.any(AbortSignal),
    );
  } finally {
    bridge.mockRestore();
  }
});

test('signs in with ChatGPT on the phone and answers on that account', async () => {
  jest.mocked(NativeTasks.chatgptSignIn).mockImplementation(async () => {
    jest
      .mocked(NativeTasks.chatgptStatus)
      .mockResolvedValue(
        JSON.stringify({ account: 'user-1', email: 'a@b.c', signedIn: true }),
      );
    return JSON.stringify({
      account: 'user-1',
      email: 'a@b.c',
      contextWindow: 272_000,
    });
  });
  jest.mocked(NativeTasks.chatgptRespond).mockResolvedValue(
    JSON.stringify({
      text: '[{"tool":"finish","message":"Hello from ChatGPT."}]',
      inputTokens: 1200,
    }),
  );
  jest.mocked(NativeTasks.chatgptSignOut).mockImplementation(async () => {
    jest.mocked(NativeTasks.chatgptStatus).mockResolvedValue(null);
    return 'false';
  });
  try {
    await render(<App />);
    await fireEvent.press(
      screen.getByRole('button', { name: 'Sign in with ChatGPT' }),
    );
    expect(screen.getByText('ChatGPT')).toBeTruthy();
    await ask('Hi');
    expect(screen.getByText('Hello from ChatGPT.')).toBeTruthy();
    expect(NativeTasks.chatgptRespond).toHaveBeenCalledWith(
      'user-1',
      expect.any(String),
      expect.stringContaining('"content":"Hi"'),
    );

    await openSettings();
    expect(screen.getByText('Signed in as a@b.c.')).toBeTruthy();
    expect(screen.queryByRole('switch', { name: 'History' })).toBeNull();
    expect(screen.queryByLabelText('Companion pairing code')).toBeNull();
    await fireEvent.press(
      screen.getByRole('button', { name: 'Sign out of ChatGPT' }),
    );
    expect(
      screen.getByText(/Disconnect Android Agent in ChatGPT Settings/),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Sign in with ChatGPT' }),
    ).toBeTruthy();
    await backToChat();
    expect(screen.queryByLabelText('Agent prompt')).toBeNull();
  } finally {
    jest.mocked(NativeTasks.chatgptStatus).mockResolvedValue(null);
  }
});

test('reports a cancelled ChatGPT sign-in and stays signed out', async () => {
  let fail!: (error: Error) => void;
  jest
    .mocked(NativeTasks.chatgptSignIn)
    .mockImplementation(() => new Promise((_, reject) => (fail = reject)));
  jest
    .mocked(NativeTasks.chatgptCancelSignIn)
    .mockImplementation(async () => fail(new Error('Sign-in was cancelled.')));
  await render(<App />);
  await fireEvent.press(
    screen.getByRole('button', { name: 'Sign in with ChatGPT' }),
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Cancel sign-in' }));
  expect(screen.getByText('Sign-in was cancelled.')).toBeTruthy();
  expect(screen.queryByLabelText('Agent prompt')).toBeNull();
  expect(JSON.parse(storedSettings!).session).toBeUndefined();
});

test('pairing again continues the conversation and saves only the pairing code', async () => {
  const model = jest
    .fn()
    .mockResolvedValue('[{"tool":"finish","message":"Saved reply."}]');
  await render(<App />);
  const bridge = await connectCompanion(model);
  try {
    await ask('Earlier prompt');
    await openSettings();
    await fireEvent.press(screen.getByRole('button', { name: 'Disconnect' }));
    expect(JSON.parse(storedSettings!)).toEqual({
      pairingCode: 'a'.repeat(32),
    });
    await backToChat();
    await pair('b'.repeat(32));
    expect(JSON.parse(storedSettings!)).toEqual({
      pairingCode: 'b'.repeat(32),
      session: { id: 'test-session', contextWindow: null },
    });
    await ask('New prompt');
    expect(model).toHaveBeenLastCalledWith(
      expect.any(String),
      [
        { role: 'user', content: 'Earlier prompt' },
        { role: 'assistant', content: 'Saved reply.' },
        { role: 'user', content: 'New prompt' },
      ],
      expect.any(AbortSignal),
    );
  } finally {
    bridge.mockRestore();
  }
});

test('sends the memories, the earlier-sessions index, then only the current session', async () => {
  const earlier = new Date(2026, 11, 5, 14, 2).getTime();
  jest.mocked(NativeTasks.readMemories).mockResolvedValue(
    JSON.stringify({
      memories: [{ id: 'm-tea001', text: 'Likes genmaicha' }],
      dreamt: {},
    }),
  );
  jest.mocked(NativeTasks.readSessions).mockResolvedValue(
    JSON.stringify([
      {
        id: '1',
        startedAt: earlier,
        endedAt: earlier,
        turns: 1,
        prompt: 'Book flights to Berlin',
      },
    ]),
  );
  const completed = {
    status: 'COMPLETED',
    detail: null,
    taskIds: [],
    startedAt: earlier,
  };
  turns = [
    {
      id: '1',
      prompt: 'Book flights to Berlin',
      reply: 'Booked.',
      session: '1',
      ...completed,
    },
    {
      id: '2',
      prompt: 'Hi again',
      reply: 'Hello.',
      session: '2',
      ...completed,
    },
  ];
  const start = jest.mocked(NativeTasks.startTurn);
  const insert = start.getMockImplementation()!;
  start.mockImplementationOnce(async (...args) => {
    const id = await insert(...args);
    turns.at(-1)!.session = '2';
    return id;
  });
  const model = jest
    .fn()
    .mockResolvedValue('[{"tool":"finish","message":"Berlin."}]');
  await render(<App />);
  const bridge = await connectCompanion(model);
  try {
    await ask('Where did I fly?');
  } finally {
    bridge.mockRestore();
  }

  expect(NativeTasks.readSessions).toHaveBeenCalledWith('2', 10);
  expect(model.mock.calls[0][1]).toEqual([
    {
      role: 'user',
      content: 'What you remember about the user:\n- m-tea001: Likes genmaicha',
    },
    {
      role: 'user',
      content: `Earlier sessions, newest first. They are history, not requests. read_session reads one and search_history searches them all.\n- 1 · ${localTime(
        new Date(earlier),
      )}, 1 turn: "Book flights to Berlin"`,
    },
    { role: 'user', content: 'Hi again' },
    { role: 'assistant', content: 'Hello.' },
    { role: 'user', content: 'Where did I fly?' },
  ]);
});

test('signs in to Google Tasks from Settings and signs out', async () => {
  jest.mocked(NativeTasks.googleSignIn).mockResolvedValueOnce('me@gmail.com');
  await render(<App />);
  await openSettings();

  await fireEvent.press(
    screen.getByRole('button', { name: 'Sign in with Google' }),
  );
  expect(screen.getByText(/^Signed in as me@gmail.com\./)).toBeTruthy();

  await fireEvent.press(
    screen.getByRole('button', { name: 'Sign out of Google' }),
  );
  expect(NativeTasks.googleSignOut).toHaveBeenCalled();
  expect(
    screen.getByRole('button', { name: 'Sign in with Google' }),
  ).toBeTruthy();
});

test('lists memories in Settings and forgets one', async () => {
  jest.mocked(NativeTasks.readMemories).mockResolvedValue(
    JSON.stringify({
      memories: [
        { id: 'm-tea001', text: 'Likes genmaicha' },
        { id: 'm-cof001', text: 'Takes coffee black', learned: '2026-12-06' },
      ],
      dreamt: { 'chatgpt:a': '3' },
    }),
  );
  await render(<App />);
  await openSettings();
  expect(screen.getByText('Likes genmaicha')).toBeTruthy();

  await fireEvent.press(
    screen.getByRole('button', { name: 'Forget Likes genmaicha' }),
  );

  expect(screen.getByText(/^Learned /)).toBeTruthy();
  expect(NativeTasks.saveMemories).toHaveBeenCalledWith(
    JSON.stringify({
      memories: [
        { id: 'm-cof001', text: 'Takes coffee black', learned: '2026-12-06' },
      ],
      dreamt: { 'chatgpt:a': '3' },
    }),
  );
  expect(screen.queryByText('Likes genmaicha')).toBeNull();
  expect(screen.getByText('Takes coffee black')).toBeTruthy();
});

test('turns Google apps on and off from Settings', async () => {
  jest.mocked(NativeTasks.googleAccount).mockResolvedValueOnce('me@gmail.com');
  await render(<App />);
  await openSettings();
  const calendar = () =>
    screen.getByRole('switch', { name: 'Google Calendar' });
  expect(calendar().props.accessibilityState.checked).toBe(false);

  jest.mocked(NativeTasks.googleApps).mockResolvedValueOnce('["calendar"]');
  await fireEvent.press(calendar());
  expect(NativeTasks.enableGoogleApp).toHaveBeenCalledWith('calendar');
  expect(calendar().props.accessibilityState.checked).toBe(true);

  await fireEvent.press(calendar());
  expect(NativeTasks.disableGoogleApp).toHaveBeenCalledWith('calendar');
  expect(calendar().props.accessibilityState.checked).toBe(false);
});

test('shows why Google sign-in failed', async () => {
  jest
    .mocked(NativeTasks.googleSignIn)
    .mockRejectedValueOnce(new Error('Google sign-in was cancelled.'));
  await render(<App />);
  await openSettings();

  await fireEvent.press(
    screen.getByRole('button', { name: 'Sign in with Google' }),
  );

  expect(screen.getByText('Google sign-in was cancelled.')).toBeTruthy();
});

describe('ChatGPT conversation', () => {
  const respond = jest.mocked(NativeTasks.chatgptRespond);

  function account(id: string) {
    const connection = { account: id, email: `${id}@b.c`, contextWindow: null };
    jest
      .mocked(NativeTasks.chatgptStatus)
      .mockResolvedValue(JSON.stringify({ ...connection, signedIn: true }));
    return JSON.stringify(connection);
  }

  function lastInput() {
    return JSON.parse(respond.mock.calls.at(-1)![2]);
  }

  test('saves an inference timeout without waiting for native auth status', async () => {
    await render(<App />);
    await fireEvent.press(
      screen.getByRole('button', { name: 'Sign in with ChatGPT' }),
    );
    respond.mockImplementationOnce(async () => {
      jest
        .mocked(NativeTasks.chatgptStatus)
        .mockImplementation(() => new Promise(() => {}));
      return new Promise(() => {});
    });
    jest
      .mocked(NativeTasks.waitForInferenceDeadline)
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(undefined);

    await ask('Hello');

    expect(turns.at(-1)).toMatchObject({
      status: 'FAILED',
      detail: expect.stringContaining('ran out of time'),
    });
    expect(JSON.parse(storedSettings!).session.id).toBe('user-1');
  });

  test('expires foreground history compaction before starting agent inference', async () => {
    turns = [
      {
        id: '1',
        prompt: 'Earlier question',
        reply: 'a'.repeat(46_000),
        status: 'COMPLETED',
        detail: null,
        taskIds: [],
        session: '1',
        startedAt: Date.now(),
      },
    ];
    await render(<App />);
    await fireEvent.press(
      screen.getByRole('button', { name: 'Sign in with ChatGPT' }),
    );
    let expire = () => {};
    jest.mocked(NativeTasks.waitForInferenceDeadline).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          expire = resolve;
        }),
    );
    respond.mockImplementationOnce(async () => {
      expire();
      return new Promise(() => {});
    });

    await ask('Next question');

    expect(lastInput().at(-1).content).toContain('Summarize the conversation');
    expect(respond).toHaveBeenCalledTimes(1);
    expect(turns.at(-1)).toMatchObject({
      status: 'FAILED',
      detail: expect.stringContaining('ran out of time'),
    });
  });

  test('restores sign-in on load when saved direct credentials expired', async () => {
    storedSettings = JSON.stringify({
      pairingCode: '',
      session: { id: 'user-1', chatgpt: true, contextWindow: null },
    });
    jest
      .mocked(NativeTasks.chatgptStatus)
      .mockResolvedValue(
        JSON.stringify({ account: 'user-1', signedIn: false }),
      );

    await render(<App />);

    expect(JSON.parse(storedSettings!).session).toBeUndefined();
    expect(
      screen.getByRole('button', { name: 'Sign in with ChatGPT' }),
    ).toBeTruthy();
  });

  test('shows sign-in immediately when a failed refresh clears native credentials', async () => {
    await render(<App />);
    await fireEvent.press(
      screen.getByRole('button', { name: 'Sign in with ChatGPT' }),
    );
    respond.mockImplementationOnce(async () => {
      jest
        .mocked(NativeTasks.chatgptStatus)
        .mockResolvedValue(
          JSON.stringify({ account: 'user-1', signedIn: false }),
        );
      throw Object.assign(new Error('Invalid ID token.'), {
        code: 'invalid_id_token',
      });
    });

    await ask('Hello');

    expect(JSON.parse(storedSettings!).session).toBeUndefined();
    expect(
      screen.getByRole('button', { name: 'Sign in with ChatGPT' }),
    ).toBeTruthy();
  });

  beforeEach(() => {
    respond.mockReset();
    respond.mockImplementation(async (_, __, input) =>
      JSON.stringify({
        text: JSON.stringify([
          {
            tool: 'finish',
            message: `Re: ${JSON.parse(input).at(-1).content}`,
          },
        ]),
        inputTokens: null,
      }),
    );
    jest
      .mocked(NativeTasks.chatgptSignIn)
      .mockImplementation(async () => account('user-1'));
    jest
      .mocked(NativeTasks.chatgptConnect)
      .mockImplementation(async () => account('user-1'));
    jest.mocked(NativeTasks.chatgptSignOut).mockImplementation(async () => {
      jest.mocked(NativeTasks.chatgptStatus).mockResolvedValue(null);
      return 'true';
    });
  });

  afterEach(() => {
    jest.mocked(NativeTasks.chatgptStatus).mockResolvedValue(null);
  });

  test('a voice follow-up continues the conversation, including turns saved before', async () => {
    turns = [
      {
        id: '1',
        prompt: 'Saved earlier',
        reply: 'Kept here.',
        status: 'COMPLETED',
        detail: null,
        taskIds: [],
        session: '1',
        startedAt: Date.now(),
      },
    ];
    await render(<App />);
    await fireEvent.press(
      screen.getByRole('button', { name: 'Sign in with ChatGPT' }),
    );
    await ask('Can you see my screen?');
    await act(() => voiceTurn({ id: 'voice-1', transcript: 'And now?' }));

    expect(lastInput()).toEqual([
      { role: 'user', content: 'Saved earlier' },
      { role: 'assistant', content: 'Kept here.' },
      { role: 'user', content: 'Can you see my screen?' },
      { role: 'assistant', content: 'Re: Can you see my screen?' },
      { role: 'user', content: 'And now?' },
    ]);
  });

  test('every connection continues the same conversation across a restart', async () => {
    const mounted = await render(<App />);
    await fireEvent.press(
      screen.getByRole('button', { name: 'Sign in with ChatGPT' }),
    );
    await ask('My dog is Rex.');
    respond.mockRejectedValueOnce(new Error('Network down.'));
    await ask('Hello');
    await act(() => settings.disconnect());
    const companionModel = jest
      .fn()
      .mockResolvedValue('[{"tool":"finish","message":"Companion reply."}]');
    const bridge = await connectCompanion(companionModel);
    try {
      await ask('Companion prompt');
    } finally {
      bridge.mockRestore();
    }
    await act(() => settings.disconnect());
    await fireEvent.press(
      screen.getByRole('button', { name: 'Continue with ChatGPT' }),
    );
    await mounted.unmount();

    await render(<App />);
    await openSettings();
    await fireEvent.press(
      screen.getByRole('button', { name: 'Sign out of ChatGPT' }),
    );
    jest
      .mocked(NativeTasks.chatgptSignIn)
      .mockImplementation(async () => account('user-2'));
    await fireEvent.press(
      screen.getByRole('button', { name: 'Sign in with ChatGPT' }),
    );
    await backToChat();
    await ask('What is my dog called?');
    expect(respond).toHaveBeenLastCalledWith(
      'user-2',
      expect.any(String),
      JSON.stringify([
        { role: 'user', content: 'My dog is Rex.' },
        { role: 'assistant', content: 'Re: My dog is Rex.' },
        { role: 'user', content: 'Companion prompt' },
        { role: 'assistant', content: 'Companion reply.' },
        { role: 'user', content: 'What is my dog called?' },
      ]),
    );
  });
});

test('saves the prompt before inference and sends completed turns with a follow-up', async () => {
  turns = [
    {
      id: '1',
      prompt: 'Set a timer',
      reply: null,
      status: 'INTERRUPTED',
      detail: null,
      taskIds: [],
      session: '1',
      startedAt: Date.now(),
    },
  ];
  const statusDuringInference: string[] = [];
  const replies = ['Nice to meet Rex.', 'Your dog is Rex.'];
  const model = jest.fn(async () => {
    statusDuringInference.push(turns[turns.length - 1].status);
    return JSON.stringify([{ tool: 'finish', message: replies.shift() }]);
  });

  await render(<App />);
  expect(
    screen.getByText('Interrupted before a reply was saved.'),
  ).toBeTruthy();
  const bridge = await connectCompanion(model);
  try {
    await ask('My dog is Rex.');
    await ask('What is my dog called?');
  } finally {
    bridge.mockRestore();
  }

  expect(statusDuringInference).toEqual(['RUNNING', 'RUNNING']);
  expect(turns.map(({ status, reply }) => [status, reply])).toEqual([
    ['INTERRUPTED', null],
    ['COMPLETED', 'Nice to meet Rex.'],
    ['COMPLETED', 'Your dog is Rex.'],
  ]);
  expect(model.mock.calls[0]).toEqual([
    instructions,
    [{ role: 'user', content: 'My dog is Rex.' }],
    expect.any(AbortSignal),
  ]);
  expect(model.mock.calls[1]).toEqual([
    instructions,
    [
      { role: 'user', content: 'My dog is Rex.' },
      { role: 'assistant', content: 'Nice to meet Rex.' },
      { role: 'user', content: 'What is my dog called?' },
    ],
    expect.any(AbortSignal),
  ]);
  expect(screen.getByText('Your dog is Rex.')).toBeTruthy();
});

test('a remounted screen shows the reply when an in-flight prompt settles', async () => {
  let resolveReply!: (reply: string) => void;
  const model = jest.fn(
    () =>
      new Promise<string>(resolve => {
        resolveReply = resolve;
      }),
  );
  let commitPrompt!: () => void;
  const start = jest.mocked(NativeTasks.startTurn);
  const insert = start.getMockImplementation()!;
  start.mockImplementationOnce(
    (prompt, attempt, owner) =>
      new Promise(resolve => {
        commitPrompt = () => resolve(insert(prompt, attempt, owner));
      }),
  );
  const mounted = await render(<App />);
  const bridge = await connectCompanion(model);
  try {
    await ask('First prompt');
    await mounted.unmount();
    await render(<App />);
    expect(screen.queryByText('First prompt')).toBeNull();
    await act(async () => {
      commitPrompt();
    });
    expect(screen.getByText('First prompt')).toBeTruthy();
    expect(model).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Working…')).toBeTruthy();
    await act(async () => {
      resolveReply('[{"tool":"finish","message":"First reply."}]');
    });
    expect(screen.getByText('First reply.')).toBeTruthy();
    expect(screen.queryByText('Working…')).toBeNull();
    expect(model).toHaveBeenCalledTimes(1);
  } finally {
    bridge.mockRestore();
  }
});

test.each([
  ['is rejected', false],
  ['lands without an acknowledgement', true],
])('saves a reply again after remount when its save %s', async (_, lands) => {
  const replies = ['First reply.', 'Second reply.'];
  const model = jest.fn(async () =>
    JSON.stringify([{ tool: 'finish', message: replies.shift() }]),
  );
  const complete = jest.mocked(NativeTasks.completeTurn);
  complete.mockClear();
  const save = complete.getMockImplementation()!;
  complete.mockImplementationOnce(async (id, reply) => {
    if (lands) await save(id, reply);
    throw new Error('Storage busy.');
  });

  const mounted = await render(<App />);
  const bridge = await connectCompanion(model);
  try {
    await ask('First prompt');
    expect(screen.getByText(/Could not save this result/)).toBeTruthy();
    // Dreaming waits for the retry, so it can't move past the unsaved turn.
    jest.mocked(NativeTasks.saveMemories).mockClear();
    await expect(dreamNow(new AbortController().signal)).resolves.toBeNull();
    expect(NativeTasks.saveMemories).not.toHaveBeenCalled();
    await mounted.unmount();
    // The connection is saved on the device, so the new screen is already connected.
    await render(<App />);
    await ask('Second prompt');
  } finally {
    bridge.mockRestore();
  }

  expect(complete.mock.calls).toEqual([
    ['1', 'First reply.'],
    ['1', 'First reply.'],
    ['2', 'Second reply.'],
  ]);
  expect(turns.map(({ status, reply }) => [status, reply])).toEqual([
    ['COMPLETED', 'First reply.'],
    ['COMPLETED', 'Second reply.'],
  ]);
  expect(model).toHaveBeenCalledTimes(2);
});

const timer = JSON.stringify({
  id: 't-abcdef',
  label: null,
  seconds: 60,
  endsAt: Date.now() + 60_000,
});

test('records a failed turn after starting a timer', async () => {
  jest.mocked(NativeTasks.startTimer).mockResolvedValue(timer);
  const model = jest
    .fn()
    .mockResolvedValueOnce('[{"tool":"set_timer","seconds":60}]')
    .mockRejectedValueOnce(new Error('The companion did not reply.'));

  await render(<App />);
  const bridge = await connectCompanion(model);
  try {
    await ask('Start a one minute timer');
  } finally {
    bridge.mockRestore();
  }

  expect(NativeTasks.startTimer).toHaveBeenCalledWith(60, null);
  expect(JSON.stringify(model.mock.calls[1])).toContain('t-abcdef');
  expect(turns[0]).toMatchObject({
    status: 'FAILED',
    detail: 'The companion did not reply.',
  });
  expect(screen.getAllByText('The companion did not reply.')).toHaveLength(1);
});

test('starts a manual timer without a conversation turn', async () => {
  jest.mocked(NativeTasks.startTimer).mockResolvedValue(timer);
  await render(<App />);
  const bridge = await connectCompanion(jest.fn());
  try {
    await openSettings();
    await fireEvent.press(
      screen.getByRole('switch', { name: 'Tool-call mode' }),
    );
    await backToChat();
    await ask('[{"tool":"set_timer","seconds":60}]');
    expect(NativeTasks.startTimer).toHaveBeenCalledWith(60, null);
    expect(screen.getByText(/"id": "t-abcdef"/)).toBeTruthy();
    expect(turns).toHaveLength(0);
  } finally {
    bridge.mockRestore();
  }
});

test.each([
  'Check the connection again.',
  'Sign in with ChatGPT and allow plan usage first.',
])(
  'offers reconnection after a terminal companion error: %s',
  async message => {
    await render(<App />);
    const model = jest.fn().mockRejectedValueOnce(new Error('Network down.'));
    const bridge = await connectCompanion(model);
    try {
      await ask('First request');
      expect(JSON.parse(storedSettings!).session.id).toBe('test-session');
      model.mockRejectedValueOnce(new CompanionConnectionEnded(message));
      await ask('Second request');
      expect(JSON.parse(storedSettings!)).toEqual({
        pairingCode: 'a'.repeat(32),
      });
      expect(screen.getByText('Sign in to keep chatting.')).toBeTruthy();
      await openSettings();
      expect(screen.getByRole('button', { name: 'Connect' })).toBeTruthy();
    } finally {
      bridge.mockRestore();
    }
  },
);

test('pages through earlier turns', async () => {
  turns = Array.from({ length: 21 }, (_, index) => ({
    id: String(index + 1),
    prompt: `Prompt ${index + 1}`,
    reply: `Reply ${index + 1}`,
    status: 'COMPLETED',
    detail: null,
    taskIds: [],
    session: '1',
    startedAt: Date.now(),
  }));

  await render(<App />);
  expect(screen.queryByText('Prompt 1')).toBeNull();
  expect(screen.getByText('Prompt 21')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Show earlier' }));
  expect(screen.getByText('Prompt 1')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Show earlier' })).toBeNull();
});

describe('sessions', () => {
  const now = new Date();
  const at = (daysAgo: number, hours: number, minutes: number) =>
    new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - daysAgo,
      hours,
      minutes,
    ).getTime();
  const session = (
    id: string,
    startedAt: number,
    prompt: string,
    name: { title: string; summary: string } | null = null,
    turnCount = 1,
  ): SessionSummary => ({
    id,
    startedAt,
    endedAt: startedAt,
    turns: turnCount,
    prompt,
    title: name?.title ?? null,
    summary: name?.summary ?? null,
  });
  const berlin = {
    title: 'Berlin move and dinner ideas',
    summary: 'Planned the move date and asked for vegetarian recipes.',
  };
  let saved: SessionSummary[];

  beforeEach(() => {
    saved = [];
    jest
      .mocked(NativeTasks.readSessions)
      .mockImplementation(async (before, limit) => {
        if (limit < 1 || limit > 20)
          throw new Error('Read between 1 and 20 sessions.');
        return JSON.stringify(
          saved
            .filter(({ id }) => before === null || Number(id) < Number(before))
            .sort((a, b) => Number(b.id) - Number(a.id))
            .slice(0, limit),
        );
      });
  });

  const openSessions = () =>
    fireEvent.press(screen.getByRole('button', { name: 'Sessions' }));
  const sessionRows = () =>
    screen
      .getAllByRole('button')
      .filter(
        row => row.props.accessibilityHint === "Shows this session's messages.",
      )
      .map(row => row.props.accessibilityLabel);

  test('marks where each session starts in the chat, with its title once named', async () => {
    const turn = (id: string, sessionId: string, startedAt: number) => ({
      id,
      prompt: `Prompt ${id}`,
      reply: `Reply ${id}`,
      status: 'COMPLETED',
      detail: null,
      taskIds: [],
      session: sessionId,
      startedAt,
    });
    turns = [
      turn('1', '1', at(30, 8, 0)),
      turn('2', '2', at(1, 9, 15)),
      turn('3', '2', at(1, 9, 20)),
      turn('4', '4', at(0, 14, 2)),
    ];
    saved = [
      session('1', at(30, 8, 0), 'Prompt 1'),
      session('2', at(1, 9, 15), 'Prompt 2', berlin, 2),
      session('4', at(0, 14, 2), 'Prompt 4'),
    ];

    await render(<App />);

    expect(
      await screen.findByText('Yesterday 09:15 · Berlin move and dinner ideas'),
    ).toBeTruthy();
    expect(screen.getByText('Today 14:02')).toBeTruthy();
    expect(
      screen.getAllByRole('header', { name: / \d{2}:\d{2}( · |$)/ }),
    ).toHaveLength(3);
    expect(NativeTasks.readSessions).toHaveBeenLastCalledWith('5', 20);
  });

  test('lists sessions newest first and pages through earlier ones', async () => {
    saved = Array.from({ length: 21 }, (_, index) =>
      session(String(index + 1), at(2, 10, index), `Errand ${index + 1}`),
    );
    saved.push(session('22', at(1, 9, 15), 'Plan the move', berlin, 3));
    await render(<App />);
    await openSessions();

    expect(screen.getByRole('header', { name: 'Sessions' })).toBeTruthy();
    const rows = sessionRows();
    expect(rows).toHaveLength(20);
    expect(rows[0]).toBe(
      `Berlin move and dinner ideas. Yesterday 09:15 · 3 turns. ${berlin.summary}`,
    );
    expect(rows[1]).toMatch(/^Errand 21\. .* · 1 turn$/);
    expect(screen.queryByText('Errand 2')).toBeNull();

    await fireEvent.press(screen.getByRole('button', { name: 'Show earlier' }));
    expect(sessionRows()).toHaveLength(22);
    expect(screen.queryByRole('button', { name: 'Show earlier' })).toBeNull();

    await fireEvent.press(screen.getByRole('button', { name: 'Back to chat' }));
    expect(screen.getByRole('header', { name: 'Android Agent' })).toBeTruthy();
  });

  test('ranks a title match above a summary match and finds messages', async () => {
    saved = [
      session('1', at(3, 10, 0), 'What can I cook?', {
        title: 'Dinner ideas',
        summary: 'Picked a recipe.',
      }),
      session('2', at(2, 10, 0), 'Plans for Saturday', {
        title: 'Weekend plans',
        summary: 'Booked a table for dinner.',
      }),
      session('3', at(1, 10, 0), 'Book the car service'),
    ];
    jest.mocked(NativeTasks.searchTurns).mockResolvedValueOnce(
      JSON.stringify([
        {
          id: '9',
          prompt: 'Any dinner ideas for tonight?',
          reply: 'Try a mushroom risotto.',
          startedAt: at(3, 10, 0),
          session: '1',
        },
      ]),
    );
    await render(<App />);
    await openSessions();

    await fireEvent.changeText(
      screen.getByLabelText('Search sessions'),
      'dinner',
    );
    expect(sessionRows().slice(0, 2)).toEqual([
      expect.stringMatching(/^Dinner ideas\./),
      expect.stringMatching(/^Weekend plans\./),
    ]);
    expect(screen.queryByText('Book the car service')).toBeNull();
    expect(
      await screen.findByText('You: Any dinner ideas for tonight?'),
    ).toBeTruthy();
    expect(NativeTasks.searchTurns).toHaveBeenCalledWith('dinner', 20);

    await fireEvent.changeText(screen.getByLabelText('Search sessions'), 'dnr');
    expect(sessionRows()).toEqual([expect.stringMatching(/^Dinner ideas\./)]);
    expect(await screen.findByText(/No message contains/)).toBeTruthy();
  });

  test('tells when message search failed and searches again', async () => {
    jest
      .mocked(NativeTasks.searchTurns)
      .mockRejectedValueOnce(new Error('Database locked'))
      .mockResolvedValueOnce('[]');
    await render(<App />);
    await openSessions();

    await fireEvent.changeText(screen.getByLabelText('Search sessions'), 'tea');
    expect(await screen.findByText('Could not search messages.')).toBeTruthy();
    expect(screen.queryByText(/No message contains/)).toBeNull();

    await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/No message contains/)).toBeTruthy();
    expect(NativeTasks.searchTurns).toHaveBeenLastCalledWith('tea', 20);
  });

  test('picks a day in the calendar to show its sessions', async () => {
    const earlier = new Date(now.getFullYear(), now.getMonth() - 1, 15, 10);
    saved = [
      session('1', earlier.getTime(), 'Older errand'),
      session('2', at(0, 8, 0), 'Fresh errand'),
    ];
    await render(<App />);
    await openSessions();
    await fireEvent.press(screen.getByRole('button', { name: 'Pick a day' }));

    expect(
      screen.getByText(monthLabel(now.getFullYear(), now.getMonth())),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', {
        name: `Today, ${fullDay(now)}, 1 session`,
      }),
    ).toBeTruthy();
    await fireEvent.press(
      screen.getByRole('button', { name: 'Previous month' }),
    );
    const empty = new Date(earlier.getFullYear(), earlier.getMonth(), 16);
    expect(
      screen.getByRole('button', { name: `${fullDay(empty)}, no sessions` })
        .props.accessibilityState.disabled,
    ).toBe(true);
    await fireEvent.press(
      screen.getByRole('button', { name: `${fullDay(earlier)}, 1 session` }),
    );

    expect(screen.getByRole('header', { name: fullDay(earlier) })).toBeTruthy();
    expect(sessionRows()).toEqual([expect.stringMatching(/^Older errand\./)]);
    await fireEvent.press(screen.getByRole('button', { name: 'Show all' }));
    expect(sessionRows()).toHaveLength(2);
  });

  test('opens a session to read its turns and goes back to the list', async () => {
    saved = [session('3', at(1, 9, 15), 'Find flats in Berlin', berlin, 2)];
    jest
      .mocked(NativeTasks.readSessionTurns)
      .mockImplementation(async (id, after) =>
        JSON.stringify(
          id === '3' && after === null
            ? [
                { id: '3', prompt: 'Find flats in Berlin', reply: 'Found 3.' },
                { id: '4', prompt: 'Vegetarian recipes?', reply: 'Try dal.' },
              ]
            : [],
        ),
      );
    await render(<App />);
    await openSessions();
    await fireEvent.press(
      screen.getByRole('button', { name: /^Berlin move and dinner ideas\./ }),
    );

    expect(
      screen.getByRole('header', { name: 'Berlin move and dinner ideas' }),
    ).toBeTruthy();
    expect(screen.getByText('Find flats in Berlin')).toBeTruthy();
    expect(screen.getByText('Try dal.')).toBeTruthy();
    expect(NativeTasks.readSessionTurns).toHaveBeenCalledWith('3', null, 20);

    await fireEvent.press(
      screen.getByRole('button', { name: 'Back to sessions' }),
    );
    expect(sessionRows()).toHaveLength(1);
  });

  test('tries a session page again after it failed', async () => {
    saved = [session('3', at(1, 9, 15), 'Find flats in Berlin', berlin)];
    jest
      .mocked(NativeTasks.readSessionTurns)
      .mockRejectedValueOnce(new Error('Database locked'))
      .mockResolvedValueOnce(
        JSON.stringify([
          { id: '3', prompt: 'Find flats in Berlin', reply: 'Found 3.' },
        ]),
      );
    await render(<App />);
    await openSessions();
    await fireEvent.press(
      screen.getByRole('button', { name: /^Berlin move and dinner ideas\./ }),
    );
    expect(screen.getByText('Could not load this session.')).toBeTruthy();

    await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByText('Found 3.')).toBeTruthy();
    expect(screen.queryByText('Could not load this session.')).toBeNull();
  });
});

describe('idle compaction', () => {
  let summaries: {
    signal: AbortSignal;
    input: Parameters<Model>[1];
    reply: (summary: string) => void;
  }[];
  // Dreams and session names run in the same idle window; they answer at once and are kept apart
  // from summaries.
  let dreams: Parameters<Model>[1][];
  let names: Parameters<Model>[1][];
  let dreamReply: string | null;
  let nameFails: boolean;

  // The preset's AppState mock reports no state; the app is in the foreground here.
  const mockedState = AppState.currentState;
  beforeEach(() => {
    jest.useFakeTimers();
    summaries = [];
    dreams = [];
    names = [];
    dreamReply = null;
    nameFails = false;
    jest.mocked(NativeTasks.saveCheckpoint).mockReset();
    AppState.currentState = 'active';
  });
  afterEach(() => {
    jest.useRealTimers();
    AppState.currentState = mockedState;
  });

  // Idle summaries wait until the test replies.
  async function connect(...usage: (number | undefined)[]) {
    const bridge = jest.spyOn(companionModule, 'companion');
    bridge.mockImplementation((_, __, onUsage) => ({
      signIn: jest.fn(),
      check: jest
        .fn()
        .mockResolvedValue({ ready: true, sessionId: 'test-session' }),
      model: async () => {
        onUsage?.(usage.length > 1 ? usage.shift() : usage[0]);
        return '[{"tool":"finish","message":"Done."}]';
      },
      liveModel: (signal: AbortSignal) => (_instructions, input) =>
        input.at(-1)!.content.startsWith('Memories:')
          ? Promise.resolve(dream(input))
          : input.at(-1)!.content.startsWith('Name the conversation')
          ? Promise.resolve(name(input))
          : new Promise<string>(resolve =>
              summaries.push({
                signal,
                input,
                reply: summary =>
                  resolve(
                    JSON.stringify([{ tool: 'finish', message: summary }]),
                  ),
              }),
            ),
    }));
    await pair('a'.repeat(32));
    return bridge;
  }

  function dream(input: Parameters<Model>[1]) {
    dreams.push(input);
    if (dreamReply !== null) return dreamReply;
    const changes = { add: ['Has a dog named Rex'], update: [], forget: [] };
    return JSON.stringify([
      { tool: 'finish', message: JSON.stringify(changes) },
    ]);
  }

  function name(input: Parameters<Model>[1]) {
    names.push(input);
    if (nameFails) throw new Error('offline');
    const named = { title: 'Rex', summary: 'Talked about the dog Rex.' };
    return JSON.stringify([{ tool: 'finish', message: JSON.stringify(named) }]);
  }

  const idle = (ms = idleDelayMs) =>
    act(() => jest.advanceTimersByTimeAsync(ms));

  test('dreams on the live connection 30 seconds after a turn', async () => {
    // Dreaming started before this turn.
    jest
      .mocked(NativeTasks.readMemories)
      .mockResolvedValue(
        '{"memories":[],"dreamt":{"companion:test-session":"0"}}',
      );
    await render(<App />);
    const bridge = await connect(1_000);
    try {
      await ask('Remember my dog Rex.');
      await idle(dreamDelayMs - 1);
      expect(dreams).toHaveLength(0);
      await idle(1);

      expect(dreams).toHaveLength(1);
      expect(dreams[0][0]).toEqual({
        role: 'user',
        content: 'Remember my dog Rex.',
      });
      expect(JSON.stringify(dreams[0])).not.toContain('Done.');
      expect(
        JSON.parse(jest.mocked(NativeTasks.saveMemories).mock.calls.at(-1)![0]),
      ).toEqual({
        memories: [
          expect.objectContaining({
            text: 'Has a dog named Rex',
            learned: expect.any(String),
          }),
        ],
        dreamt: { 'companion:test-session': expect.any(String) },
      });
    } finally {
      bridge.mockRestore();
    }
  });

  test('names sessions after dreaming in the same idle pass', async () => {
    jest
      .mocked(NativeTasks.readMemories)
      .mockResolvedValue(
        '{"memories":[],"dreamt":{"companion:test-session":"0"}}',
      );
    jest.mocked(NativeTasks.readUnnamedSessions).mockImplementation(async () =>
      JSON.stringify([
        {
          id: '1',
          startedAt: 0,
          endedAt: 0,
          turns: 1,
          prompt: 'Remember my dog Rex.',
          title: null,
          summary: null,
        },
      ]),
    );
    jest
      .mocked(NativeTasks.readSessionTurns)
      .mockImplementation(async () =>
        JSON.stringify(turns.filter(turn => turn.status === 'COMPLETED')),
      );
    const save = jest.mocked(NativeTasks.saveSessionName);
    save.mockClear();
    await render(<App />);
    const bridge = await connect(1_000);
    try {
      await ask('Remember my dog Rex.');
      const dreamt = jest.mocked(NativeTasks.saveMemories);
      dreamt.mockClear();
      await idle(dreamDelayMs);

      expect(dreams).toHaveLength(1);
      expect(names).toHaveLength(1);
      expect(names[0][0]).toEqual({
        role: 'user',
        content: 'Remember my dog Rex.',
      });
      expect(JSON.stringify(names[0])).not.toContain('Done.');
      expect(save).toHaveBeenCalledWith(
        '1',
        'Rex',
        'Talked about the dog Rex.',
        '1',
      );
      expect(dreamt.mock.invocationCallOrder[0]).toBeLessThan(
        save.mock.invocationCallOrder[0],
      );
    } finally {
      bridge.mockRestore();
      jest.mocked(NativeTasks.readUnnamedSessions).mockResolvedValue('[]');
    }
  });

  test('names sessions when the dream fails, and keeps a dream when naming fails', async () => {
    jest
      .mocked(NativeTasks.readMemories)
      .mockResolvedValue(
        '{"memories":[],"dreamt":{"companion:test-session":"0"}}',
      );
    jest.mocked(NativeTasks.readUnnamedSessions).mockImplementation(async () =>
      JSON.stringify([
        {
          id: '1',
          startedAt: 0,
          endedAt: 0,
          turns: 1,
          prompt: 'Remember my dog Rex.',
          title: null,
          summary: null,
        },
      ]),
    );
    jest
      .mocked(NativeTasks.readSessionTurns)
      .mockImplementation(async () =>
        JSON.stringify(turns.filter(turn => turn.status === 'COMPLETED')),
      );
    const save = jest.mocked(NativeTasks.saveSessionName);
    await render(<App />);
    const bridge = await connect(1_000);
    try {
      await ask('Remember my dog Rex.');
      const live = new AbortController().signal;

      dreamReply = 'nonsense';
      save.mockClear();
      await expect(dreamNow(live, true)).rejects.toThrow(
        'The model did not return memory changes.',
      );
      expect(save).toHaveBeenCalledTimes(1);

      dreamReply = null;
      nameFails = true;
      await expect(dreamNow(live, true)).resolves.toEqual({
        added: 1,
        updated: 0,
        forgotten: 0,
      });
    } finally {
      bridge.mockRestore();
      jest.mocked(NativeTasks.readUnnamedSessions).mockResolvedValue('[]');
    }
  });

  test('summarizes on the live connection two minutes after a large turn', async () => {
    await render(<App />);
    const bridge = await connect(250_000);
    try {
      await ask('Remember my dog Rex.');
      await idle(idleDelayMs - 1);
      expect(summaries).toHaveLength(0);
      await idle(1);
      expect(summaries).toHaveLength(1);
      expect(summaries[0].input).toEqual([
        { role: 'user', content: 'Remember my dog Rex.' },
        { role: 'assistant', content: 'Done.' },
        { role: 'user', content: expect.stringMatching(/^Summarize/) },
      ]);
      await act(async () => summaries[0].reply('User has a dog named Rex.'));
      expect(NativeTasks.saveCheckpoint).toHaveBeenCalledWith(
        'User has a dog named Rex.',
        '1',
      );
      // The same context is not summarized twice.
      await idle(idleDelayMs * 3);
      expect(summaries).toHaveLength(1);
    } finally {
      bridge.mockRestore();
    }
  });

  test('does not run at or below 200,000 input tokens', async () => {
    await render(<App />);
    const bridge = await connect(200_000);
    try {
      await ask('Small context.');
      await idle(idleDelayMs * 3);
      expect(summaries).toHaveLength(0);
    } finally {
      bridge.mockRestore();
    }
  });

  test('a new prompt with unknown usage cancels the summary without rearming it', async () => {
    await render(<App />);
    const bridge = await connect(250_000, undefined);
    try {
      await ask('First prompt.');
      await idle();
      expect(summaries).toHaveLength(1);
      await ask('Second prompt.');
      expect(summaries[0].signal.aborted).toBe(true);
      await act(async () => summaries[0].reply('Stale summary.'));
      expect(NativeTasks.saveCheckpoint).not.toHaveBeenCalled();
      await idle();
      expect(summaries).toHaveLength(1);
      expect(turns.map(turn => turn.status)).toEqual([
        'COMPLETED',
        'COMPLETED',
      ]);
    } finally {
      bridge.mockRestore();
    }
  });

  test('stops and drops the result when the companion disconnects', async () => {
    await render(<App />);
    const bridge = await connect(250_000);
    try {
      await ask('First prompt.');
      await idle();
      await openSettings();
      await fireEvent.press(screen.getByRole('button', { name: 'Disconnect' }));
      expect(summaries[0].signal.aborted).toBe(true);
      await act(async () => summaries[0].reply('Stale summary.'));
      expect(NativeTasks.saveCheckpoint).not.toHaveBeenCalled();
      await idle(idleDelayMs * 3);
      expect(summaries).toHaveLength(1);
    } finally {
      bridge.mockRestore();
    }
  });

  test('waits while the app is in the background', async () => {
    const listeners: ((state: string) => void)[] = [];
    const subscribe = jest
      .spyOn(AppState, 'addEventListener')
      .mockImplementation((_, listener) => {
        listeners.push(listener as (state: string) => void);
        return { remove: jest.fn() } as never;
      });
    await render(<App />);
    const bridge = await connect(250_000);
    try {
      await ask('First prompt.');
      await idle(idleDelayMs - 1_000);
      await act(async () =>
        listeners.forEach(listener => listener('background')),
      );
      await idle(idleDelayMs * 3);
      expect(summaries).toHaveLength(0);
      await act(async () => listeners.forEach(listener => listener('active')));
      await idle();
      expect(summaries).toHaveLength(1);
    } finally {
      bridge.mockRestore();
      subscribe.mockRestore();
    }
  });
});
