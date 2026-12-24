const mockDisplayNotification = jest.fn().mockResolvedValue('id');

jest.mock('react-native-notify-kit', () => ({
  __esModule: true,
  default: {
    createChannel: jest.fn().mockResolvedValue('channel'),
    displayNotification: (...args: unknown[]) => mockDisplayNotification(...args),
  },
  AndroidForegroundServiceType: {},
  AndroidImportance: { LOW: 2 },
}));

// eslint-disable-next-line import/first -- must follow jest.mock(...) above
import { startForegroundSession } from './foregroundService';

// Android ignores a second foreground-service notification under a different
// id, so without a stable one neither the text nor the service types update.
it('updates the same notification every time', async () => {
  await startForegroundSession('wewe', 'Reconnecting…', []);
  await startForegroundSession('wewe', 'Monitor connected', []);

  const [first, second] = mockDisplayNotification.mock.calls.map(([notification]) => notification.id);
  expect(first).toEqual(expect.any(String));
  expect(second).toBe(first);
});
