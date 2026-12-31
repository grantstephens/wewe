import { Backoff } from '../domain/backoff';
import type { ClientMessage, Role, ServerMessage } from './protocol';

/** How long a relay that pings every 30 seconds may stay quiet before the connection counts as dead. */
const PING_TIMEOUT_MS = 75_000;

/**
 * The subset of the WebSocket API this client needs, as an interface rather
 * than the global `WebSocket` type — lets tests inject an in-memory fake and
 * drive reconnect behavior deterministically instead of depending on a real
 * socket and real wall-clock retries.
 */
export interface WebSocketLike {
  onopen: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
  send(data: string): void;
  close(): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

function defaultWebSocketFactory(url: string): WebSocketLike {
  return new WebSocket(url) as unknown as WebSocketLike;
}

export interface SignalingHandlers {
  /** deviceId is present only when this client is the Monitor (identifying which Parent joined) — see protocol.ts's PeerJoinedMessage doc. */
  onPeerJoined?: (deviceId?: string) => void;
  /** Same deviceId convention as onPeerJoined. */
  onPeerLeft?: (deviceId?: string) => void;
  /** from is present only when this client is the Monitor (identifying which Parent sent it). */
  onSignal?: (payload: unknown, from?: string) => void;
  /** Fires on a relay-reported error or a socket-level failure; the connection is not usable afterward. */
  onError?: (message: string) => void;
  /** Fires when the underlying socket closes for any reason, including a clean one. */
  onClose?: () => void;
  /** Fires each time a retry is scheduled after an unexpected disconnect — never after `close()` was called explicitly. */
  onReconnecting?: (attempt: number, delayMs: number) => void;
  /** Fires once a retry successfully joins the room. Never fires for a first attempt that succeeds. */
  onReconnected?: () => void;
  /** Fires on every successful join (initial and each reconnect) with the room the relay actually resolved to — present for a Parent (whether it arrived via a live alias or a room name that was already real), undefined for a Monitor. */
  onJoined?: (room?: string) => void;
}

/**
 * SignalingClient is the app-side half of `signal-server`'s room protocol:
 * join a room under a role, then exchange opaque `signal` payloads (SDP/ICE)
 * with whichever peer holds the other role. It never interprets those
 * payloads — that's `PeerSession`'s job — so the same client works
 * unchanged for both the Monitor and Parent roles.
 *
 * An unexpected disconnect (relay restart, WiFi blip) retries with
 * exponential backoff (`Backoff`) until `close()` is called explicitly —
 * without this, a dropped relay connection would silently end the session
 * with no path back to a working call.
 */
export class SignalingClient {
  private socket: WebSocketLike | null = null;
  private explicitlyClosed = false;
  /** Whether `socket` can be written to: React Native's `send` throws while a socket is still connecting. */
  private open = false;
  private reconnectAttempt = 0;
  private readonly backoff = new Backoff();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private room = '';
  private role: Role = 'parent';
  private deviceId: string | undefined;
  private secret: string | undefined;
  private handlers: SignalingHandlers = {};

  constructor(
    private readonly url: string,
    private readonly webSocketFactory: WebSocketFactory = defaultWebSocketFactory,
  ) {}

  /**
   * Opens the connection and joins `room` under `role` (with `deviceId` when role is 'parent').
   * `secret` is what `room` (Monitor) or `deviceId` (Parent) was derived from, if anything.
   * Resolves once the relay acknowledges the join.
   */
  connect(room: string, role: Role, handlers: SignalingHandlers, deviceId?: string, secret?: string): Promise<void> {
    this.room = room;
    this.role = role;
    this.deviceId = deviceId;
    this.secret = secret;
    this.handlers = handlers;
    this.explicitlyClosed = false;
    return this.attemptConnect();
  }

  private attemptConnect(): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const socket = this.webSocketFactory(this.url);
    this.socket = socket;
    let joined = false;

    socket.onopen = () => {
      this.open = true;
      this.send({ type: 'join', room: this.room, role: this.role, deviceId: this.deviceId, secret: this.secret });
    };

    socket.onmessage = (event) => {
      let message: ServerMessage;
      try {
        message = JSON.parse(event.data) as ServerMessage;
      } catch {
        return;
      }
      switch (message.type) {
        case 'joined': {
          joined = true;
          this.backoff.reset();
          const retried = this.reconnectAttempt > 0;
          this.reconnectAttempt = 0;
          // Real, reproduced bug: a Parent's `room` argument is often a
          // pairing-code alias (60s TTL on the relay), not the Monitor's
          // real, stable room id. Without this, an automatic reconnect
          // more than ~60s after the original join keeps retrying that
          // same now-expired alias forever — the relay falls through to
          // literal-room-name behavior (same as a wrong code) and the
          // reconnect silently never lands, with no error surfaced beyond
          // it just never coming back. `message.room` is the relay's own
          // resolved room (present for a Parent, see onJoined's doc
          // comment) — once we have it, every later reconnect attempt
          // should use it instead of the original alias.
          if (message.room !== undefined) this.room = message.room;
          if (retried) this.handlers.onReconnected?.();
          this.handlers.onJoined?.(message.room);
          resolve();
          break;
        }
        case 'peer-joined':
          this.handlers.onPeerJoined?.(message.deviceId);
          break;
        case 'peer-left':
          this.handlers.onPeerLeft?.(message.deviceId);
          break;
        case 'signal':
          this.handlers.onSignal?.(message.payload, message.from);
          break;
        case 'ping':
          // Armed by the first ping, since older relays send none. A network
          // that goes away does not close the socket, so nothing else would tell.
          this.cancelPingTimeout();
          this.pingTimer = setTimeout(() => this.rejoin(), PING_TIMEOUT_MS);
          break;
        case 'error':
          this.handlers.onError?.(message.message);
          if (!joined) reject(new Error(message.message));
          break;
      }
    };

    socket.onerror = () => {
      this.handlers.onError?.('socket-error');
      if (!joined) reject(new Error('socket-error'));
    };

    socket.onclose = () => {
      this.open = false;
      this.cancelPingTimeout();
      this.handlers.onClose?.();
      if (!this.explicitlyClosed) this.scheduleReconnect();
    };

    return promise;
  }

  private cancelPingTimeout(): void {
    if (this.pingTimer !== null) clearTimeout(this.pingTimer);
    this.pingTimer = null;
  }

  private scheduleReconnect(): void {
    this.reconnectAttempt += 1;
    const delayMs = this.backoff.nextDelayMs();
    this.handlers.onReconnecting?.(this.reconnectAttempt, delayMs);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      // Rejection here just means this attempt failed; onclose above
      // schedules the next one, so there is nothing further to do with it.
      this.attemptConnect().catch(() => {});
    }, delayMs);
  }

  /**
   * Leaves the room and joins it again on a new socket, after the usual retry
   * delay. No-op unless the socket is open: otherwise a retry is already under way.
   */
  rejoin(): void {
    if (!this.open) return;
    this.cancelPingTimeout();
    const socket = this.socket!;
    // On a dead network `close` can take a minute to report back.
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    socket.close();
    this.open = false;
    this.scheduleReconnect();
  }

  /** Sends an opaque signaling payload (an SDP description or an ICE candidate) to the other peer in the room. `to` is required when this client is the Monitor (routing to a specific Parent); omitted otherwise. */
  sendSignal(payload: unknown, to?: string): void {
    this.send({ type: 'signal', payload, to });
  }

  /** Registers `alias` as a short-lived name for this client's own room — Monitor-only; the relay rejects it from a Parent. */
  setAlias(alias: string): void {
    this.send({ type: 'set-alias', alias });
  }

  /** Drops the message unless the socket is open; callers re-establish their state on reconnect. */
  private send(message: ClientMessage): void {
    if (this.open) this.socket?.send(JSON.stringify(message));
  }

  close(): void {
    this.explicitlyClosed = true;
    this.open = false;
    this.cancelPingTimeout();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.socket?.close();
    this.socket = null;
  }
}
