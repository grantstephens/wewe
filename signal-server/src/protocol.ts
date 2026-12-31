/** See README.md for the full wire-protocol contract this file types. */
import { createHash } from 'node:crypto';

export type Role = 'monitor' | 'parent';

export interface JoinMessage {
  type: 'join';
  room: string;
  role: Role;
  /** Required when role is 'parent' — identifies this specific device across reconnects. Not used for 'monitor' (a room only ever has one). */
  deviceId?: string;
  /** Proves the sender owns the id it joins under: `room` for a Monitor, `deviceId` for a Parent. Required when that id is a proven one — see `ownsId`. */
  secret?: string;
}

export interface SignalMessage {
  type: 'signal';
  payload: unknown;
  /** Which Parent to route to. Required from the Monitor (which may have several Parents connected); omitted from a Parent (there's only one Monitor to reach). */
  to?: string;
}

export interface SetAliasMessage {
  type: 'set-alias';
  /** A short-lived name that currently resolves to the sender's own room — see server.ts's alias map. Monitor-only. */
  alias: string;
}

export type ClientMessage = JoinMessage | SignalMessage | SetAliasMessage;

export interface JoinedMessage {
  type: 'joined';
  role: Role;
  /** The room this join actually resolved to. Always present for role 'parent' (whether `room` on the way in was a live alias or already the real room name); never present for role 'monitor' (a Monitor always joins its own room directly — no aliasing applies to its own join). */
  room?: string;
}

export interface PeerJoinedMessage {
  type: 'peer-joined';
  /** Present only in the message sent to the Monitor, identifying which Parent joined. Absent in the message sent to a Parent (it only ever has the Monitor as a peer). */
  deviceId?: string;
}

export interface PeerLeftMessage {
  type: 'peer-left';
  /** Same deviceId convention as PeerJoinedMessage. */
  deviceId?: string;
}

/** Sent with every heartbeat: WebSocket's own ping frames are invisible to app code, which needs to notice when they stop. */
export interface PingMessage {
  type: 'ping';
}

export type ErrorReason =
  | 'role-taken'
  | 'must-join-first'
  | 'invalid-message'
  | 'room-expired'
  | 'rate-limited'
  | 'wrong-secret';

export interface ErrorMessage {
  type: 'error';
  message: ErrorReason;
}

export interface ServerSignalMessage {
  type: 'signal';
  payload: unknown;
  /** The sending Parent's deviceId, present only in messages delivered to the Monitor. */
  from?: string;
}

export type ServerMessage =
  | JoinedMessage
  | PeerJoinedMessage
  | PeerLeftMessage
  | ErrorMessage
  | ServerSignalMessage
  | PingMessage;

/** An alias is a displayed pairing code. Anything looser could be spelled like another Monitor's room id and capture its Parents' rejoins. */
const ALIAS_PATTERN = /^\d{6}$/;

/** The shape of an id made from a secret. Ids from clients that have none are plain hex, so no `s` can lead them. */
const PROVEN_ID_PATTERN = /^s[0-9a-f]{31}$/;

/**
 * Whether a client may join under `id`. A proven id is `s` and the first 31 hex
 * digits of its owner's secret's SHA-256, so the peers who are told the id
 * cannot use it, and the relay can check a claim without storing anything.
 * 32 characters is as long as an ESP32 Monitor can hold.
 */
export function ownsId(id: string, secret: string | undefined): boolean {
  if (!PROVEN_ID_PATTERN.test(id)) return true;
  return secret !== undefined && id === `s${createHash('sha256').update(secret).digest('hex').slice(0, 31)}`;
}

/** True iff `value` is a well-formed ClientMessage; narrows the parsed JSON before it's trusted. */
export function isClientMessage(value: unknown): value is ClientMessage {
  if (typeof value !== 'object' || value === null || !('type' in value)) return false;
  const v = value as { type: unknown };
  if (v.type === 'join') {
    const j = value as Partial<JoinMessage>;
    if (typeof j.room !== 'string' || j.room.length === 0) return false;
    if (j.role !== 'monitor' && j.role !== 'parent') return false;
    if (j.role === 'parent' && typeof j.deviceId !== 'string') return false;
    if (j.secret !== undefined && typeof j.secret !== 'string') return false;
    return true;
  }
  if (v.type === 'signal') {
    if (!('payload' in value)) return false;
    const s = value as Partial<SignalMessage>;
    return s.to === undefined || typeof s.to === 'string';
  }
  if (v.type === 'set-alias') {
    const a = value as Partial<SetAliasMessage>;
    return typeof a.alias === 'string' && ALIAS_PATTERN.test(a.alias);
  }
  return false;
}
