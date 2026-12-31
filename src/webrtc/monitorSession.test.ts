/**
 * react-native-webrtc ships ESM the "logic" jest project's plain node
 * environment can't load — mocked wholesale, same pattern as
 * parentSession.test.ts.
 */
class MockPeerConnection {
  connectionState = 'new';
  onicecandidate: ((event: { candidate: unknown }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;

  async setRemoteDescription(): Promise<void> {}
  async setLocalDescription(): Promise<void> {}
  async createAnswer(): Promise<{ sdp: string; type: string }> {
    return { sdp: 'fake-answer-sdp', type: 'answer' };
  }
  async createOffer(): Promise<{ sdp: string; type: string }> {
    return { sdp: 'fake-offer-sdp', type: 'offer' };
  }
  async addIceCandidate(): Promise<void> {}
  addTrack(): void {}
  close(): void {}
}

jest.mock('react-native-webrtc', () => ({
  RTCPeerConnection: jest.fn().mockImplementation(() => new MockPeerConnection()),
  RTCIceCandidate: jest.fn().mockImplementation((init: unknown) => init),
  RTCSessionDescription: jest.fn().mockImplementation((init: unknown) => init),
  mediaDevices: { getUserMedia: jest.fn() },
}));

// eslint-disable-next-line import/first -- must follow jest.mock('react-native-webrtc', ...) above
import { mediaDevices, RTCPeerConnection } from 'react-native-webrtc';
import { MonitorSession } from './monitorSession';
import { SignalingClient } from './signalingClient';
import type { Store } from '../domain/store';

function fakeStore(): Store {
  return {
    isListenerAuthorized: jest.fn().mockResolvedValue(true),
    authorizeListener: jest.fn().mockResolvedValue(undefined),
  } as unknown as Store;
}

/**
 * Seams into MonitorSession's private internals — TS privacy is
 * compile-time only. start() is deliberately never called here: it awaits
 * signaling.connect(), which only resolves on a real relay's join ack, so
 * calling it against a fake URL would hang the test forever. localStream
 * and handlePeerJoined are the only pieces of state start() would
 * otherwise have set up that this test actually needs.
 */
function seedLocalStream(session: MonitorSession, tracks: { enabled: boolean }[]): void {
  (session as unknown as { localStream: { getAudioTracks(): { enabled: boolean }[] } }).localStream = {
    getAudioTracks: () => tracks,
  };
}

function handlePeerJoined(session: MonitorSession, deviceId: string): Promise<void> {
  return (session as unknown as { handlePeerJoined(id: string): Promise<void> }).handlePeerJoined(deviceId);
}

function handleSignal(session: MonitorSession, payload: unknown, from: string): Promise<void> {
  return (session as unknown as { handleSignal(payload: unknown, from: string | undefined): Promise<void> }).handleSignal(payload, from);
}

describe('MonitorSession — listenRequest', () => {
  it('opens the gate for an already-connected listener on listenRequest: true, and closes it again on false', async () => {
    const session = new MonitorSession({ signalingUrl: 'wss://example.invalid' }, fakeStore());
    const tracks = [{ enabled: false }]; // simulate the gate currently closed (quiet room)
    seedLocalStream(session, tracks);
    await handlePeerJoined(session, 'device-1');

    session.setGateOpen(false);

    await handleSignal(session, { listenRequest: true }, 'device-1');
    expect(tracks.every((t) => t.enabled)).toBe(true);

    await handleSignal(session, { listenRequest: false }, 'device-1');
    expect(tracks.every((t) => !t.enabled)).toBe(true);
  });

  // Devices whose metering never reports run with the gate permanently open:
  // setGateOpen is never called, and Listen must not leave them muted.
  it('leaves the mic open after Listen when the gate was never driven', async () => {
    const session = new MonitorSession({ signalingUrl: 'wss://example.invalid' }, fakeStore());
    const tracks = [{ enabled: true }];
    seedLocalStream(session, tracks);
    await handlePeerJoined(session, 'device-1');

    await handleSignal(session, { listenRequest: true }, 'device-1');
    await handleSignal(session, { listenRequest: false }, 'device-1');

    expect(tracks[0]!.enabled).toBe(true);
  });

  it("keeps the holder's safety-net timeout when another listener sends a stop", async () => {
    jest.useFakeTimers();
    try {
      const session = new MonitorSession({ signalingUrl: 'wss://example.invalid' }, fakeStore());
      const tracks = [{ enabled: false }];
      seedLocalStream(session, tracks);
      await handlePeerJoined(session, 'device-1');
      await handlePeerJoined(session, 'device-2');
      session.setGateOpen(false);

      await handleSignal(session, { listenRequest: true }, 'device-1');
      await handleSignal(session, { listenRequest: false }, 'device-2');
      jest.advanceTimersByTime(60_000);

      expect(tracks[0]!.enabled).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('ignores a listenRequest from a device that is not an already-connected listener', async () => {
    const session = new MonitorSession({ signalingUrl: 'wss://example.invalid' }, fakeStore());
    const tracks = [{ enabled: false }];
    seedLocalStream(session, tracks);

    await handleSignal(session, { listenRequest: true }, 'unknown-device');
    expect(tracks.every((t) => !t.enabled)).toBe(true);
  });

  it('keeps the track enabled across a noise-gate push to false while a Listen override is active', async () => {
    // Reproduces a real bug: Monitor.tsx calls session.setGateOpen() from its
    // own NoiseGate on every mic-level sample (several times a second),
    // independently of any Listen request. Before this test, that
    // overwrote the override within one tick, making Listen a no-op
    // against a quiet room.
    const session = new MonitorSession({ signalingUrl: 'wss://example.invalid' }, fakeStore());
    const tracks = [{ enabled: false }];
    seedLocalStream(session, tracks);
    await handlePeerJoined(session, 'device-1');

    await handleSignal(session, { listenRequest: true }, 'device-1');
    expect(tracks.every((t) => t.enabled)).toBe(true);

    session.setGateOpen(false); // the noise gate's own per-sample call
    expect(tracks.every((t) => t.enabled)).toBe(true);
    await handleSignal(session, { listenRequest: false }, 'device-1'); // clears the 60s override safety-net timer
  });

  it('lets the noise gate close the track again once listenRequest: false is received', async () => {
    const session = new MonitorSession({ signalingUrl: 'wss://example.invalid' }, fakeStore());
    const tracks = [{ enabled: false }];
    seedLocalStream(session, tracks);
    await handlePeerJoined(session, 'device-1');

    await handleSignal(session, { listenRequest: true }, 'device-1');
    session.setGateOpen(false);
    await handleSignal(session, { listenRequest: false }, 'device-1');
    expect(tracks.every((t) => !t.enabled)).toBe(true);
  });

  it('expires a Listen override automatically after 60s, matching the firmware safety net', async () => {
    jest.useFakeTimers();
    try {
      const session = new MonitorSession({ signalingUrl: 'wss://example.invalid' }, fakeStore());
      const tracks = [{ enabled: false }];
      seedLocalStream(session, tracks);
      await handlePeerJoined(session, 'device-1');

      await handleSignal(session, { listenRequest: true }, 'device-1');
      session.setGateOpen(false);
      expect(tracks.every((t) => t.enabled)).toBe(true);

      jest.advanceTimersByTime(60_000);
      expect(tracks.every((t) => !t.enabled)).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('clears a device’s Listen override when that device disconnects', async () => {
    const session = new MonitorSession({ signalingUrl: 'wss://example.invalid' }, fakeStore());
    const tracks = [{ enabled: false }];
    seedLocalStream(session, tracks);
    await handlePeerJoined(session, 'device-1');

    await handleSignal(session, { listenRequest: true }, 'device-1');
    session.setGateOpen(false);
    expect(tracks.every((t) => t.enabled)).toBe(true);

    (session as unknown as { teardownPeer(id: string): void }).teardownPeer('device-1');
    expect(tracks.every((t) => !t.enabled)).toBe(true);
  });
});

describe('MonitorSession — a listener re-joining', () => {
  // The Parent discards its connection whenever it receives an offer, so
  // renegotiating the old one here can never complete DTLS.
  it('offers from a new peer connection, not the one from before the relay reconnect', async () => {
    const created = jest.mocked(RTCPeerConnection);
    created.mockClear();
    const session = new MonitorSession({ signalingUrl: 'wss://example.invalid' }, fakeStore());

    await handlePeerJoined(session, 'device-1');
    const close = jest.spyOn(created.mock.results[0]!.value as RTCPeerConnection, 'close');
    await handlePeerJoined(session, 'device-1');

    expect(created).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalled();
  });
});

describe('MonitorSession — identity', () => {
  it('joins the room made from its secret, and proves it with that secret', async () => {
    (mediaDevices.getUserMedia as jest.Mock).mockResolvedValue({ getAudioTracks: () => [], getTracks: () => [] });
    const connect = jest.spyOn(SignalingClient.prototype, 'connect').mockResolvedValue();
    const store = { getSetting: jest.fn().mockResolvedValue('monitor-secret') } as unknown as Store;
    const session = new MonitorSession({ signalingUrl: 'wss://example.invalid' }, store);
    await session.start();
    expect(connect).toHaveBeenCalledWith('se1f271b523fa3572104fa3e1ebe6284', 'monitor', expect.anything(), undefined, 'monitor-secret');
    session.stop();
    connect.mockRestore();
  });
});

describe('MonitorSession — stopped while still starting', () => {
  it('releases the mic and never joins the room', async () => {
    const track = { enabled: true, stop: jest.fn() };
    const mic = Promise.withResolvers<unknown>();
    (mediaDevices.getUserMedia as jest.Mock).mockReturnValue(mic.promise);
    const connect = jest.spyOn(SignalingClient.prototype, 'connect').mockResolvedValue();
    const store = { getSetting: jest.fn().mockResolvedValue('stored'), setSetting: jest.fn() } as unknown as Store;
    const session = new MonitorSession({ signalingUrl: 'wss://example.invalid' }, store);

    const starting = session.start();
    session.stop();
    mic.resolve({ getAudioTracks: () => [track], getTracks: () => [track] });
    await starting;

    expect(track.stop).toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    connect.mockRestore();
  });
});
