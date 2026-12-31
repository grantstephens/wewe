/**
 * react-native-webrtc ships ESM that jest's "logic" project (plain node
 * environment, no RN transform — see jest.config.js) can't load, so it's
 * mocked wholesale here rather than transformed. Everything below is a
 * minimal stand-in for the real native module's surface, not a faithful
 * reimplementation.
 */
class MockPeerConnection {
  connectionState = 'new';
  onicecandidate: ((event: { candidate: unknown }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ontrack: ((event: { streams: unknown[] }) => void) | null = null;
  closed = false;

  async setRemoteDescription(): Promise<void> {}
  async setLocalDescription(): Promise<void> {}
  async createAnswer(): Promise<{ sdp: string; type: string }> {
    return { sdp: 'fake-answer-sdp', type: 'answer' };
  }
  async createOffer(): Promise<{ sdp: string; type: string }> {
    return { sdp: 'fake-offer-sdp', type: 'offer' };
  }
  async addIceCandidate(): Promise<void> {}
  addedTracks: unknown[] = [];
  addTrack(track: unknown): void {
    this.addedTracks.push(track);
  }
  async getStats(): Promise<Map<string, Record<string, unknown>>> {
    return new Map();
  }
  close(): void {
    this.closed = true;
  }
}

const mockPeerConnectionInstances: MockPeerConnection[] = [];

jest.mock('react-native-webrtc', () => ({
  RTCPeerConnection: jest.fn().mockImplementation(() => {
    const pc = new MockPeerConnection();
    mockPeerConnectionInstances.push(pc);
    return pc;
  }),
  RTCIceCandidate: jest.fn().mockImplementation((init: unknown) => init),
  RTCSessionDescription: jest.fn().mockImplementation((init: unknown) => init),
  mediaDevices: { getUserMedia: jest.fn() },
}));

// eslint-disable-next-line import/first -- must follow jest.mock('react-native-webrtc', ...) above
import { mediaDevices } from 'react-native-webrtc';
import { ParentSession } from './parentSession';
import { SignalingClient, type SignalingHandlers } from './signalingClient';

/** Reaches the private handleSignal — TS privacy is compile-time only, and this is the seam the bug actually lives in. */
function handleSignal(session: ParentSession, payload: unknown): Promise<void> {
  return (session as unknown as { handleSignal(payload: unknown): Promise<void> }).handleSignal(payload);
}

describe('ParentSession — fresh offer while the old peer connection looks alive', () => {
  beforeEach(() => {
    mockPeerConnectionInstances.length = 0;
  });

  it('tears down and creates a new RTCPeerConnection for a fresh offer even if the old one still reports "connected"', async () => {
    const session = new ParentSession({ signalingUrl: 'wss://example.invalid', room: 'room-1', deviceId: 'device-1' });

    await handleSignal(session, { sdp: { sdp: 'offer-1', type: 'offer' } });
    expect(mockPeerConnectionInstances).toHaveLength(1);

    // The exact race this bug lives in: the Monitor already tore down and
    // recreated its own peer (a fresh esp_peer object, new DTLS certs) and
    // sent a brand-new offer, but this side's RTCPeerConnection.connectionState
    // hasn't transitioned away from "connected" yet — libwebrtc's own state
    // propagation lags the Monitor's near-instant local recreation.
    mockPeerConnectionInstances[0]!.connectionState = 'connected';

    await handleSignal(session, { sdp: { sdp: 'offer-2', type: 'offer' } });

    expect(mockPeerConnectionInstances).toHaveLength(2);
    expect(mockPeerConnectionInstances[0]!.closed).toBe(true);
    expect(mockPeerConnectionInstances[1]).not.toBe(mockPeerConnectionInstances[0]);
  });
});

describe('ParentSession — talk-back survives a Monitor-initiated reconnect', () => {
  beforeEach(() => {
    mockPeerConnectionInstances.length = 0;
  });

  it('re-adds the talk-back track to the new RTCPeerConnection created for a fresh offer', async () => {
    const fakeTrack = { enabled: true };
    (mediaDevices.getUserMedia as jest.Mock).mockResolvedValue({
      getAudioTracks: () => [fakeTrack],
    });
    const session = new ParentSession({ signalingUrl: 'wss://example.invalid', room: 'room-1', deviceId: 'device-1' });

    await handleSignal(session, { sdp: { sdp: 'offer-1', type: 'offer' } });
    await session.startTalking();
    expect(mockPeerConnectionInstances[0]!.addedTracks).toContain(fakeTrack);

    // The Monitor restarted — a fresh offer tears down and replaces the pc,
    // same as the test above. Before this fix, the new pc never got the
    // talk-back track re-added, so push-to-talk silently transmitted
    // nothing after any Monitor-initiated reconnect.
    await handleSignal(session, { sdp: { sdp: 'offer-2', type: 'offer' } });

    expect(mockPeerConnectionInstances).toHaveLength(2);
    expect(mockPeerConnectionInstances[1]!.addedTracks).toContain(fakeTrack);
  });
});

describe('ParentSession — setListenRequest', () => {
  it('sends a listenRequest signal over the signaling channel', async () => {
    const session = new ParentSession({ signalingUrl: 'wss://example.invalid', room: 'room-1', deviceId: 'device-1' });
    const sendSignalSpy = jest.spyOn(
      (session as unknown as { signaling: { sendSignal: (payload: unknown) => void } }).signaling,
      'sendSignal',
    );

    session.setListenRequest(true);

    expect(sendSignalSpy).toHaveBeenCalledWith({ listenRequest: true });
  });
});

describe('ParentSession — identity', () => {
  it.each([
    ['its secret, under the id made from it', 'parent-secret', 's4c255446cdbf6d513f275f0a5d5ccfe'],
    ['its old id for a monitor paired before there were secrets', undefined, 'device-1'],
  ])('joins with %s', async (_name, deviceSecret, expectedId) => {
    const connect = jest.spyOn(SignalingClient.prototype, 'connect').mockResolvedValue();
    const session = new ParentSession({ signalingUrl: 'wss://example.invalid', room: 'room-1', deviceId: 'device-1', deviceSecret });
    await session.start();
    expect(connect).toHaveBeenCalledWith('room-1', 'parent', expect.anything(), expectedId, deviceSecret);
    session.stop();
    connect.mockRestore();
  });

  it('never joins if stopped while still starting', async () => {
    const connect = jest.spyOn(SignalingClient.prototype, 'connect').mockResolvedValue();
    const session = new ParentSession({ signalingUrl: 'wss://example.invalid', room: 'room-1', deviceId: 'device-1', deviceSecret: 'parent-secret' });
    const starting = session.start();
    session.stop();
    await starting;
    expect(connect).not.toHaveBeenCalled();
    connect.mockRestore();
  });
});

describe('ParentSession — the Monitor leaving', () => {
  beforeEach(() => {
    mockPeerConnectionInstances.length = 0;
  });

  it('reports a disconnect, which the closed connection cannot then overwrite', async () => {
    let handlers: SignalingHandlers = {};
    const connect = jest.spyOn(SignalingClient.prototype, 'connect').mockImplementation(async (_room, _role, h) => {
      handlers = h;
    });
    const states: string[] = [];
    const session = new ParentSession(
      { signalingUrl: 'wss://example.invalid', room: 'room-1', deviceId: 'device-1' },
      { onConnectionStateChange: (state) => states.push(state) },
    );
    await session.start();
    const pc = mockPeerConnectionInstances[0]!;

    handlers.onPeerLeft!();
    // react-native-webrtc delivers 'closed' asynchronously, after close() returns.
    pc.connectionState = 'closed';
    pc.onconnectionstatechange?.();

    expect(states).toEqual(['disconnected']);
    connect.mockRestore();
  });
});

describe('ParentSession — inbound level', () => {
  beforeEach(() => {
    mockPeerConnectionInstances.length = 0;
  });

  // The ESP32 Monitor sends no packets at all while its gate is closed, so
  // whatever level the jitter buffer still reports is not the room.
  it('reads silence once audio packets stop arriving', async () => {
    const session = new ParentSession({ signalingUrl: 'wss://example.invalid', room: 'room-1', deviceId: 'device-1' });
    await handleSignal(session, { sdp: { sdp: 'offer-1', type: 'offer' } });
    mockPeerConnectionInstances[0]!.getStats = async () =>
      new Map([['in', { type: 'inbound-rtp', kind: 'audio', audioLevel: 0.1, packetsReceived: 100 }]]);

    await expect(session.getRemoteAudioLevel()).resolves.toBeCloseTo(-20);
    await expect(session.getRemoteAudioLevel()).resolves.toBe(-120);
  });
});

describe('ParentSession — push-to-talk released before the mic is ready', () => {
  beforeEach(() => {
    mockPeerConnectionInstances.length = 0;
  });

  // The first press waits on getUserMedia, and on a permission dialog.
  it('does not transmit', async () => {
    const track = { enabled: true };
    const mic = Promise.withResolvers<unknown>();
    (mediaDevices.getUserMedia as jest.Mock).mockReturnValue(mic.promise);
    const session = new ParentSession({ signalingUrl: 'wss://example.invalid', room: 'room-1', deviceId: 'device-1' });

    const talking = session.startTalking();
    session.stopTalking();
    mic.resolve({ getAudioTracks: () => [track] });

    await expect(talking).resolves.toBe(false);
    expect(track.enabled).toBe(false);
  });
});

// The Monitor only ever offers to a device that joins, so a Parent left
// without a connection has to join again to get one.
describe('ParentSession — no connection while the relay is still reachable', () => {
  class FakeSocket {
    static instances: FakeSocket[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    readonly sent: string[] = [];
    closed = false;
    constructor() {
      FakeSocket.instances.push(this);
    }
    send(data: string): void {
      this.sent.push(data);
    }
    close(): void {
      this.closed = true;
    }
    receive(message: unknown): void {
      this.onmessage?.({ data: JSON.stringify(message) });
    }
    join(): void {
      this.onopen?.();
      this.receive({ type: 'joined', role: 'parent', room: 'room-1' });
    }
  }

  const realWebSocket = globalThis.WebSocket;
  let session: ParentSession;

  beforeEach(async () => {
    jest.useFakeTimers();
    mockPeerConnectionInstances.length = 0;
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    session = new ParentSession({ signalingUrl: 'wss://example.invalid', room: 'room-1', deviceId: 'device-1' });
    const started = session.start();
    FakeSocket.instances[0]!.join();
    await started;
  });
  afterEach(() => {
    session.stop();
    globalThis.WebSocket = realWebSocket;
    jest.useRealTimers();
  });

  function reportState(state: string): void {
    const pc = mockPeerConnectionInstances.at(-1)!;
    pc.connectionState = state;
    pc.onconnectionstatechange?.();
  }

  it('joins again when the connection fails', () => {
    FakeSocket.instances[0]!.receive({ type: 'peer-joined' });
    reportState('connected');
    reportState('failed');
    jest.advanceTimersByTime(1_000);

    expect(FakeSocket.instances[0]!.closed).toBe(true);
    expect(FakeSocket.instances).toHaveLength(2);
    FakeSocket.instances[1]!.join();
    expect(JSON.parse(FakeSocket.instances[1]!.sent[0]!)).toMatchObject({ type: 'join', room: 'room-1', deviceId: 'device-1' });
  });

  it('keeps joining while the Monitor is present but no connection comes of it', () => {
    for (const attempt of [0, 1]) {
      FakeSocket.instances[attempt]!.receive({ type: 'peer-joined' });
      jest.advanceTimersByTime(25_000);
      expect(FakeSocket.instances).toHaveLength(attempt + 2);
      FakeSocket.instances[attempt + 1]!.join();
    }
  });

  it.each([
    ['is connected', () => reportState('connected')],
    ['has no Monitor to reach', () => FakeSocket.instances[0]!.receive({ type: 'peer-left' })],
    ['was turned away', () => FakeSocket.instances[0]!.receive({ type: 'signal', payload: { rejected: true, reason: 'not-authorized' } })],
    ['was stopped', () => session.stop()],
  ])('stays joined when it %s', (_name, happens) => {
    FakeSocket.instances[0]!.receive({ type: 'peer-joined' });
    happens();
    jest.advanceTimersByTime(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });
});
