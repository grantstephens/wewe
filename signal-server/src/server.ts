import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIPv6 } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';

import { isClientMessage, ownsId, type ErrorReason, type Role, type ServerMessage } from './protocol';

/**
 * A room holds at most one Monitor and any number of Parents, each keyed by
 * deviceId. Rooms with no occupants left are deleted, so memory never grows
 * with churn.
 */
interface Room {
  monitor?: WebSocket;
  parents: Map<string, WebSocket>;
}

/** A lone side waiting for its match gets disconnected after this long — see `SignalingServerOptions.roomTtlMs`'s doc comment for why. */
const DEFAULT_ROOM_TTL_MS = 5 * 60 * 1000;

/** Default per-IP join-attempt budget — see `SignalingServerOptions.rateLimitMax`'s doc comment. */
const DEFAULT_RATE_LIMIT_MAX = 20;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60 * 1000;

/**
 * How long a registered alias stays resolvable — see `SignalingServerOptions.aliasTtlMs`'s
 * doc comment. Kept in sync with the app's own client-side invite-window timer
 * (`src/webrtc/monitorSession.ts`'s `INVITE_WINDOW_MS`) by convention, not by shared
 * code — same cross-package duplication this project already accepts for
 * `DEFAULT_ICE_SERVERS` and the wire-protocol types themselves.
 */
const DEFAULT_ALIAS_TTL_MS = 60 * 1000;

/** How often every connection is pinged — see `SignalingServerOptions.heartbeatMs`. */
const DEFAULT_HEARTBEAT_MS = 30 * 1000;

/** Live aliases one room may hold; the oldest makes way. A Monitor only ever shows one code. */
const MAX_ALIASES_PER_ROOM = 3;

/** Largest frame accepted. SDP offers are a few kilobytes; `ws` would otherwise buffer 100 MiB. */
const MAX_MESSAGE_BYTES = 64 * 1024;

export interface SignalingServerOptions {
  /**
   * How long a room may have exactly one side present (a Monitor with no
   * Parents, or one-or-more Parents with no Monitor) before every occupant
   * is disconnected with `room-expired` and the room is forgotten. Rooms are
   * now keyed by a Monitor's own persistent, unguessable room id rather than
   * the displayed pairing code (see `SetAliasMessage`), so this bounds
   * abandoned-room memory growth rather than brute-force exposure — that's
   * `aliasTtlMs`'s job now.
   */
  roomTtlMs?: number;
  /**
   * Max `join` attempts one remote address (an IPv6 /48 counts as one) may make within
   * `rateLimitWindowMs` before further attempts are rejected with
   * `rate-limited`. Raises the cost of brute-forcing the six-digit alias
   * space from "instant" to impractical for a single source.
   */
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  /**
   * Set when a reverse proxy sits in front: the rate limit then keys on the
   * last `X-Forwarded-For` entry, the one that proxy appended, instead of the
   * socket address, which would be the proxy's own for every client. Leave off
   * when clients connect directly, or they could forge the header.
   */
  trustProxy?: boolean;
  /**
   * How long a `set-alias` registration stays resolvable before a `join`
   * using it falls through to literal (almost certainly empty) room-name
   * behavior. This is the actual security boundary for how long a
   * displayed pairing code can be used to find a Monitor's room — the
   * client-side countdown UI is just a reflection of this, not the
   * enforcement.
   */
  aliasTtlMs?: number;
  /**
   * How often each connection is pinged; one that has not answered the
   * previous ping is terminated. A peer that drops off the network never
   * closes its socket, so without this it keeps its room and is refused with
   * `role-taken` when it comes back. The traffic also stops proxies closing
   * an idle connection.
   */
  heartbeatMs?: number;
}

function send(socket: WebSocket, message: ServerMessage): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function closeWithError(socket: WebSocket, message: ErrorReason): void {
  send(socket, { type: 'error', message });
  socket.close();
}

/**
 * Passes a signal on. `JSON.parse` accepts deeper nesting than
 * `JSON.stringify` can write back, and an exception escaping a socket handler
 * would end the process, so a payload that cannot be written is refused.
 */
function forward(sender: WebSocket, target: WebSocket, message: ServerMessage): void {
  try {
    send(target, message);
  } catch {
    closeWithError(sender, 'invalid-message');
  }
}

/** A fixed-window join-attempt counter per remote address. Resets once `windowMs` has elapsed since the window started. */
class JoinRateLimiter {
  private readonly windows = new Map<string, { count: number; windowStartMs: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  /** Records one join attempt from `address`; returns false once `address` has exceeded its budget for the current window. */
  attempt(address: string): boolean {
    const now = Date.now();
    const entry = this.windows.get(address);
    if (entry === undefined || now - entry.windowStartMs >= this.windowMs) {
      this.windows.set(address, { count: 1, windowStartMs: now });
      return true;
    }
    entry.count += 1;
    return entry.count <= this.max;
  }

  /** Forgets addresses whose window has elapsed, so memory does not grow with every client ever seen. */
  prune(): void {
    const now = Date.now();
    for (const [address, entry] of this.windows) {
      if (now - entry.windowStartMs >= this.windowMs) this.windows.delete(address);
    }
  }
}

/** One IPv6 customer may hold up to a /48, so its addresses count as one client. An IPv4-mapped address counts as the IPv4 one. */
function rateLimitKey(address: string): string {
  if (!isIPv6(address)) return address;
  const [head = '', tail] = address
    .replace(/%.*$/, '')
    .replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_match, a, b, c, d) =>
      [Number(a) * 256 + Number(b), Number(c) * 256 + Number(d)].map((group) => group.toString(16)).join(':'),
    )
    .split('::');
  const groups = head === '' ? [] : head.split(':');
  if (tail !== undefined) {
    const tailGroups = tail === '' ? [] : tail.split(':');
    while (groups.length + tailGroups.length < 8) groups.push('0');
    groups.push(...tailGroups);
  }
  const values = groups.map((group) => parseInt(group, 16));
  if (values.slice(0, 5).every((value) => value === 0) && values[5] === 0xffff) {
    return values.slice(6).flatMap((value) => [value >> 8, value & 0xff]).join('.');
  }
  return values
    .slice(0, 3)
    .map((value) => value.toString(16))
    .join(':');
}

/** The address a join is counted against — see `SignalingServerOptions.trustProxy`. */
function clientAddress(request: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    // Node joins repeated X-Forwarded-For headers into one comma-separated string.
    const forwarded = request.headers['x-forwarded-for'] as string | undefined;
    const last = forwarded?.slice(forwarded.lastIndexOf(',') + 1).trim();
    if (last) return last;
  }
  return request.socket.remoteAddress ?? 'unknown';
}

/**
 * attachSignalingServer wires the relay's room logic onto a `ws` server.
 * Exported separately from `main` so tests can attach it to an ephemeral
 * port instead of whatever PORT the process would otherwise bind, and so
 * they can pass short TTL/rate-limit values instead of the production
 * defaults.
 */
export function attachSignalingServer(wss: WebSocketServer, options: SignalingServerOptions = {}): void {
  const roomTtlMs = options.roomTtlMs ?? DEFAULT_ROOM_TTL_MS;
  const aliasTtlMs = options.aliasTtlMs ?? DEFAULT_ALIAS_TTL_MS;
  const rateLimiter = new JoinRateLimiter(
    options.rateLimitMax ?? DEFAULT_RATE_LIMIT_MAX,
    options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS,
  );

  const rooms = new Map<string, Room>();
  const roomTimers = new Map<string, NodeJS.Timeout>();
  // alias -> the real room name it currently resolves to. A Parent joining
  // with `room` matching a live key here lands in that room instead,
  // transparently. Cleared per-alias by its own TTL timer, never by a
  // Monitor's own disconnect — a stale alias pointing at a since-vacated
  // room just resolves to an empty room that behaves exactly like a
  // wrong/expired code, so there's nothing to clean up eagerly.
  const aliases = new Map<string, string>();
  const aliasTimers = new Map<string, NodeJS.Timeout>();
  // room -> its live aliases, oldest first.
  const roomAliases = new Map<string, Set<string>>();
  wss.options.maxPayload = MAX_MESSAGE_BYTES;
  // Sockets that have been replaced by a same-deviceId reconnect before
  // they finished closing on their own — their close handler must not run
  // the normal room-cleanup logic, or it would delete the *new* socket's
  // room membership out from under it (both entries live under the same
  // deviceId key; the close handler only knows "my deviceId", not "am I
  // still the current socket for it").
  const supersededSockets = new WeakSet<WebSocket>();

  /** Sockets heard from since the last heartbeat. */
  const alive = new WeakSet<WebSocket>();
  const heartbeat = setInterval(() => {
    rateLimiter.prune();
    for (const socket of wss.clients) {
      if (alive.delete(socket)) {
        socket.ping();
        send(socket, { type: 'ping' });
      } else {
        socket.terminate();
      }
    }
  }, options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
  heartbeat.unref?.();
  wss.on('close', () => clearInterval(heartbeat));

  function clearRoomTimer(roomName: string): void {
    const timer = roomTimers.get(roomName);
    if (timer !== undefined) {
      clearTimeout(timer);
      roomTimers.delete(roomName);
    }
  }

  function dropAlias(alias: string): void {
    const timer = aliasTimers.get(alias);
    if (timer !== undefined) {
      clearTimeout(timer);
      aliasTimers.delete(alias);
    }
    const roomName = aliases.get(alias);
    if (roomName === undefined) return;
    aliases.delete(alias);
    const held = roomAliases.get(roomName);
    held?.delete(alias);
    if (held?.size === 0) roomAliases.delete(roomName);
  }

  /** Points `alias` at `roomName`, unless another room's registration of it is still live. */
  function registerAlias(alias: string, roomName: string): void {
    const owner = aliases.get(alias);
    if (owner !== undefined && owner !== roomName) return;
    dropAlias(alias);
    const held = roomAliases.get(roomName) ?? new Set<string>();
    const [oldest] = held;
    if (oldest !== undefined && held.size >= MAX_ALIASES_PER_ROOM) dropAlias(oldest);
    held.add(alias);
    roomAliases.set(roomName, held);
    aliases.set(alias, roomName);
    const timer = setTimeout(() => dropAlias(alias), aliasTtlMs);
    timer.unref?.();
    aliasTimers.set(alias, timer);
  }

  function occupants(room: Room): WebSocket[] {
    const list = [...room.parents.values()];
    if (room.monitor !== undefined) list.push(room.monitor);
    return list;
  }

  /** Called whenever a room's occupancy might have changed — arms the TTL only when exactly one side (Monitor alone, or Parent(s) alone) is present; disarms it once both sides are present or the room is empty (empty rooms are deleted outright, not timed). */
  function rearmRoomTimer(roomName: string, room: Room): void {
    clearRoomTimer(roomName);
    const hasMonitor = room.monitor !== undefined;
    const hasAnyParent = room.parents.size > 0;
    if (hasMonitor === hasAnyParent) return; // both present (matched) or both absent (empty)

    const timer = setTimeout(() => {
      roomTimers.delete(roomName);
      const current = rooms.get(roomName);
      if (current === undefined) return;
      for (const socket of occupants(current)) {
        closeWithError(socket, 'room-expired');
      }
      rooms.delete(roomName);
    }, roomTtlMs);
    // A lone side's TTL timer must never keep the process alive on its own.
    timer.unref?.();
    roomTimers.set(roomName, timer);
  }

  wss.on('connection', (socket, request: IncomingMessage) => {
    const remoteAddress = rateLimitKey(clientAddress(request, options.trustProxy ?? false));
    let joinedRoom: string | null = null;
    let joinedRole: Role | null = null;
    let joinedDeviceId: string | null = null;

    alive.add(socket);
    socket.on('pong', () => alive.add(socket));

    // `ws` reports protocol violations here and closes the socket itself; an
    // unhandled 'error' would instead take the whole process down.
    socket.on('error', () => {});

    socket.on('message', (raw) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString());
      } catch {
        closeWithError(socket, 'invalid-message');
        return;
      }
      if (!isClientMessage(parsed)) {
        closeWithError(socket, 'invalid-message');
        return;
      }

      if (parsed.type === 'join') {
        if (joinedRoom !== null) {
          closeWithError(socket, 'invalid-message');
          return;
        }
        if (!rateLimiter.attempt(remoteAddress)) {
          closeWithError(socket, 'rate-limited');
          return;
        }
        const claimedId = parsed.role === 'monitor' ? parsed.room : (parsed.deviceId as string);
        if (!ownsId(claimedId, parsed.secret)) {
          closeWithError(socket, 'wrong-secret');
          return;
        }

        // A Monitor always joins its own room name directly — aliasing only
        // ever applies to a Parent's incoming `room` value.
        const resolvedRoomName = parsed.role === 'parent' ? (aliases.get(parsed.room) ?? parsed.room) : parsed.room;
        const room = rooms.get(resolvedRoomName) ?? { parents: new Map<string, WebSocket>() };
        rooms.set(resolvedRoomName, room);

        if (parsed.role === 'monitor') {
          if (room.monitor !== undefined) {
            closeWithError(socket, 'role-taken');
            return;
          }
          room.monitor = socket;
          joinedRoom = resolvedRoomName;
          joinedRole = 'monitor';
          rearmRoomTimer(resolvedRoomName, room);

          send(socket, { type: 'joined', role: 'monitor' });
          for (const [deviceId, parentSocket] of room.parents) {
            send(socket, { type: 'peer-joined', deviceId });
            send(parentSocket, { type: 'peer-joined' });
          }
          return;
        }

        // role === 'parent'; isClientMessage guarantees deviceId is a string here.
        const deviceId = parsed.deviceId as string;
        const existing = room.parents.get(deviceId);
        if (existing !== undefined && existing !== socket) {
          supersededSockets.add(existing);
          existing.close();
        }
        room.parents.set(deviceId, socket);
        joinedRoom = resolvedRoomName;
        joinedRole = 'parent';
        joinedDeviceId = deviceId;
        rearmRoomTimer(resolvedRoomName, room);

        send(socket, { type: 'joined', role: 'parent', room: resolvedRoomName });
        if (room.monitor !== undefined) {
          send(socket, { type: 'peer-joined' });
          // Only a genuinely new device needs telling the Monitor about —
          // a reconnect's deviceId is already known to it.
          if (existing === undefined) {
            send(room.monitor, { type: 'peer-joined', deviceId });
          }
        }
        return;
      }

      if (parsed.type === 'set-alias') {
        if (joinedRoom === null || joinedRole === null) {
          closeWithError(socket, 'must-join-first');
          return;
        }
        if (joinedRole !== 'monitor') {
          closeWithError(socket, 'invalid-message');
          return;
        }
        registerAlias(parsed.alias, joinedRoom);
        // Real, reproduced bug: a lone Monitor arming a fresh pairing code
        // is exactly the signal that this room is NOT abandoned — but
        // without this, the room's TTL (rearmed only on join) just kept
        // counting down from whenever it was last (re)joined, regardless
        // of the Monitor actively tapping to pair. A code could be shown,
        // get displayed to a user, and have the room it points at torn
        // down seconds later with nobody ever having a chance to use it.
        const room = rooms.get(joinedRoom);
        if (room !== undefined) {
          rearmRoomTimer(joinedRoom, room);
        }
        return;
      }

      // type === 'signal'
      if (joinedRoom === null || joinedRole === null) {
        closeWithError(socket, 'must-join-first');
        return;
      }
      const room = rooms.get(joinedRoom);
      if (room === undefined) return;

      if (joinedRole === 'monitor') {
        if (parsed.to === undefined) {
          closeWithError(socket, 'invalid-message');
          return;
        }
        const target = room.parents.get(parsed.to);
        if (target !== undefined) {
          forward(socket, target, { type: 'signal', payload: parsed.payload });
        }
        return;
      }

      // joinedRole === 'parent': the only possible recipient is the Monitor.
      if (room.monitor !== undefined) {
        forward(socket, room.monitor, { type: 'signal', payload: parsed.payload, from: joinedDeviceId as string });
      }
    });

    socket.on('close', () => {
      if (supersededSockets.has(socket)) return;
      if (joinedRoom === null || joinedRole === null) return;
      const room = rooms.get(joinedRoom);
      if (room === undefined) return;

      if (joinedRole === 'monitor') {
        // The room may have expired and been taken again since: this close
        // must not evict the Monitor that holds it now.
        if (room.monitor !== socket) return;
        delete room.monitor;
        for (const parentSocket of room.parents.values()) {
          send(parentSocket, { type: 'peer-left' });
        }
      } else {
        const deviceId = joinedDeviceId as string;
        // Guard against the same reconnect race from this direction too: if
        // a newer socket already took over this deviceId, this stale
        // close must not delete its (unrelated) current entry.
        if (room.parents.get(deviceId) === socket) {
          room.parents.delete(deviceId);
          if (room.monitor !== undefined) {
            send(room.monitor, { type: 'peer-left', deviceId });
          }
        }
      }

      if (room.monitor === undefined && room.parents.size === 0) {
        clearRoomTimer(joinedRoom);
        rooms.delete(joinedRoom);
      } else {
        rearmRoomTimer(joinedRoom, room);
      }
    });
  });
}

/**
 * Plain HTTP requests, which share the port with the WebSocket upgrade: `/health` for uptime
 * monitors, 404 for anything else so no request is left hanging.
 */
export function handleHttpRequest(request: IncomingMessage, response: ServerResponse): void {
  const healthy = request.url === '/health';
  response.writeHead(healthy ? 200 : 404, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ status: healthy ? 'ok' : 'not-found' }));
}

/** Only runs when this file is executed directly (`npm start`), not when imported by tests. */
if (require.main === module) {
  const port = Number(process.env.PORT ?? 8787);
  const httpServer = createServer(handleHttpRequest);
  const wss = new WebSocketServer({ server: httpServer });
  attachSignalingServer(wss, { trustProxy: process.env.TRUST_PROXY === 'true' });
  httpServer.listen(port, () => {
    // eslint-disable-next-line no-console
    console.log(`wewe-signal-server listening on :${port}`);
  });
}
