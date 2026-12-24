import { act, render } from '@testing-library/react-native';
import React from 'react';
import { PaperProvider } from 'react-native-paper';

/** Its own file for the same module-registry reason as ParentSessionsContext.listen.test.tsx. */
let capturedEvents: Record<string, (...args: any[]) => void> = {};

jest.mock('./webrtc/parentSession', () => ({
  ParentSession: jest.fn().mockImplementation((_options: unknown, events: Record<string, (...args: any[]) => void>) => {
    capturedEvents = events;
    return {
      start: jest.fn().mockResolvedValue(undefined),
      stop: jest.fn(),
      getRemoteAudioLevel: jest.fn().mockResolvedValue(null),
    };
  }),
}));

jest.mock('./platform/foregroundService', () => ({
  AndroidForegroundServiceType: {},
  startForegroundSession: jest.fn().mockResolvedValue(undefined),
  stopForegroundSession: jest.fn().mockResolvedValue(undefined),
}));

const mockRequestAlertPermissions = jest.fn().mockResolvedValue(true);
const mockFireLowBatteryAlert = jest.fn().mockResolvedValue(undefined);
jest.mock('./platform/alerts', () => ({
  fireConnectionLostAlert: jest.fn().mockResolvedValue(undefined),
  fireCryAlert: jest.fn().mockResolvedValue(undefined),
  requestAlertPermissions: () => mockRequestAlertPermissions(),
  fireLowBatteryAlert: (...args: unknown[]) => mockFireLowBatteryAlert(...args),
}));

jest.mock('./platform/sounds', () => ({
  playBeep: jest.fn().mockResolvedValue(undefined),
}));

// eslint-disable-next-line import/first -- must follow the jest.mock(...) calls above
import { ParentSessionsProvider, useParentSessions, type ParentSessionsValue } from './ParentSessionsContext';
import type { Store } from './domain/store';
import { openNodeSqlite } from './storage/nodeSqlite';
import { SqliteStore } from './storage/SqliteStore';
import { lightTheme } from './theme';
import { WeweProvider } from './WeweContext';

let store: Store;
let sessions: ParentSessionsValue | null = null;
function Consumer() {
  sessions = useParentSessions();
  return null;
}

async function flush(): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(0);
  });
}

async function renderProvider() {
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
}

beforeEach(async () => {
  jest.useFakeTimers();
  store = await SqliteStore.open(openNodeSqlite(':memory:'));
  await store.addMonitor({ id: 'monitor-1', label: 'Nursery', roomId: 'room-1', addedAt: '2026-01-01T00:00:00Z' });
  mockRequestAlertPermissions.mockClear();
  capturedEvents = {};
  sessions = null;
});

afterEach(async () => {
  await flush();
  await store.close();
  jest.useRealTimers();
});

describe('ParentSessionsProvider — alerting', () => {
  it('asks for notification permission once a monitor is being listened to', async () => {
    await renderProvider();

    expect(mockRequestAlertPermissions).toHaveBeenCalledTimes(1);
  });

  // The relay only brokers the connection: losing it does not stop live audio.
  it('keeps a connected session connected when the relay socket errors', async () => {
    await renderProvider();
    await act(async () => capturedEvents.onConnectionStateChange!('connected'));
    await act(async () => capturedEvents.onError!('socket-error'));
    await flush();

    expect(sessions!.states.get('monitor-1')!.connectionState).toBe('connected');
  });

  it('forgets an earlier rejection once the monitor lets this device in', async () => {
    await renderProvider();
    await act(async () => capturedEvents.onRejected!('not-authorized'));
    await act(async () => capturedEvents.onConnectionStateChange!('connected'));
    await flush();

    expect(sessions!.states.get('monitor-1')!.rejected).toBeNull();
  });

  it('warns once per low-battery episode, however often the monitor repeats it', async () => {
    await renderProvider();
    await act(async () => capturedEvents.onLowBattery!(15));
    await act(async () => capturedEvents.onLowBattery!(15));
    expect(mockFireLowBatteryAlert.mock.calls).toEqual([['Nursery', 15]]);

    await act(async () => capturedEvents.onLowBattery!(null));
    await act(async () => capturedEvents.onLowBattery!(12));
    expect(mockFireLowBatteryAlert).toHaveBeenCalledTimes(2);
  });
});
