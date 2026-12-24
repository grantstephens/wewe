import { act, render } from '@testing-library/react-native';
import React from 'react';
import { PaperProvider } from 'react-native-paper';

/** Its own file for the same module-registry reason as ParentSessionsContext.listen.test.tsx. */
const mockSessions: { url: string; iceServers: RTCIceServer[]; stop: jest.Mock }[] = [];

jest.mock('./webrtc/parentSession', () => ({
  ParentSession: jest.fn().mockImplementation((options: { signalingUrl: string; iceServers: RTCIceServer[] }) => {
    const stop = jest.fn();
    mockSessions.push({ url: options.signalingUrl, iceServers: options.iceServers, stop });
    return {
      start: jest.fn().mockResolvedValue(undefined),
      stop,
      getRemoteAudioLevel: jest.fn().mockResolvedValue(null),
    };
  }),
}));

jest.mock('./platform/foregroundService', () => ({
  AndroidForegroundServiceType: {},
  startForegroundSession: jest.fn().mockResolvedValue(undefined),
  stopForegroundSession: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('./platform/alerts', () => ({
  requestAlertPermissions: jest.fn().mockResolvedValue(true),
  fireConnectionLostAlert: jest.fn().mockResolvedValue(undefined),
  fireCryAlert: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('./platform/sounds', () => ({
  playBeep: jest.fn().mockResolvedValue(undefined),
}));

// eslint-disable-next-line import/first -- must follow the jest.mock(...) calls above
import { ParentSessionsProvider } from './ParentSessionsContext';
import { SETTINGS_KEYS, type Store } from './domain/store';
import { openNodeSqlite } from './storage/nodeSqlite';
import { SqliteStore } from './storage/SqliteStore';
import { lightTheme } from './theme';
import { useWewe, WeweProvider } from './WeweContext';

let store: Store;
let bump: () => void;
function Consumer() {
  bump = useWewe().bump;
  return null;
}

async function flush(): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(0);
  });
}

beforeEach(async () => {
  jest.useFakeTimers();
  store = await SqliteStore.open(openNodeSqlite(':memory:'));
  await store.addMonitor({ id: 'monitor-1', label: 'Nursery', roomId: 'room-1', addedAt: '2026-01-01T00:00:00Z' });
});

afterEach(async () => {
  await flush();
  await store.close();
  jest.useRealTimers();
});

// Scanning a self-hosted monitor's QR on a fresh install saves its relay and
// bumps; so does Settings. Neither may wait for an app restart.
it('reconnects through a newly saved relay URL or TURN server', async () => {
  await render(
    <PaperProvider theme={lightTheme}>
      <WeweProvider store={store}>
        <ParentSessionsProvider>
          <Consumer />
        </ParentSessionsProvider>
      </WeweProvider>
    </PaperProvider>,
  );
  await flush();
  await flush();

  await store.setSetting(SETTINGS_KEYS.signalingServerUrl, 'wss://relay.example.com');
  await act(async () => bump());
  await flush();

  expect(mockSessions.map((s) => s.url)).toEqual([expect.any(String), 'wss://relay.example.com']);
  expect(mockSessions[0]!.stop).toHaveBeenCalled();

  await store.setSetting(SETTINGS_KEYS.turnUrl, 'turn:turn.example.com:3478');
  await store.setSetting(SETTINGS_KEYS.turnUsername, 'parent');
  await store.setSetting(SETTINGS_KEYS.turnCredential, 'secret');
  await act(async () => bump());
  await flush();

  expect(mockSessions).toHaveLength(3);
  expect(mockSessions[1]!.stop).toHaveBeenCalled();
  expect(mockSessions[2]!.iceServers).toContainEqual({ urls: 'turn:turn.example.com:3478', username: 'parent', credential: 'secret' });
});
