import { mediaDevices, RTCPeerConnection } from 'react-native-webrtc';
import type { MediaStream } from 'react-native-webrtc';

import { provenId } from '../platform/secrets';
import {
  handleIncomingSdp,
  IceCandidateQueue,
  isCandidateSignal,
  isInviteCodeSignal,
  isMonitorNameSignal,
  isRejectedSignal,
  isSdpSignal,
} from './peerConnectionHelpers';
import { DEFAULT_ICE_SERVERS } from './rtcConfig';
import { SignalingClient } from './signalingClient';

/** What getRemoteAudioLevel reports when nothing is arriving at all. */
const SILENCE_DB = -120;

/** How long a connection may take once the Monitor is known to be in the room, before asking for a new one. */
const REJOIN_AFTER_MS = 20_000;

export interface ParentSessionOptions {
  signalingUrl: string;
  /** The relay room to join — either a still-live rotating pairing code (first-time pairing) or a Monitor's stable, persistent roomId (every reconnect after that). ParentSession treats both identically; only the caller knows which kind of value this is. */
  room: string;
  /** This install's persistent device identifier — see src/domain/deviceId.ts. Lets the Monitor recognize a reconnect versus a new device. Unused when there is a `deviceSecret`. */
  deviceId: string;
  /** See PairedMonitor.deviceSecret. */
  deviceSecret?: string;
  iceServers?: RTCIceServer[];
}

export interface ParentSessionEvents {
  onConnectionStateChange?: (state: string) => void;
  /** Fires once the monitor's audio track arrives; react-native-webrtc routes it to the device speaker automatically, this is for UI state only. */
  onRemoteStream?: (stream: MediaStream) => void;
  /** Fires each time the signaling connection retries after an unexpected drop. */
  onSignalingReconnecting?: (attempt: number) => void;
  /** Fires once a signaling retry successfully rejoins the room. */
  onSignalingReconnected?: () => void;
  /** Fires on a relay-reported error (e.g. "room-expired") or a socket-level failure — see SignalingClient.onError. */
  onError?: (message: string) => void;
  /** Fires when the Monitor rejects this device — not yet authorized, and invite mode wasn't open at the time. Retrying later (e.g. once someone opens invite mode) can still succeed. */
  onRejected?: (reason: string) => void;
  /** Fires on every successful join (initial and each reconnect) with the room the relay actually resolved `options.room` to — this is how a Parent learns the Monitor's stable roomId, whether `options.room` was a live alias or already the real thing. */
  onRoomResolved?: (room: string) => void;
  /** Fires when the Monitor sends the currently-live pairing code after this Parent asked to invite a listener (see `setInviteMode`) — null means the invite window closed. */
  onInviteCode?: (code: string | null) => void;
  /** Fires once, as soon as the Monitor first tells this Parent its display name (right after being accepted), and again every time the Monitor's name changes — from its own screen or any connected Parent's rename request, this Parent's own included. */
  onMonitorNameChanged?: (name: string) => void;
}

/**
 * ParentSession is the "I'm listening" side: it never has its own media to
 * offer at connect time, so it always answers the monitor's initial offer
 * rather than initiating. It can still become an offerer later — see
 * `startTalking` — because `handleIncomingSdp` decides what to do with an
 * incoming description from its `type`, not from which side historically
 * went first.
 */
export class ParentSession {
  private readonly signaling: SignalingClient;
  private readonly iceQueue = new IceCandidateQueue();
  private pc: RTCPeerConnection | null = null;
  private talkStream: MediaStream | null = null;
  private lastPacketsReceived: number | null = null;
  /** Whether the talk button is down, as distinct from whether the mic is ready yet. */
  private wantsTalk = false;
  private talkSetup: Promise<void> | null = null;
  private rejoinTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly options: ParentSessionOptions,
    private readonly events: ParentSessionEvents = {},
  ) {
    this.signaling = new SignalingClient(options.signalingUrl);
  }

  async start(): Promise<void> {
    const { deviceSecret } = this.options;
    let { deviceId } = this.options;
    if (deviceSecret !== undefined) {
      deviceId = await provenId(deviceSecret);
      if (this.stopped) return;
    }
    this.setupPeerConnection();
    await this.signaling.connect(
      this.options.room,
      'parent',
      {
        onPeerJoined: () => this.expectConnection(),
        onPeerLeft: () => {
          this.cancelRejoin();
          this.teardownPeerConnection();
          // close() reports 'closed' at most, and teardown stops listening.
          this.events.onConnectionStateChange?.('disconnected');
        },
        onSignal: (payload) => {
          this.handleSignal(payload).catch(() => {});
        },
        onReconnecting: (attempt) => this.events.onSignalingReconnecting?.(attempt),
        onReconnected: () => this.events.onSignalingReconnected?.(),
        onError: (message) => this.events.onError?.(message),
        onJoined: (room) => {
          if (room !== undefined) this.events.onRoomResolved?.(room);
        },
      },
      deviceId,
      deviceSecret,
    );
  }

  /** Asks the Monitor to open or close invite mode on this Parent's behalf — only honored if the Monitor still considers this deviceId connected (see MonitorSession.handleSignal). */
  setInviteMode(open: boolean): void {
    this.signaling.sendSignal({ inviteMode: open ? 'open' : 'closed' });
  }

  /** Asks the Monitor to bypass its noise gate on this Parent's behalf (true = start listening, false = stop) — only honored if the Monitor still considers this deviceId connected (see MonitorSession.handleSignal / wewe_monitor.cpp's on_signal). */
  setListenRequest(listening: boolean): void {
    this.signaling.sendSignal({ listenRequest: listening });
  }

  /** Asks the Monitor to rename itself — only honored if the Monitor still considers this deviceId connected. The confirmed new name arrives back via onMonitorNameChanged, same as any other rename (see MonitorSession.renameSelf). */
  renameMonitor(name: string): void {
    this.signaling.sendSignal({ setMonitorName: name });
  }

  /**
   * Push-to-talk. The mic is requested once, lazily, on the first call —
   * that first call also triggers the one renegotiation ever needed to add
   * the talk-back track. Every call after that just toggles `enabled`,
   * exactly like `MonitorSession.setGateOpen`, and costs no renegotiation.
   *
   * Resolves true if the mic is now transmitting, false if `stopTalking` (or
   * `stop`) got there first.
   */
  async startTalking(): Promise<boolean> {
    this.wantsTalk = true;
    if (this.talkStream) {
      for (const track of this.talkStream.getAudioTracks()) track.enabled = true;
    } else {
      this.talkSetup ??= this.addTalkTrack().finally(() => {
        this.talkSetup = null;
      });
      await this.talkSetup;
    }
    return this.wantsTalk;
  }

  stopTalking(): void {
    this.wantsTalk = false;
    for (const track of this.talkStream?.getAudioTracks() ?? []) track.enabled = false;
  }

  private async addTalkTrack(): Promise<void> {
    const stream = (await mediaDevices.getUserMedia({ audio: true })) as MediaStream;
    if (this.stopped) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    // The button may already be up: this waits on a permission dialog the first time.
    for (const track of stream.getAudioTracks()) track.enabled = this.wantsTalk;
    const pc = this.pc ?? this.setupPeerConnection();
    this.talkStream = stream;
    for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.signaling.sendSignal({ sdp: { sdp: offer.sdp, type: offer.type } });
  }

  /**
   * Reads the inbound audio level from the standard WebRTC stats API
   * (`RTCInboundRtpStreamStats.audioLevel`, 0–1 linear) and converts it to
   * dBFS so it composes with `NoiseGate`/`CryAlertClassifier`, both of
   * which work in dB. Returns null before any inbound-rtp stats exist yet
   * (nothing has arrived) or once the connection is gone, and SILENCE_DB
   * when no packet has arrived since the previous call: the ESP32 Monitor
   * sends none while its gate is closed.
   */
  async getRemoteAudioLevel(): Promise<number | null> {
    if (!this.pc) return null;
    const report: Map<string, Record<string, unknown>> = await this.pc.getStats();
    for (const stats of report.values()) {
      if (stats['type'] === 'inbound-rtp' && stats['kind'] === 'audio' && typeof stats['audioLevel'] === 'number') {
        const packets = stats['packetsReceived'];
        if (typeof packets === 'number') {
          const stalled = packets === this.lastPacketsReceived;
          this.lastPacketsReceived = packets;
          if (stalled) return SILENCE_DB;
        }
        const linear = Math.max(stats['audioLevel'] as number, 1e-6);
        return 20 * Math.log10(linear);
      }
    }
    return null;
  }

  stop(): void {
    this.stopped = true;
    this.wantsTalk = false;
    this.cancelRejoin();
    this.teardownPeerConnection();
    for (const track of this.talkStream?.getTracks() ?? []) track.stop();
    this.talkStream = null;
    this.signaling.close();
  }

  /**
   * The Monitor offers a connection only when this device joins, so if none
   * comes of it, or it fails while the relay stays reachable, nothing else
   * would ever start another.
   */
  private expectConnection(): void {
    this.cancelRejoin();
    this.rejoinTimer = setTimeout(() => {
      this.rejoinTimer = null;
      if (this.pc?.connectionState !== 'connected') this.signaling.rejoin();
    }, REJOIN_AFTER_MS);
  }

  private cancelRejoin(): void {
    if (this.rejoinTimer !== null) clearTimeout(this.rejoinTimer);
    this.rejoinTimer = null;
  }

  private setupPeerConnection(): RTCPeerConnection {
    if (this.pc) return this.pc;

    const pc = new RTCPeerConnection({ iceServers: this.options.iceServers ?? DEFAULT_ICE_SERVERS });

    pc.onicecandidate = (event: { candidate: { candidate: string; sdpMLineIndex?: number | null; sdpMid?: string | null } | null }) => {
      if (event.candidate) {
        this.signaling.sendSignal({ candidate: event.candidate });
      }
    };
    pc.onconnectionstatechange = () => {
      this.events.onConnectionStateChange?.(pc.connectionState);
      if (pc.connectionState === 'failed') {
        this.cancelRejoin();
        this.signaling.rejoin();
      }
    };
    pc.ontrack = (event: { streams: MediaStream[] }) => {
      const stream = event.streams[0];
      if (stream) this.events.onRemoteStream?.(stream);
    };

    // A fresh offer tears down and replaces `pc` outright (see
    // handleSignal's comment) whenever the Monitor restarts — including
    // mid-talk. The talk-back track itself survives that (only `pc` is
    // discarded, never `talkStream`), but a brand-new RTCPeerConnection
    // starts with no tracks on it; without re-adding it here, the next
    // answer this side sends silently omits talk-back, and push-to-talk
    // looks like it's working (UI still says "talking") while transmitting
    // nothing.
    if (this.talkStream) {
      for (const track of this.talkStream.getAudioTracks()) {
        pc.addTrack(track, this.talkStream);
      }
    }

    this.pc = pc;
    return pc;
  }

  private async handleSignal(payload: unknown): Promise<void> {
    if (isRejectedSignal(payload)) {
      this.cancelRejoin();
      this.events.onRejected?.(payload.reason);
      return;
    }
    if (isInviteCodeSignal(payload)) {
      this.events.onInviteCode?.(payload.inviteCode);
      return;
    }
    if (isMonitorNameSignal(payload)) {
      this.events.onMonitorNameChanged?.(payload.monitorName);
      return;
    }
    // Every offer this Parent ever receives comes from the Monitor's
    // on_peer_joined — the firmware's *only* call site for create_peer_for
    // (wewe_monitor.cpp) — which always builds a brand-new esp_peer object
    // with fresh DTLS keys; it never renegotiates in place on an existing
    // one. So an incoming offer never means "the live session wants a
    // tweak" on this side either — it always means the Monitor has started
    // over. Reusing the old RTCPeerConnection applies the new remote offer
    // to a transport carrying the previous session's DTLS state, which the
    // Monitor's fresh mbedTLS server then rejects as invalid records
    // forever (real, reproduced on hardware: repeated "DTLS: Server
    // handshake return -0x7200/-0x7880", never recovering).
    //
    // This used to be conditional on this.pc.connectionState already being
    // failed/closed/disconnected, to avoid tearing down a session that
    // genuinely didn't need it. That was racy and real: the Monitor
    // recreates its peer within ~1 tick of detecting its own ICE agent
    // disconnect, faster than this side's connectionState reliably
    // transitions away from "connected" — so the guard silently missed the
    // exact case it existed to catch. Tearing down unconditionally is safe
    // here specifically because the Monitor never sends an offer for any
    // other reason.
    if (isSdpSignal(payload) && payload.sdp.type === 'offer' && this.pc !== null) {
      this.teardownPeerConnection();
    }
    const pc = this.pc ?? this.setupPeerConnection();
    if (isSdpSignal(payload)) {
      await handleIncomingSdp(pc, payload.sdp, this.iceQueue, (p) => this.signaling.sendSignal(p));
    } else if (isCandidateSignal(payload)) {
      await this.iceQueue.add(pc, payload.candidate);
    }
  }

  private teardownPeerConnection(): void {
    if (this.pc) {
      // A discarded connection reports 'closed' asynchronously; it must not
      // overwrite whatever its replacement (or the caller) says next.
      this.pc.onicecandidate = null;
      this.pc.onconnectionstatechange = null;
      this.pc.ontrack = null;
      this.pc.close();
    }
    this.pc = null;
    this.lastPacketsReceived = null;
    this.iceQueue.reset();
  }
}
