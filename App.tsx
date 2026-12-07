import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { appLabels, phaseLabels, stepLabel, tasks } from './src/tasks';
import type { AppTarget, Task, TaskRequest } from './src/tasks';
import { fallbackContextTokens, runAgent } from './src/agent';
import { agentTools } from './src/agentTools';
import { chatgpt } from './src/chatgpt';
import type { Account, Connection } from './src/chatgpt';
import { companion, companionAvailable } from './src/companion';
import { conversation } from './src/conversation';
import type { GoogleApp, Memory } from './src/agent';
import { googleAccount } from './src/google';
import { memories } from './src/memories';
import type {
  Completed,
  Outcome,
  SessionSummary,
  Turn,
} from './src/conversation';
import {
  ask,
  compactor,
  connectedModel,
  dreamer,
  dreamNow,
  exclusive,
  prompts,
  recoverChatGPTConnection,
  requestPrefix,
} from './src/prompts';
import {
  counted,
  dayKey,
  dividerLabel,
  fullDay,
  groupBySession,
  monthLabel,
  monthWeeks,
  rankSessions,
  sessionName,
  sessionTime,
  sessionsOn,
  sessionsPerDay,
  startsSession,
} from './src/sessionBrowser';
import { snippet } from './src/sessions';
import { emptySettings, settings } from './src/settings';
import NativeTasks from './src/native/NativeTasks';
import type { Settings } from './src/settings';

const historyPage = 20;
const pairingCodeLength = 32;
const promptLimit = 2_000;

export default function App() {
  const screenSharingSupported =
    Platform.OS === 'android' && Number(Platform.Version) >= 34;
  const [view, setView] = useState<'chat' | 'settings' | 'sessions'>('chat');
  const [task, setTask] = useState<Task | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(prompts.busy);
  const [status, setStatus] = useState('');
  const [config, setConfig] = useState<Settings>(emptySettings);
  const { pairingCode, session } = config;
  const connected = session !== undefined;
  const direct = session?.chatgpt;
  const [account, setAccount] = useState<Account | null>(null);
  const [speechModel, setSpeechModel] = useState<string | null>(null);
  const [speechError, setSpeechError] = useState('');
  const [signingIn, setSigningIn] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [screenSharing, setScreenSharing] = useState(false);
  // Whether the accessibility service other-app actions need is on; null until read.
  const [appControl, setAppControl] = useState<boolean | null>(null);
  const [toolMode, setToolMode] = useState(false);
  const [dreamStatus, setDreamStatus] = useState('');
  const [answer, setAnswer] = useState('');
  const [history, setHistory] = useState<Turn[]>([]);
  // Titles of the sessions on screen, read again when the idle pass may have named them.
  const [titles, setTitles] = useState(new Map<string, string>());
  const [namingPasses, setNamingPasses] = useState(0);
  const [olderPage, setOlderPage] = useState<boolean | null>(null);
  const earlier = olderPage ?? history.length >= historyPage;
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const shownSessions = history
    .filter(startsSession)
    .map(turn => turn.id)
    .join(' ');
  const [showCode, setShowCode] = useState(false);
  const [focused, setFocused] = useState<'prompt' | 'code' | null>(null);
  const revision = useRef(0);
  const historyRead = useRef(0);
  const list = useRef<React.ComponentRef<typeof ScrollView>>(null);
  // Keeps the scroll position when earlier messages load above the current ones.
  const holdScroll = useRef(false);
  const states = Object.values(task?.states ?? {});
  const running = states.some(
    ({ phase }) => phase === 'QUEUED' || phase === 'RUNNING',
  );
  const paused = states.some(({ phase }) => phase === 'PAUSED');
  const settled = states.every(({ phase }) =>
    ['SUCCEEDED', 'ISSUED', 'SKIPPED'].includes(phase),
  );
  const busy = loading || pending || running || paused;

  function updateTask(snapshot: Task | null) {
    setTask(snapshot);
    if (!snapshot) return;
    setHistory(current =>
      current.map(turn =>
        turn.tasks.some(linked => linked.request.id === snapshot.request.id)
          ? {
              ...turn,
              tasks: turn.tasks.map(linked =>
                linked.request.id === snapshot.request.id ? snapshot : linked,
              ),
            }
          : turn,
      ),
    );
  }

  // Reads the newest page, or the page before `before`, and merges it with loaded turns.
  async function loadHistory(before: string | null = null) {
    const read = before === null ? ++historyRead.current : historyRead.current;
    const page = await conversation.read(historyPage, before);
    if (before === null && read !== historyRead.current) return;
    if (before !== null) {
      setOlderPage(page.length === historyPage);
    }
    setHistory(current => {
      if (before !== null) {
        const ids = new Set(current.map(turn => turn.id));
        return [...current, ...page.filter(turn => !ids.has(turn.id))];
      }
      const oldest = page.at(-1)?.id;
      return [
        ...page,
        ...current.filter(
          turn => oldest !== undefined && BigInt(turn.id) < BigInt(oldest),
        ),
      ];
    });
  }

  useEffect(() => {
    let active = true;
    async function refreshAccount() {
      const { session: saved } = await settings.read();
      const accountStatus = await chatgpt.status();
      if (!active) return;
      setAccount(accountStatus);
      if (
        saved?.chatgpt &&
        (!accountStatus?.signedIn || accountStatus.account !== saved.id)
      ) {
        await recoverChatGPTConnection(saved.id);
      }
    }
    const refreshSignIn = () => refreshAccount().catch(() => {});
    // Read again on return, since the user may have just changed it in Android settings.
    const refreshAppControl = () =>
      tasks.isAppControlOn().then(
        on => active && setAppControl(on),
        () => active && setAppControl(null),
      );
    NativeTasks.speechModelStatus()
      .then(saved => active && setSpeechModel(saved))
      .catch(() => {});
    NativeTasks.screenSharing()
      .then(saved => active && setScreenSharing(saved === 'true'))
      .catch(() => {});
    const unsubscribeSettings = settings.subscribe(setConfig);
    settings
      .read()
      .then(saved => active && setConfig(saved))
      .catch(() => {});
    refreshSignIn();
    refreshAppControl();
    const appState = AppState.addEventListener('change', state => {
      if (state !== 'active') return;
      refreshSignIn();
      refreshAppControl();
    });
    loadHistory().catch(
      () => active && setStatus('Could not load the conversation.'),
    );
    // Typed and voice prompts share one runtime, so either can finish while this screen is open.
    const unsubscribe = prompts.subscribe(() => {
      if (!active) return;
      setPending(prompts.busy);
      loadHistory().catch(() => {});
      if (prompts.busy) return;
      refreshSignIn();
      tasks
        .read()
        .then(snapshot => active && updateTask(snapshot))
        .catch(() => {});
    });
    return () => {
      active = false;
      appState.remove();
      unsubscribe();
      unsubscribeSettings();
    };
  }, []);

  useEffect(() => {
    if (view === 'chat') return;
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        showChat();
        return true;
      },
    );
    return () => subscription.remove();
  }, [view]);

  useEffect(() => {
    let active = true;
    conversation.titles(shownSessions.split(' ').filter(Boolean)).then(
      found => active && setTitles(found),
      () => {},
    );
    return () => {
      active = false;
    };
  }, [shownSessions, namingPasses]);

  useEffect(() => {
    let active = true;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function refresh() {
      clearTimeout(timer);
      if (!active || reading) return;
      reading = true;
      const version = revision.current;
      try {
        const snapshot = await tasks.read();
        if (active && !prompts.busy && revision.current === version) {
          updateTask(snapshot);
        }
      } catch (error) {
        if (active && revision.current === version) {
          setStatus(
            error instanceof Error
              ? error.message
              : 'Could not read task status.',
          );
        }
      }
      reading = false;
      if (active) setLoading(false);
      if (active && running && AppState.currentState === 'active') {
        timer = setTimeout(refresh, 300);
      }
    }

    refresh();
    const subscription = AppState.addEventListener('change', state => {
      clearTimeout(timer);
      if (state === 'active') refresh();
    });
    return () => {
      active = false;
      clearTimeout(timer);
      subscription.remove();
    };
  }, [running]);

  // While connected, idle and in the foreground, compaction may run as background model work. Any
  // change here or a new submission stops it.
  const sessionId = session?.id;
  const contextWindow = session?.contextWindow ?? null;
  useEffect(() => {
    if (!sessionId || pending) return;
    const live = { id: sessionId, contextWindow, chatgpt: direct };
    const compactWhenIdle = () =>
      compactor.start(async signal => {
        const { budget } = await requestPrefix(contextWindow);
        const model = connectedModel(pairingCode, live, undefined, signal);
        return conversation.compactIdle(
          async (...input) => {
            try {
              return await model(...input);
            } catch (error) {
              if (direct) await recoverChatGPTConnection(sessionId);
              throw error;
            }
          },
          budget,
          signal,
        );
      });
    if (AppState.currentState === 'active') compactWhenIdle();
    const subscription = AppState.addEventListener('change', state =>
      state === 'active' ? compactWhenIdle() : compactor.stop(),
    );
    return () => {
      subscription.remove();
      compactor.stop();
    };
  }, [sessionId, direct, contextWindow, pending, pairingCode]);

  // While connected, idle and in the foreground, the agent dreams over new turns to update its memories.
  useEffect(() => {
    if (!sessionId || pending) return;
    const dreamWhenIdle = () =>
      dreamer.start(signal =>
        dreamNow(signal, true).finally(() => setNamingPasses(pass => pass + 1)),
      );
    if (AppState.currentState === 'active') dreamWhenIdle();
    const subscription = AppState.addEventListener('change', state =>
      state === 'active' ? dreamWhenIdle() : dreamer.stop(),
    );
    return () => {
      subscription.remove();
      dreamer.stop();
    };
  }, [sessionId, pending]);

  function dreamFromSettings() {
    setDreamStatus('Dreaming…');
    exclusive(() => dreamNow(new AbortController().signal))
      ?.then(
        counts =>
          setDreamStatus(
            counts
              ? `Learned ${counts.added}, updated ${counts.updated}, forgot ${counts.forgotten}.`
              : 'Nothing new to dream about.',
          ),
        error =>
          setDreamStatus(error instanceof Error ? error.message : 'Try again.'),
      )
      .finally(() => setNamingPasses(pass => pass + 1));
  }

  function handle(operation: () => Promise<Task | null | void>) {
    if (prompts.busy) return;
    revision.current++;
    setStatus('');
    exclusive(operation)?.then(
      snapshot => {
        if (snapshot) updateTask(snapshot);
      },
      error =>
        setStatus(
          error instanceof Error
            ? error.message
            : 'Could not complete the request.',
        ),
    );
  }

  // Checks the companion first and starts its ChatGPT sign-in only when it isn't signed in yet.
  function connectCompanion() {
    return handle(async () => {
      compactor.report(undefined);
      setAnswer('');
      await settings.save({ pairingCode });
      const bridge = companion(pairingCode.trim());
      const checked = await bridge.check();
      const connection =
        checked.ready || checked.signingIn || checked.error
          ? checked
          : await bridge.signIn();
      if (connection.error) throw new Error(connection.error);
      if (connection.ready && connection.sessionId) {
        await settings.save({
          pairingCode,
          session: {
            id: connection.sessionId,
            contextWindow: connection.contextWindow ?? null,
          },
        });
      }
      setAnswer(
        connection.ready
          ? connection.sessionId
            ? connection.contextWindow
              ? ''
              : unknownWindow('The companion')
            : 'The companion on your computer is out of date. Update and restart it, then tap Connect again.'
          : connection.signingIn
          ? 'Finish signing in to ChatGPT in the browser on your computer, then tap Connect again.'
          : 'Sign-in did not start. Check the companion on your computer, then tap Connect again.',
      );
    });
  }

  async function downloadSpeechModel() {
    setSpeechError('');
    setSpeechModel('downloading');
    try {
      await NativeTasks.installSpeechModel();
      setSpeechModel('ready');
    } catch (error) {
      setSpeechError(
        error instanceof Error ? error.message : 'Download failed. Try again.',
      );
      setSpeechModel('missing');
    }
  }

  function signInWithChatGPT() {
    return handle(async () => {
      compactor.report(undefined);
      setAnswer('');
      await settings.disconnect();
      let connection: Connection;
      setSigningIn(true);
      try {
        connection = await (account?.signedIn
          ? chatgpt.connect()
          : chatgpt.signIn());
      } finally {
        setSigningIn(false);
        setAccount(await chatgpt.status().catch(() => null));
      }
      await settings.save({
        ...(await settings.read()),
        session: {
          id: connection.account,
          contextWindow: connection.contextWindow,
          chatgpt: true,
        },
      });
      if (!connection.contextWindow) setAnswer(unknownWindow('ChatGPT'));
    });
  }

  function signOut() {
    return handle(async () => {
      compactor.stop();
      compactor.report(undefined);
      setAnswer('');
      await settings.disconnect();
      const confirmed = await chatgpt.signOut();
      setAccount(await chatgpt.status().catch(() => null));
      setAnswer(
        confirmed
          ? 'Signed out of ChatGPT.'
          : 'Signed out on this phone, but ChatGPT did not confirm the disconnection. Disconnect Android Agent in ChatGPT Settings.',
      );
    });
  }

  function disconnect() {
    compactor.stop();
    compactor.report(undefined);
    setAnswer('');
    return handle(() => settings.disconnect());
  }

  function toggleScreenSharing() {
    // Turning it off also works mid-request and ends any open app session.
    NativeTasks.setScreenSharing(!screenSharing).then(
      () => setScreenSharing(!screenSharing),
      () => setStatus('Could not change Use other apps.'),
    );
  }

  // Sends `text`, or the composer's message when no text is given. A failed reply puts the
  // message back in the composer.
  function askAgent(text = prompt) {
    const message = text.trim();
    Keyboard.dismiss();
    setAnswer('');
    setPrompt('');
    return handle(async () => {
      try {
        const grant = await NativeTasks.beginTypedScreenAccess();
        try {
          if (toolMode) {
            setAnswer(
              await runAgent(
                '',
                message,
                agentTools(grant),
                grant ? { grant } : false,
              ),
            );
            setPrompt(message);
            return tasks.read();
          }
          const { outcome } = await ask(
            message,
            grant ? { grant } : false,
            agentTools(grant),
          );
          if ('failure' in outcome) setPrompt(message);
        } finally {
          if (grant) await NativeTasks.endTypedScreenAccess(grant);
        }
      } catch (error) {
        setPrompt(message);
        throw error;
      }
      return tasks.read();
    });
  }

  async function showEarlier() {
    setLoadingEarlier(true);
    holdScroll.current = true;
    try {
      await loadHistory(history[history.length - 1].id);
    } catch {
      setStatus('Could not load earlier messages.');
    } finally {
      setLoadingEarlier(false);
    }
  }

  // Connection messages belong to Settings; the chat starts without them.
  function showChat() {
    setAnswer('');
    setView('chat');
  }

  const linkedToTurn = history.some(turn =>
    turn.tasks.some(linked => linked.request.id === task?.request.id),
  );
  const unlinkedTask = task && !linkedToTurn && !settled;
  const turns = [...history].reverse();
  const canSend = connected && !busy && !!prompt.trim();
  const unsaved = prompts.unsaved;
  const connectionText = !connected
    ? 'Not connected'
    : direct
    ? 'ChatGPT'
    : 'Companion';
  const waitHint = loading
    ? 'Checking for a running task…'
    : paused
    ? 'A task needs you. Continue or cancel it above.'
    : running
    ? 'A task is still running.'
    : null;
  const feedback = (
    <>
      {!!status && (
        <Text accessibilityLiveRegion="polite" style={styles.error}>
          {status}
        </Text>
      )}
      {!!answer && (
        <Text accessibilityLiveRegion="polite" style={styles.status}>
          {answer}
        </Text>
      )}
    </>
  );
  const signInButton = signingIn ? (
    <Button
      label="Cancel sign-in"
      variant="secondary"
      onPress={() => chatgpt.cancelSignIn().catch(() => {})}
    />
  ) : (
    <Button
      label={
        account?.signedIn ? 'Continue with ChatGPT' : 'Sign in with ChatGPT'
      }
      disabled={busy}
      onPress={signInWithChatGPT}
    />
  );
  // Continue and cancel controls for the latest task, shown on the card that owns it.
  const taskControls = task && (paused || running) && !task.cancelled && (
    <View style={styles.row}>
      {paused && (
        <SmallButton
          label="Continue task"
          primary
          disabled={pending}
          onPress={() => handle(() => tasks.resume(task.request.id))}
        />
      )}
      <SmallButton
        label="Cancel remaining steps"
        disabled={pending}
        onPress={() => handle(() => tasks.cancel(task.request.id))}
      />
    </View>
  );

  if (view === 'sessions')
    return (
      <SessionBrowser
        onBack={showChat}
        revision={`${namingPasses} ${
          history.find(turn => turn.status === 'COMPLETED')?.id
        }`}
      />
    );

  if (view === 'settings')
    return (
      <Screen>
        <View style={styles.header}>
          <IconButton icon="←" label="Back to chat" onPress={showChat} />
          <Text accessibilityRole="header" style={styles.title}>
            Settings
          </Text>
        </View>
        <ScrollView
          contentContainerStyle={styles.settings}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.panel}>
            <Text accessibilityRole="header" style={styles.sectionTitle}>
              ChatGPT
            </Text>
            {connected ? (
              <>
                <View style={styles.row}>
                  <View style={styles.connectedDot} />
                  <Text style={[styles.label, styles.grow]}>
                    {direct
                      ? `Signed in as ${
                          account?.email ?? 'your ChatGPT account'
                        }.`
                      : 'Connected through the companion.'}
                  </Text>
                </View>
                <Button
                  label={history.length ? 'Back to chat' : 'Start chatting'}
                  onPress={showChat}
                />
                {direct ? (
                  <TextButton
                    label="Sign out of ChatGPT"
                    muted
                    disabled={busy}
                    onPress={signOut}
                  />
                ) : (
                  <TextButton
                    label="Disconnect"
                    muted
                    disabled={busy}
                    onPress={disconnect}
                  />
                )}
              </>
            ) : (
              <>
                <Text style={styles.body}>
                  {account
                    ? `${account.signedIn ? 'Signed in' : 'Sign in again'} as ${
                        account.email ?? 'your ChatGPT account'
                      }.`
                    : 'The agent uses your ChatGPT plan. Sign in once on this phone.'}
                </Text>
                {signInButton}
                {account?.signedIn && !signingIn && (
                  <TextButton
                    label="Sign out of ChatGPT"
                    muted
                    disabled={busy}
                    onPress={signOut}
                  />
                )}
              </>
            )}
            {feedback}
          </View>

          <MemoryPanel />

          <GooglePanel />

          {companionAvailable && !connected && (
            <View style={styles.panel}>
              <Text accessibilityRole="header" style={styles.sectionTitle}>
                Companion
              </Text>
              <Text style={styles.body}>
                Debug builds can also use the companion on your computer. Enter
                the pairing code it shows. The first time, Connect opens ChatGPT
                sign-in on your computer.
              </Text>
              <View>
                <View style={styles.row}>
                  <TextInput
                    accessibilityLabel="Companion pairing code"
                    accessibilityHint={`Shown on the companion computer. ${pairingCode.length} of ${pairingCodeLength} characters.`}
                    placeholder="Pairing code"
                    placeholderTextColor={colors.muted}
                    cursorColor={colors.accent}
                    selectionColor={colors.selection}
                    onFocus={() => setFocused('code')}
                    onBlur={() => setFocused(null)}
                    style={[
                      styles.input,
                      styles.grow,
                      !!pairingCode && styles.code,
                      focused === 'code' && styles.focused,
                      busy && styles.disabled,
                    ]}
                    autoCapitalize="none"
                    autoCorrect={false}
                    secureTextEntry={!showCode}
                    autoComplete="off"
                    importantForAutofill="no"
                    maxLength={pairingCodeLength}
                    editable={!busy}
                    value={pairingCode}
                    onChangeText={value => {
                      compactor.stop();
                      compactor.report(undefined);
                      setAnswer('');
                      settings
                        .save({ pairingCode: value.replace(/\s/g, '') })
                        .catch(() => {});
                    }}
                  />
                  <TextButton
                    label={showCode ? 'Hide' : 'Show'}
                    accessibilityLabel={
                      showCode ? 'Hide pairing code' : 'Show pairing code'
                    }
                    onPress={() => setShowCode(value => !value)}
                  />
                </View>
                <Text
                  importantForAccessibility="no"
                  style={[styles.hint, styles.counter]}
                >
                  {`${pairingCode.length}/${pairingCodeLength} characters`}
                </Text>
              </View>
              <Button
                label="Connect"
                variant="secondary"
                disabled={busy || pairingCode.length !== pairingCodeLength}
                busy={pending && !signingIn}
                onPress={connectCompanion}
              />
            </View>
          )}

          <View style={styles.panel}>
            <Text accessibilityRole="header" style={styles.sectionTitle}>
              Other apps
            </Text>
            {screenSharingSupported ? (
              <>
                <Toggle
                  label="Use other apps"
                  hint={
                    screenSharing
                      ? 'Typed and spoken prompts can open apps, act in them, and send their visible text and screenshots to ChatGPT. The agent keeps up to 24 screenshots on this phone for later prompts and deletes them when you turn this off or sign out.'
                      : 'Off. The agent can set timers but cannot read or act in other apps.'
                  }
                  checked={screenSharing}
                  disabled={false}
                  onPress={toggleScreenSharing}
                />
                {appControl !== null && (
                  <View style={styles.row}>
                    <View
                      style={[
                        styles.connectedDot,
                        !appControl && styles.offlineDot,
                      ]}
                    />
                    <Text style={[styles.body, styles.grow]}>
                      {appControl
                        ? 'Accessibility service is on.'
                        : 'Accessibility service is off. Turn on Android Agent window verification once in Android settings.'}
                    </Text>
                  </View>
                )}
                <Button
                  label="Open accessibility settings"
                  variant="secondary"
                  disabled={busy}
                  onPress={() => handle(tasks.openAccessibilitySettings)}
                />
              </>
            ) : (
              <Text style={styles.body}>
                Using other apps needs Android 14 or later.
              </Text>
            )}
          </View>

          {speechModel !== null && (
            <View style={styles.panel}>
              <Text accessibilityRole="header" style={styles.sectionTitle}>
                Voice
              </Text>
              <Text style={styles.body}>
                {speechModel === 'ready'
                  ? 'Offline speech recognition is ready.'
                  : 'Download 487 MB once to use voice recognition offline. Setup needs 1.2 GB of free space.'}
              </Text>
              {speechModel !== 'ready' && (
                <Button
                  label={
                    speechModel === 'downloading'
                      ? 'Downloading and verifying…'
                      : 'Download offline speech'
                  }
                  variant="secondary"
                  disabled={speechModel === 'downloading'}
                  busy={speechModel === 'downloading'}
                  onPress={downloadSpeechModel}
                />
              )}
              {!!speechError && <Text style={styles.error}>{speechError}</Text>}
            </View>
          )}

          {__DEV__ && (
            <View style={styles.panel}>
              <Text accessibilityRole="header" style={styles.sectionTitle}>
                Developer
              </Text>
              <Toggle
                label="Tool-call mode"
                hint="Send a JSON list of tool calls instead of a message. Runs without the model or a saved turn."
                checked={toolMode}
                disabled={busy}
                onPress={() => setToolMode(value => !value)}
              />
              <Button
                label="Dream now"
                variant="secondary"
                disabled={busy || !connected}
                onPress={dreamFromSettings}
              />
              {!!dreamStatus && <Text style={styles.body}>{dreamStatus}</Text>}
            </View>
          )}
        </ScrollView>
      </Screen>
    );

  return (
    <Screen>
      <View style={styles.header}>
        <View style={styles.grow}>
          <Text accessibilityRole="header" style={styles.title}>
            Android Agent
          </Text>
          <View style={styles.row}>
            <View
              style={[styles.connectedDot, !connected && styles.offlineDot]}
            />
            <Text style={styles.hint}>
              {toolMode ? `${connectionText} · Tool calls` : connectionText}
            </Text>
          </View>
        </View>
        <TextButton
          label="Sessions"
          muted
          onPress={() => {
            setAnswer('');
            setView('sessions');
          }}
        />
        <TextButton
          label="Settings"
          muted
          onPress={() => {
            setAnswer('');
            setView('settings');
          }}
        />
      </View>

      <ScrollView
        ref={list}
        style={styles.grow}
        contentContainerStyle={[
          styles.messages,
          turns.length === 0 && styles.emptyMessages,
        ]}
        keyboardShouldPersistTaps="handled"
        onContentSizeChange={() => {
          if (holdScroll.current) holdScroll.current = false;
          else list.current?.scrollToEnd({ animated: false });
        }}
      >
        {earlier && turns.length > 0 && (
          <View style={styles.center}>
            <TextButton
              label={loadingEarlier ? 'Loading…' : 'Show earlier'}
              accessibilityLabel="Show earlier"
              disabled={loadingEarlier}
              busy={loadingEarlier}
              onPress={showEarlier}
            />
          </View>
        )}
        {turns.length === 0 && !loading && (
          <View style={styles.empty}>
            <Text style={styles.emptyTitle}>
              {connected ? 'How can I help?' : 'Sign in to get started'}
            </Text>
            <Text style={[styles.body, styles.centerText]}>
              {connected
                ? 'I can set timers, and open and use other apps when you allow it.'
                : 'I use your ChatGPT plan to answer, set timers, and open and use other apps when you allow it.'}
            </Text>
            {connected ? (
              <View style={styles.suggestions}>
                {suggestions.map(suggestion => (
                  <Pressable
                    key={suggestion}
                    accessibilityRole="button"
                    accessibilityHint="Sends this message."
                    android_ripple={ripple}
                    disabled={busy}
                    onPress={() => askAgent(suggestion)}
                    style={styles.suggestion}
                  >
                    <Text style={styles.suggestionText}>{suggestion}</Text>
                  </Pressable>
                ))}
              </View>
            ) : (
              <View style={styles.stretch}>{signInButton}</View>
            )}
          </View>
        )}
        {turns.map(turn => (
          <React.Fragment key={turn.id}>
            {startsSession(turn) && (
              <View style={styles.divider}>
                <View style={styles.rule} />
                <Text
                  accessibilityRole="header"
                  style={[styles.hint, styles.dividerText]}
                >
                  {dividerLabel(turn.startedAt, titles.get(turn.id))}
                </Text>
                <View style={styles.rule} />
              </View>
            )}
            <View style={styles.exchange}>
              <View
                accessible
                accessibilityLabel={`You: ${turn.prompt}`}
                style={styles.userBubble}
              >
                <Text selectable style={styles.userText}>
                  {turn.prompt}
                </Text>
              </View>
              <Reply
                turn={turn}
                pendingSave={
                  unsaved?.id === turn.id ? unsaved.outcome : undefined
                }
                live={turn === history[0]}
              />
              {turn === history[0] &&
                turn.status === 'FAILED' &&
                connected &&
                prompt === turn.prompt && (
                  <Text accessibilityLiveRegion="polite" style={styles.hint}>
                    Your message is back in the box below.
                  </Text>
                )}
              {turn.tasks.map(linked => {
                const latest = task?.request.id === linked.request.id;
                return (
                  <TaskCard
                    key={linked.request.id}
                    live={turn === history[0] && turn.status === 'RUNNING'}
                    task={latest && task ? task : linked}
                  >
                    {latest && taskControls}
                  </TaskCard>
                );
              })}
            </View>
          </React.Fragment>
        ))}
        {unlinkedTask && (
          <View style={styles.card}>
            <Text accessibilityRole="header" style={styles.label}>
              {paused
                ? 'Task needs you'
                : running
                ? 'Task in progress'
                : "Last task didn't finish"}
            </Text>
            <TaskSteps task={task} live />
            {taskControls}
          </View>
        )}
      </ScrollView>

      <View style={styles.dock}>
        {waitHint && <Text style={styles.hint}>{waitHint}</Text>}
        {feedback}
        {connected ? (
          <View
            style={[
              styles.composer,
              focused === 'prompt' &&
                !(screenSharing && appControl === false) &&
                styles.focused,
            ]}
          >
            {screenSharing && appControl === false && (
              <View style={styles.notice}>
                <Text
                  accessibilityLiveRegion="polite"
                  style={[styles.warning, styles.grow]}
                >
                  The accessibility service is off, so other apps won't work.
                </Text>
                <TextButton
                  label="Turn on"
                  accessibilityLabel="Open accessibility settings"
                  disabled={busy}
                  onPress={() => handle(tasks.openAccessibilitySettings)}
                />
              </View>
            )}
            <TextInput
              accessibilityLabel="Agent prompt"
              placeholder={
                toolMode ? '[{"tool":"observe_ui"}]' : 'Ask the agent'
              }
              placeholderTextColor={colors.muted}
              cursorColor={colors.accent}
              selectionColor={colors.selection}
              onFocus={() => setFocused('prompt')}
              onBlur={() => setFocused(null)}
              style={[styles.promptInput, pending && styles.disabled]}
              multiline
              maxLength={promptLimit}
              editable={!pending}
              value={prompt}
              onChangeText={value => {
                setPrompt(value);
                setStatus('');
              }}
            />
            <View style={styles.composerRow}>
              {screenSharingSupported && (
                <Chip
                  label="Use other apps"
                  hint={
                    screenSharing
                      ? 'On until you turn it off. ChatGPT sees the text and screenshots of apps the agent opens.'
                      : 'Lets the agent open, read and act in other apps.'
                  }
                  checked={screenSharing}
                  warn={appControl === false}
                  onPress={toggleScreenSharing}
                />
              )}
              <View style={styles.grow} />
              {prompt.length > promptLimit * 0.9 && (
                <Text style={styles.hint}>
                  {`${prompt.length}/${promptLimit}`}
                </Text>
              )}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Send"
                accessibilityState={{ disabled: !canSend, busy: pending }}
                android_ripple={primaryRipple}
                disabled={!canSend}
                onPress={() => askAgent()}
                style={[styles.send, !canSend && styles.sendDisabled]}
              >
                {pending ? (
                  <ActivityIndicator color={colors.onAccent} />
                ) : (
                  <Text
                    allowFontScaling={false}
                    style={[
                      styles.sendIcon,
                      !canSend && styles.sendIconDisabled,
                    ]}
                  >
                    ↑
                  </Text>
                )}
              </Pressable>
            </View>
          </View>
        ) : (
          turns.length > 0 && (
            <View style={styles.connectBar}>
              <Text style={[styles.body, styles.grow]}>
                Sign in to keep chatting.
              </Text>
              {signingIn ? (
                <SmallButton
                  label="Cancel sign-in"
                  onPress={() => chatgpt.cancelSignIn().catch(() => {})}
                />
              ) : (
                <SmallButton
                  label={
                    account?.signedIn
                      ? 'Continue with ChatGPT'
                      : 'Sign in with ChatGPT'
                  }
                  primary
                  disabled={busy}
                  onPress={signInWithChatGPT}
                />
              )}
            </View>
          )
        )}
      </View>
    </Screen>
  );
}

function unknownWindow(source: string) {
  return `${source} did not report the model's context window. Saved conversation is budgeted for ${fallbackContextTokens.toLocaleString(
    'en-US',
  )} tokens.`;
}

const suggestions = [
  'Set a timer for 10 minutes',
  'What can you do on this phone?',
];

// Safe-area, status bar and keyboard handling shared by both views.
function Screen({ children }: { children: React.ReactNode }) {
  return (
    <SafeAreaProvider>
      <StatusBar barStyle="light-content" />
      <SafeAreaView style={styles.screen}>
        <KeyboardAvoidingView behavior="padding" style={styles.column}>
          {children}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const ripple = { color: '#FFFFFF22' };
const primaryRipple = { color: '#19220F33' };

// Labels for the Google apps the user can turn on besides Tasks.
const googleAppLabels: Record<GoogleApp, { label: string; hint: string }> = {
  calendar: {
    label: 'Google Calendar',
    hint: 'Read and change your events, answer invitations and find free time.',
  },
  gmail: {
    label: 'Gmail',
    hint: 'Search and read mail, write drafts, label and trash messages. It can’t send mail.',
  },
};

// A YYYY-MM-DD date as a short day, such as 6 Dec.
function formatDay(date: string) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(year, month - 1, day).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
  });
}

// What the agent remembers about the user, each with a button to forget it.
function MemoryPanel() {
  const [saved, setSaved] = useState<Memory[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    memories.list().then(setSaved, () => {});
    return memories.subscribe(setSaved);
  }, []);
  return (
    <View style={styles.panel}>
      <Text accessibilityRole="header" style={styles.sectionTitle}>
        Memories
      </Text>
      <Text style={styles.body}>
        {saved.length
          ? 'The agent gets these with every request, typed or spoken. It also learns from your conversations while Android Agent is idle.'
          : 'Ask the agent to remember something, like “Remember that I take my coffee black”. It also learns from your conversations while Android Agent is idle, and gets its memories with every request.'}
      </Text>
      {saved.map(memory => (
        <View key={memory.id} style={styles.row}>
          <View style={styles.grow}>
            <Text style={styles.label}>{memory.text}</Text>
            {!!memory.learned && (
              <Text style={styles.hint}>
                Learned {formatDay(memory.learned)}
              </Text>
            )}
          </View>
          <TextButton
            label="Forget"
            accessibilityLabel={`Forget ${memory.text}`}
            muted
            onPress={() => {
              setError('');
              memories
                .forget(memory.id)
                .catch(cause =>
                  setError(
                    cause instanceof Error ? cause.message : 'Try again.',
                  ),
                );
            }}
          />
        </View>
      ))}
      {!!error && (
        <Text accessibilityLiveRegion="polite" style={styles.error}>
          {error}
        </Text>
      )}
    </View>
  );
}

// Signs in to the Google account the agent uses for Google Tasks, and turns other Google apps on and off.
function GooglePanel() {
  const [account, setAccount] = useState<string | null>(null);
  const [apps, setApps] = useState<GoogleApp[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    googleAccount.read().then(setAccount, () => {});
    googleAccount.apps().then(setApps, () => {});
  }, []);
  function change(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    action()
      .catch(cause =>
        setError(cause instanceof Error ? cause.message : 'Try again.'),
      )
      .finally(() => setBusy(false));
  }
  return (
    <View style={styles.panel}>
      <Text accessibilityRole="header" style={styles.sectionTitle}>
        Google
      </Text>
      <Text style={styles.body}>
        {account
          ? `Signed in as ${account}. The agent can add, list and complete your Google Tasks, and a task with a time reminds you.`
          : 'Sign in with Google so the agent can add, list and complete your Google Tasks, including reminders.'}
      </Text>
      {account &&
        (Object.keys(googleAppLabels) as GoogleApp[]).map(app => (
          <Toggle
            key={app}
            label={googleAppLabels[app].label}
            hint={googleAppLabels[app].hint}
            checked={apps.includes(app)}
            disabled={busy}
            onPress={() =>
              change(async () => {
                await (apps.includes(app)
                  ? googleAccount.disable(app)
                  : googleAccount.enable(app));
                setApps(await googleAccount.apps());
              })
            }
          />
        ))}
      {account ? (
        <TextButton
          label="Sign out of Google"
          muted
          disabled={busy}
          onPress={() =>
            change(async () => {
              await googleAccount.signOut();
              setAccount(null);
              setApps([]);
            })
          }
        />
      ) : (
        <Button
          label="Sign in with Google"
          busy={busy}
          disabled={busy}
          onPress={() =>
            change(async () => setAccount(await googleAccount.signIn()))
          }
        />
      )}
      {!!error && (
        <Text accessibilityLiveRegion="polite" style={styles.error}>
          {error}
        </Text>
      )}
    </View>
  );
}

const sessionsPage = 20;
const sessionTurnsPage = 20;
const messageResults = 20;
const weekdayInitials = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

// Lists every session newest first, a page at a time. Search ranks sessions by title, first prompt and
// summary, and lists the messages containing every word under their sessions. The calendar shows the
// sessions of one day. Opening a session shows its turns, and back returns to the list as it was. The
// list reads again when `revision` changes, such as after a turn completes or idle naming.
function SessionBrowser({
  onBack,
  revision,
}: {
  onBack: () => void;
  revision: string;
}) {
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [error, setError] = useState('');
  const [shown, setShown] = useState(sessionsPage);
  const [query, setQuery] = useState('');
  const [focused, setFocused] = useState(false);
  const [found, setFound] = useState<Completed[] | null>(null);
  const [searchFailed, setSearchFailed] = useState(false);
  const [searchTries, setSearchTries] = useState(0);
  const [picking, setPicking] = useState(false);
  const [day, setDay] = useState<number | null>(null);
  const [openedId, setOpenedId] = useState<string | null>(null);
  const terms = query.trim();

  useEffect(() => {
    let active = true;
    conversation.allSessions().then(
      read => {
        if (!active) return;
        setSessions(read);
        setError('');
      },
      () => {
        if (!active) return;
        setSessions(current => current ?? []);
        setError('Could not load sessions.');
      },
    );
    return () => {
      active = false;
    };
  }, [revision]);

  // Message search reads the database, so it waits until typing pauses.
  useEffect(() => {
    setFound(null);
    setSearchFailed(false);
    if (!terms) return;
    let active = true;
    const timer = setTimeout(
      () =>
        conversation.search(terms, messageResults).then(
          turns => active && setFound(turns),
          () => active && setSearchFailed(true),
        ),
      300,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [terms, revision, searchTries]);

  useEffect(() => {
    if (openedId === null) return;
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        setOpenedId(null);
        return true;
      },
    );
    return () => subscription.remove();
  }, [openedId]);

  const all = sessions ?? [];
  const opened = all.find(session => session.id === openedId) ?? null;
  const byId = new Map(all.map(session => [session.id, session]));
  const listed = terms
    ? rankSessions(all, terms)
    : day !== null
    ? sessionsOn(all, dayKey(day))
    : all.slice(0, shown);

  return (
    <Screen>
      <View style={styles.header}>
        <IconButton
          icon="←"
          label={opened ? 'Back to sessions' : 'Back to chat'}
          onPress={opened ? () => setOpenedId(null) : onBack}
        />
        <Text
          accessibilityRole="header"
          numberOfLines={1}
          style={[styles.title, styles.grow]}
        >
          {opened ? sessionName(opened) : 'Sessions'}
        </Text>
        {!opened && (
          <TextButton
            label={picking ? 'Hide calendar' : 'Pick a day'}
            muted
            onPress={() => setPicking(value => !value)}
          />
        )}
      </View>
      {opened && <SessionTurns key={opened.id} session={opened} />}
      {/* Stays mounted while a session is open, so back returns to the same scroll position. */}
      <ScrollView
        style={opened && styles.hidden}
        contentContainerStyle={styles.settings}
        keyboardShouldPersistTaps="handled"
      >
        <TextInput
          accessibilityLabel="Search sessions"
          placeholder="Search sessions and messages"
          placeholderTextColor={colors.muted}
          cursorColor={colors.accent}
          selectionColor={colors.selection}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          style={[styles.input, focused && styles.focused]}
          maxLength={200}
          value={query}
          onChangeText={setQuery}
        />
        {picking && (
          <Calendar
            perDay={sessionsPerDay(all)}
            onPick={picked => {
              setDay(picked);
              setQuery('');
              setPicking(false);
            }}
          />
        )}
        {day !== null && !terms && (
          <View style={styles.row}>
            <Text
              accessibilityRole="header"
              style={[styles.label, styles.grow]}
            >
              {fullDay(day)}
            </Text>
            <TextButton label="Show all" muted onPress={() => setDay(null)} />
          </View>
        )}
        {!!terms && (
          <Text accessibilityRole="header" style={styles.cardTitle}>
            Sessions
          </Text>
        )}
        {sessions === null && <ActivityIndicator color={colors.accent} />}
        {!!error && <Text style={styles.error}>{error}</Text>}
        {sessions !== null && !error && !listed.length && (
          <Text style={styles.hint}>
            {terms
              ? 'No session title, summary or first prompt matches.'
              : day !== null
              ? 'No sessions on this day.'
              : 'No sessions yet.'}
          </Text>
        )}
        {listed.map(session => (
          <SessionRow
            key={session.id}
            session={session}
            onPress={() => setOpenedId(session.id)}
          />
        ))}
        {!terms && day === null && all.length > shown && (
          <View style={styles.center}>
            <TextButton
              label="Show earlier"
              onPress={() => setShown(count => count + sessionsPage)}
            />
          </View>
        )}
        {!!terms && (
          <>
            <Text accessibilityRole="header" style={styles.cardTitle}>
              Messages
            </Text>
            {searchFailed ? (
              <View style={styles.row}>
                <Text style={[styles.error, styles.grow]}>
                  Could not search messages.
                </Text>
                <TextButton
                  label="Try again"
                  muted
                  onPress={() => setSearchTries(tries => tries + 1)}
                />
              </View>
            ) : found === null ? (
              <Text style={styles.hint}>Searching messages…</Text>
            ) : !found.length ? (
              <Text style={styles.hint}>
                {`No message contains every word of “${terms}”.`}
              </Text>
            ) : (
              groupBySession(found).map(group => {
                const session = byId.get(group.session);
                return (
                  <Pressable
                    key={group.session}
                    accessibilityRole="button"
                    accessibilityHint="Shows this session's messages."
                    android_ripple={ripple}
                    disabled={!session}
                    onPress={() => session && setOpenedId(session.id)}
                    style={styles.sessionRow}
                  >
                    {session && (
                      <Text style={styles.hint}>
                        {`${sessionTime(session.startedAt)} · ${sessionName(
                          session,
                        )}`}
                      </Text>
                    )}
                    {group.turns.map(turn => (
                      <View key={turn.id}>
                        <Text style={styles.body}>
                          {`You: ${snippet(turn.prompt, turn.promptMatch)}`}
                        </Text>
                        <Text style={styles.hint}>
                          {`Agent: ${snippet(
                            turn.reply ?? '',
                            turn.replyMatch,
                          )}`}
                        </Text>
                      </View>
                    ))}
                  </Pressable>
                );
              })
            )}
          </>
        )}
      </ScrollView>
    </Screen>
  );
}

// A session in the browser: when it started, how many turns it has, its name and its summary.
function SessionRow({
  session,
  onPress,
}: {
  session: SessionSummary;
  onPress: () => void;
}) {
  const name = sessionName(session);
  const when = `${sessionTime(session.startedAt)} · ${counted(
    session.turns,
    'turn',
  )}`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[name, when, session.summary]
        .filter(Boolean)
        .join('. ')}
      accessibilityHint="Shows this session's messages."
      android_ripple={ripple}
      onPress={onPress}
      style={styles.sessionRow}
    >
      <Text style={styles.hint}>{when}</Text>
      <Text numberOfLines={2} style={styles.label}>
        {name}
      </Text>
      {!!session.summary && (
        <Text numberOfLines={3} style={styles.body}>
          {session.summary}
        </Text>
      )}
    </Pressable>
  );
}

// The completed turns of `session`, oldest first, a page at a time.
function SessionTurns({ session }: { session: SessionSummary }) {
  const [turns, setTurns] = useState<Completed[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // The turn the next page starts after, and the session's turn count when asked. Show more asks again
  // from the last loaded turn, which also retries a failed page.
  const [request, setRequest] = useState<{
    after: string | null;
    total: number;
  }>({ after: null, total: session.turns });
  const last = turns.at(-1)?.id ?? null;

  // Reads on from the last loaded turn when a turn completes in the session after its last page.
  useEffect(() => {
    if (!loading && !more && !error && session.turns > request.total)
      setRequest({ after: last, total: session.turns });
  }, [session.turns, request.total, loading, more, error, last]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    conversation
      .sessionTurns(session.id, request.after, sessionTurnsPage)
      .then(
        page => {
          if (!active) return;
          setTurns(current => [...current, ...page]);
          setMore(page.length === sessionTurnsPage);
        },
        () => active && setError('Could not load this session.'),
      )
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [session.id, request]);

  return (
    <ScrollView contentContainerStyle={styles.messages}>
      <View>
        <Text style={styles.hint}>
          {`${sessionTime(session.startedAt)} · ${counted(
            session.turns,
            'turn',
          )}`}
        </Text>
        {!!session.summary && (
          <Text style={styles.body}>{session.summary}</Text>
        )}
      </View>
      {turns.map(turn => (
        <View key={turn.id} style={styles.exchange}>
          <View
            accessible
            accessibilityLabel={`You: ${turn.prompt}`}
            style={styles.userBubble}
          >
            <Text selectable style={styles.userText}>
              {turn.prompt}
            </Text>
          </View>
          <View
            accessible
            accessibilityLabel={`Agent: ${turn.reply ?? ''}`}
            style={styles.agentMessage}
          >
            <Text selectable style={styles.agentText}>
              {turn.reply}
            </Text>
          </View>
        </View>
      ))}
      {loading && !turns.length && <ActivityIndicator color={colors.accent} />}
      {!!error && <Text style={styles.error}>{error}</Text>}
      {(more || (!!error && !loading)) && (
        <View style={styles.center}>
          <TextButton
            label={loading ? 'Loading…' : error ? 'Try again' : 'Show more'}
            accessibilityLabel={error ? 'Try again' : 'Show more'}
            disabled={loading}
            busy={loading}
            onPress={() => setRequest({ after: last, total: session.turns })}
          />
        </View>
      )}
    </ScrollView>
  );
}

// A month grid for picking a day, Monday first, starting at the current month. Days with sessions are
// marked and can be picked, and today is outlined. `perDay` counts sessions by dayKey.
function Calendar({
  perDay,
  onPick,
}: {
  perDay: Map<string, number>;
  onPick: (day: number) => void;
}) {
  const today = dayKey(Date.now());
  const [month, setMonth] = useState(() => {
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() };
  });
  const shift = (by: number) =>
    setMonth(({ year, month: current }) => {
      const first = new Date(year, current + by, 1);
      return { year: first.getFullYear(), month: first.getMonth() };
    });
  return (
    <View style={styles.calendar}>
      <View style={styles.row}>
        <IconButton icon="‹" label="Previous month" onPress={() => shift(-1)} />
        <Text
          accessibilityRole="header"
          style={[styles.label, styles.grow, styles.centerText]}
        >
          {monthLabel(month.year, month.month)}
        </Text>
        <IconButton icon="›" label="Next month" onPress={() => shift(1)} />
      </View>
      <View importantForAccessibility="no-hide-descendants" style={styles.week}>
        {weekdayInitials.map(initial => (
          <Text key={initial} style={[styles.hint, styles.weekday]}>
            {initial}
          </Text>
        ))}
      </View>
      {monthWeeks(month.year, month.month).map((week, row) => (
        <View key={row} style={styles.week}>
          {week.map((day, column) => {
            if (day === null) return <View key={column} style={styles.day} />;
            const date = new Date(month.year, month.month, day);
            const key = dayKey(date);
            const count = perDay.get(key) ?? 0;
            return (
              <Pressable
                key={column}
                accessibilityRole="button"
                accessibilityLabel={`${key === today ? 'Today, ' : ''}${fullDay(
                  date,
                )}, ${counted(count, 'session')}`}
                accessibilityState={{ disabled: !count }}
                android_ripple={{ ...ripple, borderless: true, radius: 22 }}
                disabled={!count}
                onPress={() => onPick(date.getTime())}
                style={[styles.day, key === today && styles.today]}
              >
                <Text style={[styles.dayText, !!count && styles.markedDay]}>
                  {day}
                </Text>
                <View style={[styles.dayDot, !!count && styles.markedDot]} />
              </Pressable>
            );
          })}
        </View>
      ))}
    </View>
  );
}

function Button({
  label,
  onPress,
  disabled = false,
  busy = false,
  variant = 'primary',
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
  variant?: 'primary' | 'secondary';
}) {
  const primary = variant === 'primary';
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, busy }}
      android_ripple={primary ? primaryRipple : ripple}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.button,
        primary ? styles.primary : styles.secondary,
        disabled &&
          !busy &&
          (primary ? styles.primaryDisabled : styles.disabled),
      ]}
    >
      {busy && (
        <ActivityIndicator color={primary ? colors.onAccent : colors.text} />
      )}
      <Text
        style={[
          styles.buttonText,
          primary &&
            (disabled && !busy ? styles.disabledLabel : styles.onAccent),
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function TextButton({
  label,
  accessibilityLabel = label,
  onPress,
  disabled = false,
  busy = false,
  muted = false,
}: {
  label: string;
  accessibilityLabel?: string;
  muted?: boolean;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled, busy }}
      android_ripple={ripple}
      disabled={disabled}
      onPress={onPress}
      style={[styles.textButton, disabled && !busy && styles.disabled]}
    >
      <Text style={[styles.link, muted && styles.mutedLink]}>{label}</Text>
    </Pressable>
  );
}

// A glyph button for the header; `label` is what screen readers announce.
function IconButton({
  icon,
  label,
  onPress,
}: {
  icon: string;
  label: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      android_ripple={{ ...ripple, borderless: true, radius: 24 }}
      onPress={onPress}
      style={styles.textButton}
    >
      <Text allowFontScaling={false} style={styles.icon}>
        {icon}
      </Text>
    </Pressable>
  );
}

// A compact button for cards and bars, where a full-width button would dominate.
function SmallButton({
  label,
  onPress,
  primary = false,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  primary?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      android_ripple={primary ? primaryRipple : ripple}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.small,
        primary ? styles.primary : styles.secondary,
        disabled && (primary ? styles.primaryDisabled : styles.disabled),
      ]}
    >
      <Text style={[styles.smallText, primary && styles.onAccent]}>
        {label}
      </Text>
    </Pressable>
  );
}

// An on/off pill in the composer for a setting that shapes what the next message can do.
function Chip({
  label,
  hint,
  checked,
  warn = false,
  onPress,
}: {
  label: string;
  hint: string;
  checked: boolean;
  warn?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ checked }}
      android_ripple={ripple}
      hitSlop={4}
      onPress={onPress}
      style={[styles.chip, checked && (warn ? styles.chipWarn : styles.chipOn)]}
    >
      <View
        style={[
          styles.chipBox,
          checked && (warn ? styles.chipBoxWarn : styles.chipBoxOn),
        ]}
      >
        {checked && (
          <Text allowFontScaling={false} style={styles.chipCheck}>
            ✓
          </Text>
        )}
      </View>
      <Text
        style={[
          styles.chipText,
          checked && (warn ? styles.chipTextWarn : styles.chipTextOn),
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

// A settings row that takes effect immediately, drawn as an Android switch.
function Toggle({
  label,
  hint,
  checked,
  disabled,
  onPress,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ checked, disabled }}
      android_ripple={ripple}
      disabled={disabled}
      onPress={onPress}
      style={styles.toggle}
    >
      <View style={styles.grow}>
        <Text style={[styles.label, disabled && styles.disabled]}>{label}</Text>
        {hint && (
          <Text style={[styles.hint, disabled && styles.disabled]}>{hint}</Text>
        )}
      </View>
      {/* The native switch ignores pointerEvents, so a wrapper passes its taps to the row. */}
      <View
        pointerEvents="none"
        importantForAccessibility="no-hide-descendants"
      >
        <Switch
          value={checked}
          disabled={disabled}
          trackColor={{ false: colors.control, true: colors.accent }}
          thumbColor={checked ? colors.text : colors.body}
        />
      </View>
    </Pressable>
  );
}

// Shows a turn's reply; `pendingSave`, an outcome not yet saved, replaces the running placeholder.
function Reply({
  turn,
  pendingSave,
  live,
}: {
  turn: Turn;
  pendingSave?: Outcome;
  live: boolean;
}) {
  const waiting = turn.status === 'RUNNING' && !pendingSave;
  const elapsed = useElapsed(waiting);
  const failed =
    (pendingSave && 'failure' in pendingSave) ||
    turn.status === 'FAILED' ||
    turn.status === 'INTERRUPTED';
  const text = !pendingSave
    ? waiting && elapsed >= 5
      ? `Working… ${elapsed}s`
      : turnText(turn)
    : 'reply' in pendingSave
    ? pendingSave.reply
    : pendingSave.failure;
  return (
    <View
      accessible
      accessibilityLabel={`${failed ? "Agent, didn't finish" : 'Agent'}: ${
        waiting ? turnText(turn) : text
      }${pendingSave ? `. ${notSaved}` : ''}`}
      accessibilityLiveRegion={live ? 'polite' : 'none'}
      style={styles.agentMessage}
    >
      {failed && <Text style={styles.stopped}>Didn't finish</Text>}
      <View style={styles.row}>
        {waiting && <ActivityIndicator size="small" color={colors.accent} />}
        <Text
          selectable
          style={[styles.agentText, styles.grow, failed && styles.failedText]}
        >
          {text}
        </Text>
      </View>
      {pendingSave && <Text style={styles.hint}>{notSaved}</Text>}
    </View>
  );
}

const notSaved =
  'Could not save this result. It will be saved again with your next prompt.';

// Shows the phone actions an agent reply took, as a card under that reply.
// `children` holds the controls for the latest task, so they sit on the card they act on.
function TaskCard({
  task,
  live,
  children,
}: {
  task: Task;
  live: boolean;
  children?: React.ReactNode;
}) {
  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>On this phone</Text>
      <TaskSteps task={task} live={live} />
      {children}
    </View>
  );
}

// Seconds since `active` became true, so a long wait without streaming doesn't look frozen.
function useElapsed(active: boolean) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    setSeconds(0);
    if (!active) return;
    const started = Date.now();
    const timer = setInterval(
      () => setSeconds(Math.floor((Date.now() - started) / 1000)),
      1000,
    );
    return () => clearInterval(timer);
  }, [active]);
  return seconds;
}

// Lists a task's steps in words; `live` announces phase changes to screen readers.
function TaskSteps({ task, live = false }: { task: Task; live?: boolean }) {
  return (
    <View style={styles.steps}>
      {task.request.steps.map((step, index) => {
        const { phase, detail, result } = task.states[step.id];
        const evidence =
          result?.type === 'window' && result.active
            ? phase === 'UNKNOWN'
              ? `${appLabels[result.app]} was open when the app restarted`
              : `${appLabels[result.app]} is open`
            : result?.type === 'matches'
            ? result.apps.length === 0
              ? 'No matching app'
              : searchedFor(step.action, result.apps)
            : null;
        return (
          <View key={step.id} style={styles.step}>
            <View style={styles.dotLine}>
              <View style={[styles.stepDot, phaseDots[phase]]} />
            </View>
            <View
              accessible
              accessibilityLiveRegion={
                live && index === task.request.steps.length - 1
                  ? 'polite'
                  : 'none'
              }
              style={styles.grow}
            >
              <Text style={styles.body}>
                {`${stepLabel(task.request, step.id)} · ${phaseLabels[phase]}`}
              </Text>
              {(detail || evidence) && (
                <Text style={styles.hint}>
                  {[detail, evidence].filter(Boolean).join(' · ')}
                </Text>
              )}
            </View>
          </View>
        );
      })}
    </View>
  );
}

// Names the matched apps unless they only repeat the search query.
function searchedFor(
  action: TaskRequest['steps'][number]['action'] | undefined,
  apps: AppTarget[],
) {
  const names = apps.map(app => appLabels[app]).join(', ');
  return action?.type === 'apps.search' && action.query === names
    ? null
    : names;
}

function turnText({ status, reply, detail }: Turn) {
  switch (status) {
    case 'RUNNING':
      return 'Working…';
    case 'COMPLETED':
      return reply;
    case 'FAILED':
      return detail ?? 'The agent stopped.';
    case 'INTERRUPTED':
      return detail ?? 'Interrupted before a reply was saved.';
  }
}

const colors = {
  screen: '#151613',
  panel: '#22251E',
  border: '#3B4133',
  control: '#67725E',
  text: '#FBFAF4',
  body: '#C5C9BD',
  muted: '#A4AB9B',
  accent: '#C9F37B',
  onAccent: '#19220F',
  warning: '#F2C94C',
  error: '#FF9B85',
  selection: '#C9F37B33',
  bubble: '#343A2B',
};

// Filled dots mark settled phases; hollow dots mark work waiting, underway, or sent without confirmation (amber).
const phaseDots = StyleSheet.create({
  QUEUED: { borderColor: colors.muted },
  RUNNING: { borderColor: colors.accent },
  PAUSED: { backgroundColor: colors.warning, borderColor: colors.warning },
  SUCCEEDED: { backgroundColor: colors.accent, borderColor: colors.accent },
  ISSUED: { borderColor: colors.warning },
  FAILED: { backgroundColor: colors.error, borderColor: colors.error },
  UNKNOWN: { backgroundColor: colors.warning, borderColor: colors.warning },
  SKIPPED: { borderColor: colors.control },
});

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.screen },
  column: {
    flex: 1,
    width: '100%',
    maxWidth: 640,
    alignSelf: 'center',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderColor: colors.border,
  },
  title: { color: colors.text, fontSize: 20, fontWeight: '700' },
  sectionTitle: { color: colors.text, fontSize: 20, fontWeight: '700' },
  body: { color: colors.body, fontSize: 16, lineHeight: 24 },
  hint: { color: colors.muted, fontSize: 14, lineHeight: 20 },
  counter: { marginTop: 4 },
  label: {
    color: colors.text,
    fontSize: 16,
    lineHeight: 24,
    fontWeight: '600',
  },
  link: { color: colors.accent, fontSize: 16, fontWeight: '700' },
  mutedLink: { color: colors.body },
  status: { color: colors.body, fontSize: 14, lineHeight: 20 },
  error: { color: colors.error, fontSize: 14, lineHeight: 20 },
  failedText: { color: colors.body },
  grow: { flex: 1 },
  stretch: { alignSelf: 'stretch' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  hidden: { display: 'none' },
  center: { alignItems: 'center' },
  centerText: { textAlign: 'center' },
  settings: { padding: 16, gap: 16, paddingBottom: 32 },
  panel: {
    backgroundColor: colors.panel,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 20,
    padding: 18,
    gap: 14,
  },
  connectedDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: colors.accent,
  },
  offlineDot: { backgroundColor: colors.control },
  messages: { paddingHorizontal: 16, paddingVertical: 16, gap: 24 },
  emptyMessages: { flexGrow: 1, justifyContent: 'flex-end' },
  empty: { alignItems: 'center', gap: 14, paddingHorizontal: 8 },
  emptyTitle: {
    color: colors.text,
    fontSize: 24,
    fontWeight: '700',
    textAlign: 'center',
  },
  suggestions: { alignSelf: 'stretch', alignItems: 'center', gap: 8 },
  suggestion: {
    backgroundColor: colors.panel,
    borderRadius: 24,
    paddingHorizontal: 18,
    minHeight: 48,
    justifyContent: 'center',
    overflow: 'hidden',
  },
  suggestionText: { color: colors.text, fontSize: 15 },
  exchange: { gap: 10 },
  divider: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  rule: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.border,
  },
  dividerText: { flexShrink: 1, textAlign: 'center' },
  sessionRow: {
    backgroundColor: colors.panel,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 16,
    padding: 14,
    gap: 4,
    overflow: 'hidden',
  },
  calendar: {
    backgroundColor: colors.panel,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 20,
    padding: 12,
    gap: 4,
  },
  week: { flexDirection: 'row' },
  weekday: { flex: 1, textAlign: 'center' },
  day: {
    flex: 1,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 24,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  today: { borderColor: colors.accent },
  dayText: { color: colors.muted, fontSize: 15 },
  markedDay: { color: colors.text, fontWeight: '700' },
  dayDot: { width: 4, height: 4, borderRadius: 2, marginTop: 2 },
  markedDot: { backgroundColor: colors.accent },
  userBubble: {
    alignSelf: 'flex-end',
    maxWidth: '85%',
    backgroundColor: colors.bubble,
    borderRadius: 20,
    borderBottomRightRadius: 6,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  userText: { color: colors.text, fontSize: 16, lineHeight: 24 },
  agentMessage: { gap: 4, paddingRight: 24 },
  agentText: { color: colors.text, fontSize: 16, lineHeight: 24 },
  stopped: { color: colors.error, fontSize: 14, fontWeight: '700' },
  card: {
    backgroundColor: colors.panel,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 16,
    padding: 14,
    gap: 10,
  },
  cardTitle: {
    color: colors.muted,
    fontSize: 14,
    fontWeight: '700',
    letterSpacing: 0.4,
  },
  dock: {
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 12,
    gap: 8,
  },
  composer: {
    backgroundColor: colors.panel,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 24,
    paddingHorizontal: 14,
    paddingTop: 6,
    paddingBottom: 8,
    gap: 4,
  },
  promptInput: {
    color: colors.text,
    fontSize: 16,
    lineHeight: 22,
    minHeight: 44,
    maxHeight: 144,
    paddingVertical: 8,
    textAlignVertical: 'top',
  },
  warning: { color: colors.warning, fontSize: 14, lineHeight: 20 },
  notice: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  icon: { color: colors.text, fontSize: 24 },
  composerRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  send: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  sendDisabled: { backgroundColor: colors.border },
  sendIconDisabled: { color: colors.muted },
  sendIcon: { color: colors.onAccent, fontSize: 22, fontWeight: '800' },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderColor: colors.control,
    borderWidth: 1,
    borderRadius: 24,
    minHeight: 48,
    paddingHorizontal: 12,
    overflow: 'hidden',
  },
  chipOn: { backgroundColor: colors.selection, borderColor: colors.accent },
  chipText: { color: colors.body, fontSize: 14, fontWeight: '600' },
  chipTextOn: { color: colors.accent },
  chipBox: {
    width: 18,
    height: 18,
    borderRadius: 5,
    borderWidth: 2,
    borderColor: colors.control,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipBoxOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  chipBoxWarn: { backgroundColor: colors.warning, borderColor: colors.warning },
  chipCheck: { color: colors.onAccent, fontSize: 12, fontWeight: '800' },
  chipWarn: { borderColor: colors.warning },
  chipTextWarn: { color: colors.warning },
  connectBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: colors.panel,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 20,
    paddingLeft: 16,
    padding: 8,
  },
  focused: { borderColor: colors.accent },
  code: { fontFamily: 'monospace' },
  input: {
    color: colors.text,
    fontSize: 16,
    borderColor: colors.control,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 14,
    minHeight: 48,
  },
  toggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 48,
    paddingVertical: 4,
    borderRadius: 12,
    overflow: 'hidden',
  },
  steps: { gap: 6 },
  step: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  dotLine: { height: 24, justifyContent: 'center' },
  stepDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    borderWidth: 2,
  },
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    borderRadius: 24,
    minHeight: 52,
    padding: 12,
    overflow: 'hidden',
  },
  small: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    borderRadius: 24,
    minHeight: 48,
    paddingHorizontal: 18,
    overflow: 'hidden',
  },
  smallText: { color: colors.text, fontSize: 14, fontWeight: '700' },
  primary: { backgroundColor: colors.accent },
  secondary: { borderColor: colors.control, borderWidth: 1 },
  textButton: {
    borderRadius: 12,
    overflow: 'hidden',
    minHeight: 48,
    minWidth: 48,
    paddingHorizontal: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonText: {
    color: colors.text,
    fontSize: 16,
    fontWeight: '700',
    flexShrink: 1,
    textAlign: 'center',
  },
  onAccent: { color: colors.onAccent },
  disabled: { opacity: 0.4 },
  primaryDisabled: { backgroundColor: colors.border },
  disabledLabel: { color: colors.muted },
});
