import React, { useState } from 'react';
import { Button, StyleSheet, Text, View } from 'react-native';
import { runAgent, WorkflowTimeout } from '../src/agent';
import { agentTools, inferenceDeadline } from '../src/agentTools';
import NativeTasks from '../src/native/NativeTasks';
import { openStationDirections } from './mapsWorkflow';
import { actOn, runUiWorkflow, select } from '../src/uiWorkflow';

// Matches LONG_TEXT in the fixture app.
const longText = `Station notes: ${'platform changes are announced on the departure boards. '.repeat(
  8,
)}`;

async function checkFixture(submitWithKeyboard: boolean) {
  return runUiWorkflow('io.github.tyanochkuby.uifixture', async ui => {
    const field = () =>
      ui.waitFor(snapshot =>
        select(
          snapshot,
          element => element.hint === 'Search stations',
          'editable',
        ),
      );
    await actOn(field, ui.focus);
    await actOn(
      () =>
        ui.waitFor(snapshot =>
          select(snapshot, element => element.focused === true, 'editable'),
        ),
      selection => ui.setText(selection, 'Central'),
    );
    if (submitWithKeyboard) {
      const editor = () =>
        ui.waitFor(snapshot =>
          select(snapshot, element => element.canSubmit === true),
        );
      const wrongQuery = await editor();
      await ui.submitText(wrongQuery, 'Wrong query').then(
        () => {
          throw new Error('The editor accepted unexpected text.');
        },
        error => {
          if (!String(error).includes('does not contain the expected text')) {
            throw error;
          }
        },
      );
      await actOn(editor, selection => ui.submitText(selection, 'Central'));
    } else {
      await actOn(
        () =>
          ui.waitFor(snapshot =>
            select(
              snapshot,
              element => element.label === 'Search stations',
              'clickable',
            ),
          ),
        ui.click,
      );
    }

    const result = () =>
      ui.waitFor(snapshot =>
        select(
          snapshot,
          element => element.label === 'Central Station',
          'clickable',
        ),
      );
    const stale = await result();
    await result();
    if ((await ui.click(stale)) !== 'stale') {
      throw new Error('An expired selection was accepted.');
    }
    await actOn(result, ui.click);
    await ui.waitFor(snapshot =>
      select(
        snapshot,
        element => element.label === 'Destination: Central Station',
      ),
    );
    const notes = await ui.waitFor(snapshot =>
      select(snapshot, element => element.label.startsWith('Station notes:')),
    );
    if (notes.snapshot.elements[notes.index].label !== longText) {
      throw new Error('Long text was not observed whole.');
    }

    const leave = () =>
      ui.waitFor(snapshot =>
        select(
          snapshot,
          element => element.label === 'Open Settings',
          'clickable',
        ),
      );
    if (!submitWithKeyboard) {
      const selection = await leave();
      await NativeTasks.setScreenSharing(false);
      try {
        await ui.click(selection);
      } catch (error) {
        if (/screen sharing is off|screen access ended/i.test(String(error)))
          return;
        throw error;
      }
      throw new Error(
        'The session accepted a click after screen sharing ended.',
      );
    }

    await actOn(leave, selection =>
      ui.click(selection, 'com.android.settings'),
    );
    const saved = await NativeTasks.readSettings();
    await NativeTasks.saveSettings(
      JSON.stringify({ session: { id: 'integration-capture' } }),
    );
    try {
      const capture = await agentTools(null).captureUi();
      if (
        capture?.screenshot.app !== 'com.android.settings' ||
        !capture.snapshot.elements.length
      ) {
        throw new Error('The capture did not contain the handoff destination.');
      }
    } finally {
      await NativeTasks.saveSettings(saved ?? '{}');
    }
  });
}

async function checkPhotos() {
  await runUiWorkflow('io.github.tyanochkuby.uifixture', async ui => {
    const control = (
      label: string,
      capability: 'clickable' | 'longClickable' = 'clickable',
    ) =>
      ui.waitFor(snapshot =>
        select(snapshot, element => element.label === label, capability),
      );
    const checked = (label: string, value: boolean) =>
      ui.waitFor(snapshot =>
        select(
          snapshot,
          element => element.label === label && element.checked === value,
        ),
      );

    await actOn(() => control('Sample photos'), ui.click);
    await checked('Lake', false);
    await actOn(() => control('Lake', 'longClickable'), ui.longClick);
    await checked('Lake', true);
    await actOn(() => control('Park'), ui.click);
    await checked('Park', true);
    await checked('Park copy', false);
    await actOn(() => control('Preview share'), ui.click);
    await ui.waitFor(snapshot =>
      select(
        snapshot,
        element => element.label === 'Share preview: Lake, Park',
      ),
    );
    await actOn(
      () => control('Open Sharesheet'),
      selection => ui.click(selection, 'sharesheet'),
    );
    const chooser = await ui.waitFor(snapshot =>
      select(snapshot, (_, index) => index === 0),
    );
    for (const recipient of [undefined, 'com.example.recipient']) {
      await ui.click(chooser, recipient).then(
        () => {
          throw new Error('The Sharesheet accepted an unverified recipient.');
        },
        error => {
          if (!String(error).includes('Select the recipient yourself'))
            throw error;
        },
      );
    }
  });
  await NativeTasks.startUi(
    'com.android.intentresolver',
    null,
    false,
    null,
  ).then(
    () => {
      throw new Error('The Sharesheet was reopened as a writable session.');
    },
    error => {
      if (
        !String(error).includes(
          'Open the Android Sharesheet from the app that is sharing',
        )
      )
        throw error;
    },
  );
}

async function checkBackgroundDeadline() {
  const tools = agentTools(null);
  let opened = false;
  try {
    await runAgent(
      'Open the fixture',
      async () => {
        if (opened) return new Promise<string>(() => {});
        opened = true;
        return '[{"tool":"open_app","packageName":"io.github.tyanochkuby.uifixture"}]';
      },
      {
        ...tools,
        inferenceDeadline: ms => inferenceDeadline(Math.min(ms, 3000)),
      },
      true,
    );
  } catch (error) {
    if (error instanceof WorkflowTimeout) return;
    throw error;
  }
  throw new Error('Pending inference did not expire in the background.');
}

async function checkHandoffTimeout() {
  await runUiWorkflow('io.github.tyanochkuby.uifixture', async ui => {
    const selection = await ui.waitFor(snapshot =>
      select(
        snapshot,
        element => element.label === 'Sample photos',
        'clickable',
      ),
    );
    try {
      await ui.click(selection, 'com.android.settings');
    } catch (error) {
      if (
        String(error).includes('Android did not show the expected destination.')
      )
        return;
      throw error;
    }
    throw new Error('The missing destination was accepted.');
  });
}

async function checkProtectedHandoff(click: boolean) {
  const fixture = 'io.github.tyanochkuby.uifixture';
  await runUiWorkflow(fixture, async ui => {
    const button = (label: string) =>
      ui.waitFor(snapshot =>
        select(snapshot, element => element.label === label, 'clickable'),
      );
    await actOn(
      () => button('Open secure fixture'),
      target => ui.click(target, fixture + '.secure'),
    );
    const target = await button('Public action');
    await inferenceDeadline(6_000).expired;
    try {
      if (click) await ui.click(target);
      else await NativeTasks.observeUi();
    } catch (error) {
      if (String(error).includes('This window contains protected content'))
        return;
      throw error;
    }
    throw new Error('The handoff still allowed access to a protected window.');
  });
}

async function checkProtectedLaunch() {
  await runUiWorkflow('io.github.tyanochkuby.uifixture.secure', async ui => {
    try {
      await ui.waitFor(snapshot =>
        select(snapshot, element => element.label === 'Public action'),
      );
    } catch (error) {
      if (String(error).includes('This window contains protected content'))
        return;
      throw error;
    }
    throw new Error('A fresh session read a protected window.');
  });
}

async function checkLandingInSameApp() {
  const report = await runAgent(
    '',
    JSON.stringify([
      { tool: 'open_app', packageName: 'io.github.tyanochkuby.uifixture' },
      {
        tool: 'click',
        match: { label: 'Sample photos' },
        verifyLabel: 'Sample photos',
      },
      { tool: 'observe_ui' },
      {
        tool: 'click',
        match: { label: 'Stay on this page' },
        verifyLabel: 'Sample photos',
      },
    ]),
    agentTools(null),
    true,
  );
  if (!report.includes('landing_verified') || !report.includes('Park copy')) {
    throw new Error(
      'The photo heading and the follow-up observation were not reported.',
    );
  }
  const results = JSON.parse(report);
  if (results.at(-1)?.result?.status !== 'issued') {
    throw new Error('An existing heading was reported as a new landing.');
  }
}

async function checkLongRun() {
  const started = Date.now();
  const grant = await NativeTasks.beginTypedScreenAccess();
  if (!grant) throw new Error('Could not start screen sharing.');
  const calls = [
    { tool: 'open_app', packageName: 'io.github.tyanochkuby.uifixture' },
    { tool: 'click', match: { label: 'Sample photos' } },
    { tool: 'observe_ui' },
    { tool: 'finish', message: 'Verified.' },
  ];
  let step = 0;
  let rounds = 0;
  let openedAt: number | undefined;
  try {
    await runAgent(
      'Open the sample photos',
      async (_, input) => {
        rounds++;
        if (step === 1) {
          openedAt ??= Date.now();
          if (Date.now() - openedAt < 62_000) {
            if (input.at(-1)?.content.includes('"error"')) {
              throw new Error('Screen access ended before the late action.');
            }
            return '[{"tool":"observe_ui"}]';
          }
        }
        if (
          step === calls.length - 1 &&
          !input.at(-1)?.content.includes('"label":"Park copy"')
        ) {
          throw new Error('The late action did not reach the photo screen.');
        }
        return JSON.stringify([calls[step++]]);
      },
      agentTools(null, grant),
      { grant },
    );
  } finally {
    await NativeTasks.endTypedScreenAccess(grant);
  }
  console.info(`Long workflow: ${rounds} rounds in ${Date.now() - started} ms`);
}

export default function IntegrationApp() {
  const [status, setStatus] = useState('');
  async function run(work: () => Promise<unknown>) {
    setStatus('Running');
    try {
      await NativeTasks.setScreenSharing(true);
      await work();
      console.info('ANDROID_AGENT_INTEGRATION_PASSED');
      setStatus('Integration passed');
    } catch (error) {
      console.info('ANDROID_AGENT_INTEGRATION_FAILED');
      setStatus(`Integration failed: ${String(error)}`);
    }
  }

  return (
    <View style={styles.screen}>
      <Button
        title="Run fixture workflow"
        onPress={() => run(() => checkFixture(true))}
      />
      <Button
        title="Run button search workflow"
        onPress={() => run(() => checkFixture(false))}
      />
      <Button title="Run long workflow" onPress={() => run(checkLongRun)} />
      <Button
        title="Run background deadline"
        onPress={() => run(checkBackgroundDeadline)}
      />
      <Button title="Run photo workflow" onPress={() => run(checkPhotos)} />
      <Button
        title="Run protected handoff read"
        onPress={() => run(() => checkProtectedHandoff(false))}
      />
      <Button
        title="Run protected handoff click"
        onPress={() => run(() => checkProtectedHandoff(true))}
      />
      <Button
        title="Run protected launch"
        onPress={() => run(checkProtectedLaunch)}
      />
      <Button
        title="Run missing handoff"
        onPress={() => run(checkHandoffTimeout)}
      />
      <Button
        title="Run same-app landing"
        onPress={() => run(checkLandingInSameApp)}
      />
      <Button
        title="Run Maps workflow"
        onPress={() => run(openStationDirections)}
      />
      <Text>{status}</Text>
    </View>
  );
}

const styles = StyleSheet.create({ screen: { padding: 40 } });
