import { createServer, type Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';

import { attachSignalingServer, handleHttpRequest, type SignalingServerOptions } from './server';
import type { ClientMessage, ServerMessage } from './protocol';

interface RunningServer {
  url: string;
  close: () => Promise<void>;
}

/** Starts a fresh relay on an ephemeral port and returns its ws:// base URL plus a teardown function. */
function startServer(options: SignalingServerOptions = {}): Promise<RunningServer> {
  const { promise, resolve } = Promise.withResolvers<RunningServer>();
  const httpServer: Server = createServer(handleHttpRequest);
  const wss = new WebSocketServer({ server: httpServer });
  attachSignalingServer(wss, options);
  httpServer.listen(0, () => {
    const { port } = httpServer.address() as AddressInfo;
    resolve({
      url: `ws://127.0.0.1:${port}`,
      close: () => {
        const closed = Promise.withResolvers<void>();
        wss.close();
        httpServer.close(() => closed.resolve());
        return closed.promise;
      },
    });
  });
  return promise;
}

describe('plain HTTP requests', () => {
  it.each([
    ['/health', 200, 'ok'],
    ['/', 404, 'not-found'],
  ])('answers %s with %i', async (path, status, body) => {
    const server = await startServer();
    try {
      const response = await fetch(server.url.replace('ws://', 'http://') + path);
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ status: body });
    } finally {
      await server.close();
    }
  });
});

/**
 * A test client wrapping a raw `ws` socket with a message queue.
 *
 * A one-off `.once('message', …)` re-attached only after each `await`
 * resolves loses messages: when the server sends two messages back-to-back
 * in one synchronous burst (e.g. `joined` immediately followed by
 * `peer-joined`), both frames can arrive in the same underlying `data`
 * event and get emitted synchronously one after another — before this
 * test's `await` for the first message has had a chance to run its
 * continuation and attach a fresh listener for the second. A persistent
 * listener queuing every message as it arrives, regardless of whether
 * anything is currently awaiting one, has no such race.
 */
class TestClient {
  private readonly queue: ServerMessage[] = [];
  private readonly waiters: Array<(msg: ServerMessage) => void> = [];

  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString()) as ServerMessage;
      const waiter = this.waiters.shift();
      if (waiter) waiter(message);
      else this.queue.push(message);
    });
  }

  static connect(url: string, headers?: Record<string, string>): Promise<TestClient> {
    const { promise, resolve } = Promise.withResolvers<TestClient>();
    const socket = new WebSocket(url, { headers });
    socket.once('open', () => resolve(new TestClient(socket)));
    return promise;
  }

  send(message: ClientMessage): void {
    this.socket.send(JSON.stringify(message));
  }

  /** Sends a raw string frame, bypassing JSON encoding — for exercising the server's malformed-input handling. */
  sendRaw(raw: string): void {
    this.socket.send(raw);
  }

  /** Writes bytes straight to the TCP stream, past the client's own framing. */
  sendBytes(bytes: Buffer): void {
    (this.socket as unknown as { _socket: { write(data: Buffer): void } })._socket.write(bytes);
  }

  /** Resolves with the close code once the server drops the connection. */
  closed(): Promise<number> {
    const { promise, resolve } = Promise.withResolvers<number>();
    this.socket.once('close', resolve);
    return promise;
  }

  /** Resolves with the next message this client hasn't yet consumed, waiting for it to arrive if necessary. */
  next(): Promise<ServerMessage> {
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    const { promise, resolve } = Promise.withResolvers<ServerMessage>();
    this.waiters.push(resolve);
    return promise;
  }

  /** Stops reading from the network: the peer sees a connection that is open but never answers, as after a phone silently drops off WiFi. */
  pause(): void {
    this.socket.pause();
  }

  /** Drops the TCP connection without a closing handshake. */
  terminate(): void {
    this.socket.terminate();
  }

  /** Closes the socket and waits for its own close event — a near-deterministic proxy for "the server has finished processing this disconnect", since `ws` fires the client close event once the closing handshake the server participates in completes. */
  close(): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.socket.once('close', () => resolve());
    this.socket.close();
    return promise;
  }
}

describe('signaling relay', () => {
  let server: RunningServer;

  beforeEach(async () => {
    server = await startServer();
  });

  afterEach(async () => {
    await server.close();
  });

  test('joining alone gets acknowledged with no peer-joined', async () => {
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'r1', role: 'monitor' });
    await expect(monitor.next()).resolves.toEqual({ type: 'joined', role: 'monitor' });
    await monitor.close();
  });

  test('the second peer to join notifies both sides', async () => {
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'r1', role: 'monitor' });
    await monitor.next(); // joined

    const parent = await TestClient.connect(server.url);
    parent.send({ type: 'join', room: 'r1', role: 'parent', deviceId: 'dev-1' });

    await expect(parent.next()).resolves.toEqual({ type: 'joined', role: 'parent', room: 'r1' });
    await expect(parent.next()).resolves.toEqual({ type: 'peer-joined' });
    await expect(monitor.next()).resolves.toEqual({ type: 'peer-joined', deviceId: 'dev-1' });

    await monitor.close();
    await parent.close();
  });

  test('signal messages are relayed to the targeted parent, verbatim', async () => {
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'r1', role: 'monitor' });
    await monitor.next();

    const parent = await TestClient.connect(server.url);
    parent.send({ type: 'join', room: 'r1', role: 'parent', deviceId: 'dev-1' });
    await parent.next(); // joined
    await monitor.next(); // peer-joined
    await parent.next(); // peer-joined

    monitor.send({ type: 'signal', payload: { sdp: 'offer-blob' }, to: 'dev-1' });
    await expect(parent.next()).resolves.toEqual({ type: 'signal', payload: { sdp: 'offer-blob' } });

    await monitor.close();
    await parent.close();
  });

  test('a signal from the parent arrives at the monitor tagged with its deviceId', async () => {
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'r1', role: 'monitor' });
    await monitor.next();

    const parent = await TestClient.connect(server.url);
    parent.send({ type: 'join', room: 'r1', role: 'parent', deviceId: 'dev-1' });
    await parent.next();
    await monitor.next(); // peer-joined
    await parent.next(); // peer-joined

    parent.send({ type: 'signal', payload: { sdp: 'answer-blob' } });
    await expect(monitor.next()).resolves.toEqual({ type: 'signal', payload: { sdp: 'answer-blob' }, from: 'dev-1' });

    await monitor.close();
    await parent.close();
  });

  test('a signal from the monitor missing "to" is rejected', async () => {
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'r1', role: 'monitor' });
    await monitor.next();

    monitor.send({ type: 'signal', payload: { sdp: 'x' } });
    await expect(monitor.next()).resolves.toEqual({ type: 'error', message: 'invalid-message' });
  });

  test('a second monitor joining an already-occupied room is rejected', async () => {
    const monitor1 = await TestClient.connect(server.url);
    monitor1.send({ type: 'join', room: 'r1', role: 'monitor' });
    await monitor1.next();

    const monitor2 = await TestClient.connect(server.url);
    monitor2.send({ type: 'join', room: 'r1', role: 'monitor' });
    await expect(monitor2.next()).resolves.toEqual({ type: 'error', message: 'role-taken' });

    await monitor1.close();
  });

  test('a second, different-deviceId parent joins alongside the first — both connected simultaneously', async () => {
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'r1', role: 'monitor' });
    await monitor.next();

    const parentA = await TestClient.connect(server.url);
    parentA.send({ type: 'join', room: 'r1', role: 'parent', deviceId: 'dev-a' });
    await parentA.next(); // joined
    await monitor.next(); // peer-joined dev-a
    await parentA.next(); // peer-joined (monitor)

    const parentB = await TestClient.connect(server.url);
    parentB.send({ type: 'join', room: 'r1', role: 'parent', deviceId: 'dev-b' });
    await expect(parentB.next()).resolves.toEqual({ type: 'joined', role: 'parent', room: 'r1' });
    await expect(parentB.next()).resolves.toEqual({ type: 'peer-joined' });
    await expect(monitor.next()).resolves.toEqual({ type: 'peer-joined', deviceId: 'dev-b' });

    monitor.send({ type: 'signal', payload: 'for-a', to: 'dev-a' });
    monitor.send({ type: 'signal', payload: 'for-b', to: 'dev-b' });
    await expect(parentA.next()).resolves.toEqual({ type: 'signal', payload: 'for-a' });
    await expect(parentB.next()).resolves.toEqual({ type: 'signal', payload: 'for-b' });

    await monitor.close();
    await parentA.close();
    await parentB.close();
  });

  test('a join with the same deviceId as an already-connected parent replaces it silently — no peer-left/peer-joined churn', async () => {
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'r1', role: 'monitor' });
    await monitor.next();

    const parent1 = await TestClient.connect(server.url);
    parent1.send({ type: 'join', room: 'r1', role: 'parent', deviceId: 'dev-1' });
    await parent1.next();
    await monitor.next(); // peer-joined dev-1
    await parent1.next(); // peer-joined

    const parent2 = await TestClient.connect(server.url);
    parent2.send({ type: 'join', room: 'r1', role: 'parent', deviceId: 'dev-1' });
    await expect(parent2.next()).resolves.toEqual({ type: 'joined', role: 'parent', room: 'r1' });
    await expect(parent2.next()).resolves.toEqual({ type: 'peer-joined' });

    // Old socket getting superseded must not tell the monitor peer-left,
    // and no fresh peer-joined for the same deviceId either.
    const gotChurn = await Promise.race([
      monitor.next().then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
    ]);
    expect(gotChurn).toBe(false);

    // The new socket, not the old one, is now live for this deviceId.
    monitor.send({ type: 'signal', payload: 'still-here', to: 'dev-1' });
    await expect(parent2.next()).resolves.toEqual({ type: 'signal', payload: 'still-here' });

    // parent1 is not closed here: the server already closed its connection
    // when parent2 superseded it (that's what this test exercises) — its
    // 'close' event fired before a listener could ever be attached for it,
    // so awaiting a fresh TestClient.close() on it here would wait on an
    // event that will never come again.
    await monitor.close();
    await parent2.close();
  });

  test('two different rooms do not see each other\'s signals', async () => {
    const monitorA = await TestClient.connect(server.url);
    monitorA.send({ type: 'join', room: 'roomA', role: 'monitor' });
    await monitorA.next();

    const parentB = await TestClient.connect(server.url);
    parentB.send({ type: 'join', room: 'roomB', role: 'parent', deviceId: 'dev-b' });
    await parentB.next();

    monitorA.send({ type: 'signal', payload: 'hello', to: 'dev-b' });

    // Proving a negative ("parentB never receives anything") has no event to
    // await — this is the documented exception for a genuine wall-clock
    // wait: a short race against the message event is the only way to
    // observe silence, not a stand-in for a condition we could await instead.
    const gotSomething = await Promise.race([
      parentB.next().then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
    ]);
    expect(gotSomething).toBe(false);

    await monitorA.close();
    await parentB.close();
  });

  test('when a parent disconnects, the monitor is told peer-left with its deviceId', async () => {
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'r1', role: 'monitor' });
    await monitor.next();

    const parent = await TestClient.connect(server.url);
    parent.send({ type: 'join', room: 'r1', role: 'parent', deviceId: 'dev-1' });
    await parent.next();
    await monitor.next(); // peer-joined
    await parent.next(); // peer-joined

    const peerLeft = monitor.next();
    await parent.close();
    await expect(peerLeft).resolves.toEqual({ type: 'peer-left', deviceId: 'dev-1' });

    await monitor.close();
  });

  test('when the monitor disconnects, every parent is told peer-left', async () => {
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'r1', role: 'monitor' });
    await monitor.next();

    const parentA = await TestClient.connect(server.url);
    parentA.send({ type: 'join', room: 'r1', role: 'parent', deviceId: 'dev-a' });
    await parentA.next();
    await monitor.next();
    await parentA.next();

    const parentB = await TestClient.connect(server.url);
    parentB.send({ type: 'join', room: 'r1', role: 'parent', deviceId: 'dev-b' });
    await parentB.next();
    await monitor.next();
    await parentB.next();

    const leftA = parentA.next();
    const leftB = parentB.next();
    await monitor.close();
    await expect(leftA).resolves.toEqual({ type: 'peer-left' });
    await expect(leftB).resolves.toEqual({ type: 'peer-left' });

    await parentA.close();
    await parentB.close();
  });

  test('a room can be reused after both peers leave', async () => {
    const monitor1 = await TestClient.connect(server.url);
    monitor1.send({ type: 'join', room: 'r1', role: 'monitor' });
    await monitor1.next();
    await monitor1.close();

    const monitor2 = await TestClient.connect(server.url);
    monitor2.send({ type: 'join', room: 'r1', role: 'monitor' });
    await expect(monitor2.next()).resolves.toEqual({ type: 'joined', role: 'monitor' });
    await monitor2.close();
  });

  test('sending signal before joining is rejected', async () => {
    const client = await TestClient.connect(server.url);
    client.send({ type: 'signal', payload: 'x' });
    await expect(client.next()).resolves.toEqual({ type: 'error', message: 'must-join-first' });
    await client.close();
  });

  test('malformed JSON is rejected', async () => {
    const client = await TestClient.connect(server.url);
    client.sendRaw('not json');
    await expect(client.next()).resolves.toEqual({ type: 'error', message: 'invalid-message' });
    await client.close();
  });
});

describe('room TTL', () => {
  // A real (not faked) short duration: mixing Jest fake timers with real
  // socket I/O is fragile (the `ws`/net internals have their own timers),
  // so this exercises the actual wall clock at a duration short enough to
  // keep the suite fast — the documented exception for genuine timing
  // behavior, not a stand-in for an awaitable condition.
  const SHORT_TTL_MS = 60;

  test('a lone peer is disconnected with room-expired once the TTL elapses', async () => {
    const server = await startServer({ roomTtlMs: SHORT_TTL_MS });
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'r1', role: 'monitor' });
    await monitor.next(); // joined

    await expect(monitor.next()).resolves.toEqual({ type: 'error', message: 'room-expired' });

    await monitor.close();
    await server.close();
  });

  test('the TTL timer is disarmed once a second peer joins', async () => {
    const server = await startServer({ roomTtlMs: SHORT_TTL_MS });
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'r1', role: 'monitor' });
    await monitor.next();

    const parent = await TestClient.connect(server.url);
    parent.send({ type: 'join', room: 'r1', role: 'parent', deviceId: 'dev-1' });
    await parent.next();
    await monitor.next(); // peer-joined
    await parent.next(); // peer-joined

    // Outlast the TTL that would have fired had the room stayed at one peer.
    await new Promise((resolve) => setTimeout(resolve, SHORT_TTL_MS * 3));
    monitor.send({ type: 'signal', payload: 'still-alive', to: 'dev-1' });
    await expect(parent.next()).resolves.toEqual({ type: 'signal', payload: 'still-alive' });

    await monitor.close();
    await parent.close();
    await server.close();
  });

  test('a room dropping back to one peer gets a fresh TTL window', async () => {
    const server = await startServer({ roomTtlMs: SHORT_TTL_MS });
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'r1', role: 'monitor' });
    await monitor.next();

    const parent = await TestClient.connect(server.url);
    parent.send({ type: 'join', room: 'r1', role: 'parent', deviceId: 'dev-1' });
    await parent.next();
    await monitor.next(); // peer-joined
    await parent.next(); // peer-joined

    await parent.close(); // room drops back to one peer (monitor)
    await expect(monitor.next()).resolves.toEqual({ type: 'peer-left', deviceId: 'dev-1' });
    await expect(monitor.next()).resolves.toEqual({ type: 'error', message: 'room-expired' });

    await monitor.close();
    await server.close();
  });

  test('setting an alias resets the lone-side TTL instead of leaving the original window running', async () => {
    const server = await startServer({ roomTtlMs: SHORT_TTL_MS });
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'r1', role: 'monitor' });
    await monitor.next(); // joined

    // Arm a fresh alias partway through the original TTL window — this is
    // exactly the "tap to pair" moment a real Monitor does.
    await new Promise((resolve) => setTimeout(resolve, SHORT_TTL_MS * 0.6));
    monitor.send({ type: 'set-alias', alias: '123456' });
    const aliasedAtMs = Date.now();

    // Real, reproduced bug: without resetting the TTL on set-alias,
    // room-expired fires ~0.4*TTL after this point (the ORIGINAL join-based
    // window's tail end) — well under one full TTL measured from the alias
    // instead. Asserting on elapsed time, not a race against a second
    // next() call: TestClient's waiter queue is FIFO or exactly one
    // in-flight `next()` per test, so a race would leave a dangling
    // waiter that a later `next()` call can never receive (the message
    // resolves the OLDER dangling waiter instead) — a real, reproduced
    // hang this test's first draft hit.
    await expect(monitor.next()).resolves.toEqual({ type: 'error', message: 'room-expired' });
    const elapsedSinceAliasMs = Date.now() - aliasedAtMs;
    expect(elapsedSinceAliasMs).toBeGreaterThanOrEqual(SHORT_TTL_MS * 0.9);

    await monitor.close();
    await server.close();
  });
});

describe('per-IP join rate limiting', () => {
  test('further join attempts past the budget are rejected with rate-limited', async () => {
    const server = await startServer({ rateLimitMax: 3, rateLimitWindowMs: 60_000 });

    for (let i = 0; i < 3; i++) {
      const client = await TestClient.connect(server.url);
      client.send({ type: 'join', room: `room${i}`, role: 'monitor' });
      await expect(client.next()).resolves.toEqual({ type: 'joined', role: 'monitor' });
      await client.close();
    }

    const fourth = await TestClient.connect(server.url);
    fourth.send({ type: 'join', room: 'room4', role: 'monitor' });
    await expect(fourth.next()).resolves.toEqual({ type: 'error', message: 'rate-limited' });
    await fourth.close();

    await server.close();
  });

  test('the budget resets once the window elapses', async () => {
    const SHORT_WINDOW_MS = 60;
    const server = await startServer({ rateLimitMax: 1, rateLimitWindowMs: SHORT_WINDOW_MS });

    const first = await TestClient.connect(server.url);
    first.send({ type: 'join', room: 'roomA', role: 'monitor' });
    await expect(first.next()).resolves.toEqual({ type: 'joined', role: 'monitor' });
    await first.close();

    const second = await TestClient.connect(server.url);
    second.send({ type: 'join', room: 'roomB', role: 'monitor' });
    await expect(second.next()).resolves.toEqual({ type: 'error', message: 'rate-limited' });
    await second.close();

    await new Promise((resolve) => setTimeout(resolve, SHORT_WINDOW_MS * 2));

    const third = await TestClient.connect(server.url);
    third.send({ type: 'join', room: 'roomC', role: 'monitor' });
    await expect(third.next()).resolves.toEqual({ type: 'joined', role: 'monitor' });
    await third.close();

    await server.close();
  });

  test.each([
    // The proxy appends the real client last; anything before it is the client's own claim.
    ['behind a trusted proxy, each client has its own budget', true, ['203.0.113.1', '203.0.113.2'], 'joined'],
    ['behind a trusted proxy, forged earlier entries do not buy a new budget', true, ['10.0.0.1, 203.0.113.1', '10.0.0.2, 203.0.113.1'], 'error'],
    ['without a trusted proxy, the header is ignored', false, ['203.0.113.1', '203.0.113.2'], 'error'],
    ['addresses in one IPv6 /48 share a budget', true, ['2001:db8:0:1::1', '2001:DB8::2:a:b:c:d'], 'error'],
    ['different IPv6 /48s have their own', true, ['2001:db8:1::1', '2001:db8:2::1'], 'joined'],
    ['IPv4 clients of a dual-stack socket have their own', true, ['::ffff:203.0.113.1', '::ffff:203.0.113.2'], 'joined'],
    ['so do IPv4-mapped addresses written in hex', true, ['::ffff:cb00:7101', '::ffff:cb00:7102'], 'joined'],
    ['one IPv4 address shares a budget however it is written', true, ['::FFFF:203.0.113.1', '203.0.113.1'], 'error'],
    ['a hex mapped address is the same IPv4 client', true, ['0:0:0:0:0:ffff:cb00:7101', '203.0.113.1'], 'error'],
  ])('%s', async (_name, trustProxy, [firstHeader, secondHeader], outcome) => {
    const server = await startServer({ rateLimitMax: 1, trustProxy });

    const first = await TestClient.connect(server.url, { 'x-forwarded-for': firstHeader });
    first.send({ type: 'join', room: 'roomA', role: 'monitor' });
    await expect(first.next()).resolves.toMatchObject({ type: 'joined' });

    const second = await TestClient.connect(server.url, { 'x-forwarded-for': secondHeader });
    second.send({ type: 'join', room: 'roomB', role: 'monitor' });
    await expect(second.next()).resolves.toMatchObject({ type: outcome });

    // A rejected socket is already being closed by the server, so close it before anything else is awaited.
    await second.close();
    await first.close();
    await server.close();
  });
});

describe('pairing-code aliases', () => {
  let server: RunningServer;

  beforeEach(async () => {
    server = await startServer();
  });

  afterEach(async () => {
    await server.close();
  });

  test('a parent joining via a live alias resolves to the aliased room', async () => {
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'stable-1', role: 'monitor' });
    await monitor.next(); // joined

    monitor.send({ type: 'set-alias', alias: '482913' });

    const parent = await TestClient.connect(server.url);
    parent.send({ type: 'join', room: '482913', role: 'parent', deviceId: 'dev-1' });

    await expect(parent.next()).resolves.toEqual({ type: 'joined', role: 'parent', room: 'stable-1' });
    await expect(parent.next()).resolves.toEqual({ type: 'peer-joined' });
    await expect(monitor.next()).resolves.toEqual({ type: 'peer-joined', deviceId: 'dev-1' });

    await monitor.close();
    await parent.close();
  });

  test('an unknown alias falls through to literal room-name behavior, same as a wrong code', async () => {
    const parent = await TestClient.connect(server.url);
    parent.send({ type: 'join', room: '000000', role: 'parent', deviceId: 'dev-1' });
    await expect(parent.next()).resolves.toEqual({ type: 'joined', role: 'parent', room: '000000' });
    await parent.close();
  });

  test('an alias expires after its TTL — a subsequent join using it no longer resolves', async () => {
    const SHORT_ALIAS_TTL_MS = 50;
    const shortServer = await startServer({ aliasTtlMs: SHORT_ALIAS_TTL_MS });

    const monitor = await TestClient.connect(shortServer.url);
    monitor.send({ type: 'join', room: 'stable-2', role: 'monitor' });
    await monitor.next(); // joined
    monitor.send({ type: 'set-alias', alias: '111111' });

    await new Promise((resolve) => setTimeout(resolve, SHORT_ALIAS_TTL_MS + 20));

    const parent = await TestClient.connect(shortServer.url);
    parent.send({ type: 'join', room: '111111', role: 'parent', deviceId: 'dev-1' });
    // No longer aliased to stable-2 — resolves to the literal (now empty) room '111111'.
    await expect(parent.next()).resolves.toEqual({ type: 'joined', role: 'parent', room: '111111' });

    await monitor.close();
    await parent.close();
    await shortServer.close();
  });

  test('set-alias from a parent is rejected with invalid-message', async () => {
    const parent = await TestClient.connect(server.url);
    parent.send({ type: 'join', room: 'r1', role: 'parent', deviceId: 'dev-1' });
    await parent.next(); // joined

    parent.send({ type: 'set-alias', alias: '482913' });
    await expect(parent.next()).resolves.toEqual({ type: 'error', message: 'invalid-message' });
  });

  test('set-alias before joining is rejected with must-join-first', async () => {
    const socket = await TestClient.connect(server.url);
    socket.send({ type: 'set-alias', alias: '482913' });
    await expect(socket.next()).resolves.toEqual({ type: 'error', message: 'must-join-first' });
  });

  test('re-registering a different alias does not disturb resolution via the previous one until it separately expires', async () => {
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'stable-3', role: 'monitor' });
    await monitor.next(); // joined

    monitor.send({ type: 'set-alias', alias: '222222' });
    monitor.send({ type: 'set-alias', alias: '333333' });

    const parentOld = await TestClient.connect(server.url);
    parentOld.send({ type: 'join', room: '222222', role: 'parent', deviceId: 'dev-old' });
    await expect(parentOld.next()).resolves.toEqual({ type: 'joined', role: 'parent', room: 'stable-3' });

    const parentNew = await TestClient.connect(server.url);
    parentNew.send({ type: 'join', room: '333333', role: 'parent', deviceId: 'dev-new' });
    await expect(parentNew.next()).resolves.toEqual({ type: 'joined', role: 'parent', room: 'stable-3' });

    await monitor.close();
    await parentOld.close();
    await parentNew.close();
  });
});

describe('proven ids', () => {
  // From `printf 'monitor-secret' | sha256sum`, and the same for 'parent-secret'.
  const MONITOR = { room: 'se1f271b523fa3572104fa3e1ebe6284', secret: 'monitor-secret' };
  const PARENT = { deviceId: 's4c255446cdbf6d513f275f0a5d5ccfe', secret: 'parent-secret' };
  const refused = { type: 'error', message: 'wrong-secret' };
  let server: RunningServer;

  beforeEach(async () => {
    server = await startServer();
  });

  afterEach(async () => {
    await server.close();
  });

  test('a former guest cannot take the Monitor\'s place while it is away', async () => {
    const parent = await TestClient.connect(server.url);
    parent.send({ type: 'join', room: MONITOR.room, role: 'parent', deviceId: 'dev-1' });
    await parent.next(); // joined

    for (const secret of [undefined, '', 'a guess', MONITOR.room]) {
      const guest = await TestClient.connect(server.url);
      guest.send({ type: 'join', room: MONITOR.room, role: 'monitor', secret });
      await expect(guest.next()).resolves.toEqual(refused);
    }

    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', role: 'monitor', ...MONITOR });
    await expect(monitor.next()).resolves.toEqual({ type: 'joined', role: 'monitor' });
    await expect(monitor.next()).resolves.toEqual({ type: 'peer-joined', deviceId: 'dev-1' });
    // The Parent heard about the real Monitor and nobody before it.
    await expect(parent.next()).resolves.toEqual({ type: 'peer-joined' });

    await parent.close();
    await monitor.close();
  });

  test('a Monitor cannot use a Parent\'s id, nor push that Parent out', async () => {
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', role: 'monitor', ...MONITOR });
    await monitor.next(); // joined
    monitor.send({ type: 'set-alias', alias: '482913' });

    const parent = await TestClient.connect(server.url);
    parent.send({ type: 'join', room: '482913', role: 'parent', ...PARENT });
    await expect(parent.next()).resolves.toEqual({ type: 'joined', role: 'parent', room: MONITOR.room });
    await parent.next(); // peer-joined
    // The id is all the Monitor is told.
    await expect(monitor.next()).resolves.toEqual({ type: 'peer-joined', deviceId: PARENT.deviceId });

    const impostor = await TestClient.connect(server.url);
    impostor.send({ type: 'join', room: MONITOR.room, role: 'parent', deviceId: PARENT.deviceId });
    await expect(impostor.next()).resolves.toEqual(refused);

    parent.send({ type: 'signal', payload: 'still here' });
    await expect(monitor.next()).resolves.toEqual({ type: 'signal', payload: 'still here', from: PARENT.deviceId });

    await parent.close();
    await monitor.close();
  });

  test('older ids still need no secret', async () => {
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: '0123456789abcdef0123456789abcdef', role: 'monitor' });
    await expect(monitor.next()).resolves.toEqual({ type: 'joined', role: 'monitor' });
    await monitor.close();
  });

  test('refuses a secret that is not a string', async () => {
    const client = await TestClient.connect(server.url);
    client.sendRaw(JSON.stringify({ type: 'join', room: MONITOR.room, role: 'monitor', secret: ['monitor-secret'] }));
    await expect(client.next()).resolves.toEqual({ type: 'error', message: 'invalid-message' });
  });
});

describe('dead connections', () => {
  const HEARTBEAT_MS = 50;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  // Without this a Monitor that dropped off the network keeps its room, and
  // is refused with role-taken every time it comes back.
  test('a monitor that stops answering pings is dropped, freeing its room', async () => {
    const server = await startServer({ heartbeatMs: HEARTBEAT_MS });
    const dead = await TestClient.connect(server.url);
    dead.send({ type: 'join', room: 'r1', role: 'monitor' });
    await dead.next();
    dead.pause();
    await sleep(HEARTBEAT_MS * 4);

    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'r1', role: 'monitor' });
    await expect(monitor.next()).resolves.toEqual({ type: 'joined', role: 'monitor' });

    // A client that does answer survives any number of beats, and sees each one.
    await sleep(HEARTBEAT_MS * 4);
    await expect(monitor.next()).resolves.toEqual({ type: 'ping' });
    await expect(monitor.next()).resolves.toEqual({ type: 'ping' });
    const parent = await TestClient.connect(server.url);
    parent.send({ type: 'join', room: 'r1', role: 'parent', deviceId: 'dev-1' });
    let message = await monitor.next();
    while (message.type === 'ping') message = await monitor.next();
    expect(message).toEqual({ type: 'peer-joined', deviceId: 'dev-1' });

    dead.terminate();
    await monitor.close();
    await parent.close();
    await server.close();
  });

  test('a late close from an expired room does not evict the monitor that replaced it', async () => {
    const TTL_MS = 100;
    const server = await startServer({ roomTtlMs: TTL_MS });
    const stale = await TestClient.connect(server.url);
    stale.send({ type: 'join', room: 'r1', role: 'monitor' });
    await stale.next();
    stale.pause(); // never completes the closing handshake the expiry starts
    await sleep(TTL_MS * 2);

    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'r1', role: 'monitor' });
    await monitor.next();
    const parent = await TestClient.connect(server.url);
    parent.send({ type: 'join', room: 'r1', role: 'parent', deviceId: 'dev-1' });
    await parent.next(); // joined
    await parent.next(); // peer-joined

    stale.terminate();
    await sleep(50);
    monitor.send({ type: 'signal', payload: 'still-here', to: 'dev-1' });
    await expect(parent.next()).resolves.toEqual({ type: 'signal', payload: 'still-here' });

    await monitor.close();
    await parent.close();
    await server.close();
  });
});

describe('hostile clients', () => {
  let server: RunningServer;

  beforeEach(async () => {
    server = await startServer();
  });

  afterEach(async () => {
    await server.close();
  });

  async function monitorIn(room: string): Promise<TestClient> {
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room, role: 'monitor' });
    await monitor.next();
    return monitor;
  }

  /** The room a fresh parent is put in when it joins with `name`. */
  async function resolve(name: string): Promise<string | undefined> {
    const parent = await TestClient.connect(server.url);
    parent.send({ type: 'join', room: name, role: 'parent', deviceId: `probe-${name}` });
    const joined = await parent.next();
    await parent.close();
    return joined.type === 'joined' ? joined.room : undefined;
  }

  test('a protocol violation drops that client, not the relay', async () => {
    const attacker = await TestClient.connect(server.url);
    const closed = attacker.closed();
    attacker.sendBytes(Buffer.from([0x81, 0x00])); // an unmasked client frame
    await closed;

    const monitor = await monitorIn('r1');
    await monitor.close();
  });

  test('an oversized message is refused', async () => {
    const attacker = await TestClient.connect(server.url);
    const closed = attacker.closed();
    attacker.sendRaw('x'.repeat(100_000));
    await expect(closed).resolves.toBe(1009);
  });

  test("one room cannot take over another's live pairing code", async () => {
    const victim = await monitorIn('victim');
    victim.send({ type: 'set-alias', alias: '111111' });
    const attacker = await monitorIn('attacker');
    attacker.send({ type: 'set-alias', alias: '111111' });
    attacker.send({ type: 'set-alias', alias: '999999' });
    await expect(resolve('999999')).resolves.toBe('attacker'); // both were processed

    await expect(resolve('111111')).resolves.toBe('victim');

    await victim.close();
    await attacker.close();
  });

  test('a room holds only its few newest pairing codes', async () => {
    const monitor = await monitorIn('r1');
    for (const alias of ['100001', '100002', '100003', '100004']) monitor.send({ type: 'set-alias', alias });
    await expect(resolve('100004')).resolves.toBe('r1');

    await expect(resolve('100002')).resolves.toBe('r1');
    await expect(resolve('100001')).resolves.toBe('100001');

    await monitor.close();
  });

  // Parents rejoin by room id, so an alias spelled like one would capture them.
  test('only a six-digit code can be an alias', async () => {
    const attacker = await monitorIn('attacker');
    attacker.send({ type: 'set-alias', alias: 'victim-room-id' });
    await expect(attacker.next()).resolves.toEqual({ type: 'error', message: 'invalid-message' });

    await attacker.close();
  });
});

describe('payloads the relay cannot forward', () => {
  test('a signal nested too deeply to serialize is refused, and the relay carries on', async () => {
    const server = await startServer();
    const monitor = await TestClient.connect(server.url);
    monitor.send({ type: 'join', room: 'r1', role: 'monitor' });
    await monitor.next(); // joined
    const parent = await TestClient.connect(server.url);
    parent.send({ type: 'join', room: 'r1', role: 'parent', deviceId: 'dev-1' });
    await parent.next(); // joined
    await parent.next(); // peer-joined
    await monitor.next(); // peer-joined

    const depth = 30_000;
    parent.sendRaw(`{"type":"signal","payload":${'['.repeat(depth)}${']'.repeat(depth)}}`);
    await expect(parent.next()).resolves.toEqual({ type: 'error', message: 'invalid-message' });

    await expect(monitor.next()).resolves.toEqual({ type: 'peer-left', deviceId: 'dev-1' });
    await monitor.close();
    await server.close();
  });
});
