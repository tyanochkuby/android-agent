import NativeTasks from '../src/native/NativeTasks';
import * as companionModule from '../src/companion';
import { exclusive } from '../src/prompts';
import { voiceTurn } from '../src/voice';

jest.mock('../src/native/NativeTasks', () => ({
  __esModule: true,
  default: {
    waitForInferenceDeadline: jest.fn(() => new Promise(() => {})),
    cancelInferenceDeadline: jest.fn(async () => {}),
    readConversation: jest.fn(async () => '[]'),
    readCompletedTurns: jest.fn(async () => '[]'),
    readCheckpoint: jest.fn(async () => null),
    startTurn: jest.fn(),
    completeTurn: jest.fn(),
    failTurn: jest.fn(),
    readSettings: jest.fn(),
    saveSettings: jest.fn(),
    readMemories: jest.fn(async () => null),
    saveMemories: jest.fn(async () => {}),
    finishVoiceTurn: jest.fn(),
    acceptVoiceReply: jest.fn(async () => 'true'),
    startTimer: jest.fn(async () =>
      JSON.stringify({ id: 't-abcdef', label: null, seconds: 1800, endsAt: 0 }),
    ),
    addGoogleTask: jest.fn(async () =>
      JSON.stringify({
        id: 'jqlQa9rGhNLD87b0',
        title: 'Call mom',
        completed: false,
      }),
    ),
    chatgptStatus: jest.fn(async () => null),
    chatgptSignIn: jest.fn(),
    chatgptCancelSignIn: jest.fn(),
    chatgptConnect: jest.fn(),
    chatgptSignOut: jest.fn(),
    chatgptRespond: jest.fn(),
    submit: jest.fn(),
    startUi: jest.fn(),
    screenAccessActive: jest.fn(async () => 'true'),
    observeUi: jest.fn(),
    stopUi: jest.fn(),
  },
}));

const connected = JSON.stringify({
  pairingCode: 'a'.repeat(32),
  session: { id: 'test-session', contextWindow: null },
  shareHistory: false,
});
let model: jest.Mock;
let turn = 0;

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(NativeTasks.readSettings).mockResolvedValue(connected);
  jest
    .mocked(NativeTasks.startTurn)
    .mockImplementation(async () => String(++turn));
  model = jest.fn();
  jest.spyOn(companionModule, 'companion').mockReturnValue({
    signIn: jest.fn(),
    check: jest.fn(),
    model,
    liveModel: jest.fn(),
  });
});

test('runs the transcript as a saved turn and returns the reply', async () => {
  model.mockResolvedValue('[{"tool":"finish","message":"It is sunny."}]');

  await voiceTurn({ id: 'voice-1', transcript: ' What is the weather? ' });

  expect(NativeTasks.startTurn).toHaveBeenCalledWith(
    'What is the weather?',
    expect.any(String),
    expect.stringMatching(/^companion:/),
  );
  expect(NativeTasks.completeTurn).toHaveBeenCalledWith(
    String(turn),
    'It is sunny.',
  );
  expect(NativeTasks.acceptVoiceReply).toHaveBeenCalledWith(
    'voice-1',
    'It is sunny.',
  );
});

test('starts a spoken timer without screen sharing', async () => {
  model
    .mockResolvedValueOnce('[{"tool":"set_timer","seconds":1800}]')
    .mockResolvedValueOnce(
      '[{"tool":"finish","message":"Your 30-minute timer is running."}]',
    );

  await voiceTurn({
    id: 'voice-2',
    transcript: 'Wake me up in thirty minutes.',
  });

  expect(NativeTasks.startTimer).toHaveBeenCalledWith(1800, null);
  expect(JSON.stringify(model.mock.calls[1][1])).toContain('t-abcdef');
  expect(NativeTasks.acceptVoiceReply).toHaveBeenCalledWith(
    'voice-2',
    'Your 30-minute timer is running.',
  );
});

test('adds a spoken reminder to Google Tasks without screen sharing', async () => {
  model
    .mockResolvedValueOnce(
      '[{"tool":"add_task","title":"Call mom","date":"2026-12-07","time":"17:00"}]',
    )
    .mockResolvedValueOnce(
      '[{"tool":"finish","message":"I will remind you at 5."}]',
    );

  await voiceTurn({
    id: 'voice-reminder',
    transcript: 'Remind me to call mom at 5 tomorrow.',
  });

  expect(NativeTasks.addGoogleTask).toHaveBeenCalledWith(
    'Call mom',
    null,
    '2026-12-07',
    '17:00',
  );
  expect(JSON.stringify(model.mock.calls[1][1])).toContain('jqlQa9rGhNLD87b0');
});

test('records a failed turn while signed out', async () => {
  jest
    .mocked(NativeTasks.readSettings)
    .mockResolvedValue(
      JSON.stringify({ pairingCode: '', shareHistory: false }),
    );

  await voiceTurn({ id: 'voice-3', transcript: 'Hello' });

  expect(model).not.toHaveBeenCalled();
  expect(NativeTasks.failTurn).toHaveBeenCalledWith(
    String(turn),
    'Sign in with ChatGPT in Android Agent.',
  );
  expect(NativeTasks.finishVoiceTurn).toHaveBeenCalledWith(
    'voice-3',
    'Sign in with ChatGPT in Android Agent.',
    true,
  );
});

test('does not save a successful reply after the native voice request ends', async () => {
  model.mockResolvedValue('[{"tool":"finish","message":"Too late."}]');
  jest.mocked(NativeTasks.acceptVoiceReply).mockResolvedValueOnce('false');

  await voiceTurn({ id: 'expired-native', transcript: 'Hello' });

  expect(NativeTasks.completeTurn).not.toHaveBeenCalled();
  expect(NativeTasks.failTurn).toHaveBeenCalledWith(
    String(turn),
    expect.stringContaining('ran out of time'),
  );
});

test('uses the original voice deadline before calling inference', async () => {
  await voiceTurn({
    id: 'expired-before-js',
    transcript: 'Hello',
    deadline: Date.now() - 1,
  });

  expect(model).not.toHaveBeenCalled();
  expect(NativeTasks.acceptVoiceReply).not.toHaveBeenCalled();
  expect(NativeTasks.failTurn).toHaveBeenCalledWith(
    String(turn),
    expect.stringContaining('ran out of time'),
  );
});

test('answers on the ChatGPT account signed in on the phone', async () => {
  jest.mocked(NativeTasks.readSettings).mockResolvedValue(
    JSON.stringify({
      pairingCode: '',
      session: { id: 'user-1', contextWindow: null, chatgpt: true },
      shareHistory: false,
    }),
  );
  jest.mocked(NativeTasks.chatgptRespond).mockResolvedValue(
    JSON.stringify({
      text: '[{"tool":"finish","message":"Hi there."}]',
      inputTokens: null,
    }),
  );

  await voiceTurn({ id: 'voice-6', transcript: 'Hello' });

  expect(model).not.toHaveBeenCalled();
  expect(NativeTasks.chatgptRespond).toHaveBeenCalledWith(
    'user-1',
    expect.any(String),
    // Voice prompts carry the local time too.
    expect.stringMatching(/"content":"Hello\\n\\nLocal time: \w+day \d{4}-/),
    false,
  );
  expect(NativeTasks.acceptVoiceReply).toHaveBeenCalledWith(
    'voice-6',
    'Hi there.',
  );
});

test('ignores a repeated delivery of the same transcript', async () => {
  model.mockResolvedValue('[{"tool":"finish","message":"Hi."}]');

  await voiceTurn({ id: 'voice-4', transcript: 'Hello' });
  await voiceTurn({ id: 'voice-4', transcript: 'Hello' });

  expect(NativeTasks.startTurn).toHaveBeenCalledTimes(1);
  expect(NativeTasks.acceptVoiceReply).toHaveBeenCalledTimes(1);
});

test('reports busy without starting a turn while another prompt runs', async () => {
  let release!: () => void;
  const typed = exclusive(
    () => new Promise<void>(resolve => (release = resolve)),
  );

  await voiceTurn({ id: 'voice-5', transcript: 'Hello' });
  release();
  await typed;

  expect(NativeTasks.startTurn).not.toHaveBeenCalled();
  expect(NativeTasks.finishVoiceTurn).toHaveBeenCalledWith(
    'voice-5',
    expect.stringContaining('finishing another prompt'),
    true,
  );
});

test('reads the app the user asked from under the screen grant', async () => {
  jest.mocked(NativeTasks.observeUi).mockResolvedValue(
    JSON.stringify({
      id: 'video',
      elements: [
        {
          path: [0],
          label: 'FAV TRACKS: TOGETHER',
          description: null,
          resourceId: null,
          className: null,
          clickable: false,
          editable: false,
        },
      ],
    }),
  );
  model
    .mockResolvedValueOnce('[{"tool":"observe_ui"}]')
    .mockResolvedValueOnce('[{"tool":"set_timer","seconds":60}]')
    .mockResolvedValueOnce('[{"tool":"finish","message":"Together."}]');

  await voiceTurn({
    id: 'voice-7',
    transcript: 'What is the first favourite track?',
    screen: { grant: 'grant-1', source: 'com.example.video' },
  });

  expect(NativeTasks.startUi).toHaveBeenCalledWith(
    'com.example.video',
    'grant-1',
    true,
    null,
  );
  expect(JSON.stringify(model.mock.calls[1][1])).toContain('FAV TRACKS');
  expect(NativeTasks.startTimer).toHaveBeenCalledWith(60, null);
  expect(NativeTasks.submit).not.toHaveBeenCalled();
  expect(NativeTasks.stopUi).toHaveBeenCalledTimes(1);
  expect(NativeTasks.acceptVoiceReply).toHaveBeenCalledWith(
    'voice-7',
    'Together.',
  );
});
