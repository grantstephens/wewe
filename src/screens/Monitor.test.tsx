import { act, render } from '@testing-library/react-native';
import React from 'react';
import { PaperProvider } from 'react-native-paper';

import type { Store } from '../domain/store';
import { openNodeSqlite } from '../storage/nodeSqlite';
import { SqliteStore } from '../storage/SqliteStore';
import { lightTheme } from '../theme';
import { WeweProvider } from '../WeweContext';
import { MonitorScreen } from './Monitor';

let mockMic: { levelDb: number | null; isReady: boolean; isRecording: boolean };
jest.mock('../platform/micLevel', () => ({ useMicLevel: () => mockMic }));

const mockSetGateOpen = jest.fn();
jest.mock('../webrtc/monitorSession', () => ({
  MonitorSession: class {
    start = async () => {};
    stop = () => {};
    rearmInvite = () => {};
    closeLocalInvite = () => {};
    setGateOpen = mockSetGateOpen;
  },
}));
jest.mock('../platform/discovery', () => ({
  MonitorAdvertiser: class {
    publish() {}
    unpublish() {}
  },
}));
jest.mock('../platform/foregroundService', () => ({
  AndroidForegroundServiceType: { FOREGROUND_SERVICE_TYPE_MICROPHONE: 128 },
  startForegroundSession: async () => {},
  stopForegroundSession: async () => {},
}));

let store: Store;
beforeEach(async () => {
  store = await SqliteStore.open(openNodeSqlite(':memory:'));
  mockSetGateOpen.mockClear();
});
afterEach(async () => {
  await store.close();
});

function screenElement() {
  const navigation = { goBack: () => {} } as never;
  return (
    <PaperProvider theme={lightTheme}>
      <WeweProvider store={store}>
        <MonitorScreen navigation={navigation} route={{ key: 'm', name: 'Monitor' } as never} />
      </WeweProvider>
    </PaperProvider>
  );
}

// expo-audio pauses its recorder, and with it the meter, whenever the app is in the background.
it('streams while there is no level to judge, and gates again once there is', async () => {
  mockMic = { levelDb: -60, isReady: true, isRecording: true };
  const view = await render(screenElement());
  await act(async () => {});
  mockMic = { levelDb: -61, isReady: true, isRecording: true };
  await view.rerender(screenElement());
  expect(mockSetGateOpen).toHaveBeenLastCalledWith(false);

  mockMic = { levelDb: null, isReady: true, isRecording: false };
  await view.rerender(screenElement());
  expect(mockSetGateOpen).toHaveBeenLastCalledWith(true);

  mockMic = { levelDb: -60, isReady: true, isRecording: true };
  await view.rerender(screenElement());
  expect(mockSetGateOpen).toHaveBeenLastCalledWith(false);
});
