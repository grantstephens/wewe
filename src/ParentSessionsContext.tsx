import React from 'react';

import { applyConnectionStateChange } from './domain/connectWatchdog';
import { describeConnectionStates } from './domain/connectionSummary';
import { CryAlertClassifier } from './domain/cryAlert';
import { getOrCreateDeviceId } from './domain/deviceId';
import { shouldFireDisconnectBeep } from './domain/disconnectBeep';
import type { ActivityEvent } from './domain/activityLog';
import { DEFAULT_SIGNALING_SERVER_URL, SETTINGS_KEYS, type PairedMonitor } from './domain/store';
import { formatTimestamp } from './domain/timestamp';
import { fireConnectionLostAlert, fireCryAlert, fireLowBatteryAlert, requestAlertPermissions } from './platform/alerts';
import { AndroidForegroundServiceType, startForegroundSession, stopForegroundSession } from './platform/foregroundService';
import { playBeep } from './platform/sounds';
import { useWewe } from './WeweContext';
import { ParentSession } from './webrtc/parentSession';

/** How often to poll every active session's inbound audio level for CryAlertClassifier — same cadence Parent.tsx used to run this at per-screen. */
const LEVEL_POLL_MS = 500;

/** How long a session may go without ever reaching 'connected' before its connectTimedOut flag is set — see ParentSessionState's doc comment. Same value Parent.tsx used to watch for per-screen. */
const CONNECT_TIMEOUT_MS = 20_000;

/** How long a session may stay disconnected before the first audible beep — deliberately not instant, see disconnectBeep.ts. */
const DISCONNECT_BEEP_THRESHOLD_MS = 15_000;
/** How often the disconnect beep repeats while the problem persists. */
const DISCONNECT_BEEP_REPEAT_MS = 15_000;

function newEventId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** Live, per-monitor state the dashboard (Home) and detail view (Parent) both read. */
export interface ParentSessionState {
  monitor: PairedMonitor;
  /** The relay URL this session actually connected through — needed to build a working invite QR/code (see Parent.tsx's "Invite a listener" flow). */
  relayUrl: string;
  connectionState: string;
  reconnecting: number | null;
  /** True once CONNECT_TIMEOUT_MS has elapsed since the most recent connection attempt started, and it still hasn't reached 'connected'. Resets whenever a fresh attempt starts (the initial connect, or the first reconnect attempt after having been connected before). */
  connectTimedOut: boolean;
  rejected: string | null;
  talking: boolean;
  invitingListener: boolean;
  inviteCode: string | null;
  /** The Monitor's current display name, or null until its first `monitorName` signal arrives. */
  monitorName: string | null;
  /** The Monitor's battery percentage while it is low and draining, else null. */
  lowBatteryPercent: number | null;
  /** True while this Parent has an active Listen request open (see Parent.tsx's Listen button). Local UI state only — not echoed back by the Monitor, same as `invitingListener`/`talking`. */
  listening: boolean;
}

export interface ParentSessionsValue {
  /** Every paired monitor's live state, keyed by PairedMonitor.id. A monitor with no entry yet has had its session requested but not constructed — render it as "not yet connected". */
  states: Map<string, ParentSessionState>;
  /** The underlying session, for the one action this provider doesn't wrap directly (setInviteMode). */
  getSession: (monitorId: string) => ParentSession | undefined;
  startTalking: (monitorId: string) => Promise<void>;
  stopTalking: (monitorId: string) => void;
  setInviteMode: (monitorId: string, open: boolean) => void;
  setListening: (monitorId: string, listening: boolean) => void;
  setBeepsMuted: (monitorId: string, muted: boolean) => void;
  renameMonitor: (monitorId: string, label: string) => void;
}

const ParentSessionsReactContext = React.createContext<ParentSessionsValue | null>(null);

export function useParentSessions(): ParentSessionsValue {
  const value = React.useContext(ParentSessionsReactContext);
  if (value === null) {
    throw new Error('useParentSessions must be used inside a ParentSessionsProvider');
  }
  return value;
}

interface Managed {
  session: ParentSession;
  state: ParentSessionState;
  classifier: CryAlertClassifier;
  wasConnected: boolean;
  connectStartedAt: number;
  lastDisconnectBeepAtMs: number | null;
  /** Mirrors the Monitor-side Listen override's own safety-net timeout (ESP32 firmware's `LISTEN_OVERRIDE_TIMEOUT_MS`, `MonitorSession`'s own constant of the same name) — without this, the UI would keep showing "Stop listening" long after the Monitor itself has silently let the override expire. Cleared and reset on every `setListening(id, true)`, cleared outright on `false`. */
  listenTimer: ReturnType<typeof setTimeout> | null;
}

/** Kept in sync with the Monitor-side safety net by convention, not shared code — same relationship INVITE_WINDOW_MS has with signal-server's TTL. */
const LISTEN_OVERRIDE_TIMEOUT_MS = 60 * 1000;

/**
 * ParentSessionsProvider owns one ParentSession per paired monitor for the
 * app's whole lifetime — not tied to any screen being open. See
 * docs/superpowers/specs/2026-09-25-monitor-naming-and-multi-monitor-parent-design.md.
 * Mounted once in App.tsx, inside WeweProvider (it needs `store`).
 *
 * The single shared foreground-service notification
 * (`startForegroundSession`/`stopForegroundSession` display/update one
 * notification, never one per call — see `platform/foregroundService.ts`) is
 * entirely owned here: every state change that could affect its `types`
 * array recomputes the *complete* set from scratch (at least one session
 * active -> MEDIA_PLAYBACK, at least one session currently talking -> also
 * MICROPHONE) rather than adding to it incrementally, since notifee doesn't
 * merge types across calls — getting this piecemeal is the exact bug class
 * that crashed real devices twice already (see AGENTS.md). This is why
 * push-to-talk goes through this provider's startTalking/stopTalking instead
 * of a screen calling ParentSession or the foreground service directly.
 */
export function ParentSessionsProvider({ children }: { children: React.ReactNode }) {
  const { store, revision } = useWewe();
  const managedRef = React.useRef(new Map<string, Managed>());
  const [deviceId, setDeviceId] = React.useState<string | null>(null);
  const askedForAlertPermissionRef = React.useRef(false);
  const [tick, setTick] = React.useState(0);
  const rerender = React.useCallback(() => setTick((n) => n + 1), []);

  // Dedup key for the last notification actually posted — connectionState
  // changes flow through this on every ICE flicker (reconnect attempts,
  // transient 'disconnected' blips), and re-posting on every one of those
  // would spam the notification; only an actual change to the computed
  // body (or the talking-driven types array) is worth a fresh call.
  const lastForegroundKeyRef = React.useRef<string | null>(null);

  const recomputeForegroundService = React.useCallback(() => {
    const managed = [...managedRef.current.values()];
    if (managed.length === 0) {
      lastForegroundKeyRef.current = null;
      stopForegroundSession().catch(() => {});
      return;
    }
    const anyTalking = managed.some((m) => m.state.talking);
    const types = anyTalking
      ? [AndroidForegroundServiceType.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK, AndroidForegroundServiceType.FOREGROUND_SERVICE_TYPE_MICROPHONE]
      : [AndroidForegroundServiceType.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK];
    const body = describeConnectionStates(managed.map((m) => m.state.connectionState));
    const key = `${anyTalking}|${body}`;
    if (key === lastForegroundKeyRef.current) return;
    lastForegroundKeyRef.current = key;
    startForegroundSession('wewe', body, types).catch(() => {});
  }, []);

  const logEvent = React.useCallback(
    (monitorId: string, kind: ActivityEvent['kind'], detail?: string) => {
      const event: ActivityEvent = {
        id: newEventId(),
        monitorId,
        kind,
        occurredAt: formatTimestamp(new Date()),
        ...(detail ? { detail } : {}),
      };
      store.appendEvent(event).catch(() => {});
    },
    [store],
  );

  const startSession = React.useCallback(
    (monitor: PairedMonitor, deviceId: string, relayUrl: string): void => {
      // Android 13+ drops every notification, alerts included, until asked.
      if (!askedForAlertPermissionRef.current) {
        askedForAlertPermissionRef.current = true;
        requestAlertPermissions().catch(() => {});
      }
      const managed: Managed = {
        session: null as unknown as ParentSession,
        state: {
          monitor,
          relayUrl,
          connectionState: 'idle',
          reconnecting: null,
          connectTimedOut: false,
          rejected: null,
          talking: false,
          invitingListener: false,
          inviteCode: null,
          monitorName: null,
          lowBatteryPercent: null,
          listening: false,
        },
        classifier: new CryAlertClassifier(),
        wasConnected: false,
        connectStartedAt: Date.now(),
        lastDisconnectBeepAtMs: null,
        listenTimer: null,
      };

      const session = new ParentSession(
        { signalingUrl: relayUrl, room: monitor.roomId, deviceId },
        {
          onConnectionStateChange: (connectionState) => {
            const { next, fireLostAlert } = applyConnectionStateChange(
              {
                connectionState: managed.state.connectionState,
                connectStartedAt: managed.connectStartedAt,
                wasConnected: managed.wasConnected,
                connectTimedOut: managed.state.connectTimedOut,
              },
              connectionState,
              Date.now(),
            );
            managed.state = {
              ...managed.state,
              connectionState: next.connectionState,
              connectTimedOut: next.connectTimedOut,
              rejected: next.connectionState === 'connected' ? null : managed.state.rejected,
            };
            managed.wasConnected = next.wasConnected;
            managed.connectStartedAt = next.connectStartedAt;
            if (fireLostAlert) {
              fireConnectionLostAlert(managed.state.monitor.label).catch(() => {});
              logEvent(managed.state.monitor.id, 'disconnected');
            }
            recomputeForegroundService();
            rerender();
          },
          onSignalingReconnecting: (attempt) => {
            managed.state = { ...managed.state, reconnecting: attempt };
            rerender();
          },
          onSignalingReconnected: () => {
            managed.state = { ...managed.state, reconnecting: null };
            rerender();
          },
          onError: () => {
            // A relay error says nothing about audio already flowing peer to peer.
            if (managed.state.connectionState === 'connected') return;
            managed.state = { ...managed.state, connectionState: 'failed' };
            recomputeForegroundService();
            rerender();
          },
          onRejected: (reason) => {
            managed.state = { ...managed.state, rejected: reason };
            rerender();
          },
          onRoomResolved: (room) => {
            if (room !== managed.state.monitor.roomId) {
              const updated = { ...managed.state.monitor, roomId: room };
              managed.state = { ...managed.state, monitor: updated };
              store.addMonitor(updated).catch(() => {});
            }
          },
          onInviteCode: (code) => {
            managed.state = { ...managed.state, inviteCode: code };
            rerender();
          },
          onLowBattery: (percent) => {
            // Once per episode: the Monitor repeats this on every rejoin.
            if (percent !== null && managed.state.lowBatteryPercent === null) {
              fireLowBatteryAlert(managed.state.monitor.label, percent).catch(() => {});
            }
            managed.state = { ...managed.state, lowBatteryPercent: percent };
            rerender();
          },
          onMonitorNameChanged: (name) => {
            managed.state = { ...managed.state, monitorName: name };
            if (name !== managed.state.monitor.label) {
              const updated = { ...managed.state.monitor, label: name };
              managed.state = { ...managed.state, monitor: updated };
              store.addMonitor(updated).catch(() => {});
            }
            rerender();
          },
        },
      );
      managed.session = session;
      managedRef.current.set(monitor.id, managed);
      session.start().catch(() => {
        managed.state = { ...managed.state, connectionState: 'failed' };
        rerender();
      });
      recomputeForegroundService();
      rerender();
    },
    [logEvent, recomputeForegroundService, rerender, store],
  );

  const stopSession = React.useCallback(
    (monitorId: string): void => {
      const managed = managedRef.current.get(monitorId);
      if (!managed) return;
      if (managed.listenTimer !== null) clearTimeout(managed.listenTimer);
      if (managed.state.listening) managed.session.setListenRequest(false);
      managed.session.stop();
      managedRef.current.delete(monitorId);
      recomputeForegroundService();
      rerender();
    },
    [recomputeForegroundService, rerender],
  );

  React.useEffect(() => {
    getOrCreateDeviceId(store).then(setDeviceId);
  }, [store]);

  // Keep one session per paired monitor, through the current relay — revision is WeweContext's "stored data changed" signal (pair, remove, settings).
  React.useEffect(() => {
    if (deviceId === null) return;
    let cancelled = false;
    Promise.all([store.getSetting(SETTINGS_KEYS.signalingServerUrl), store.monitors()]).then(
      ([relayUrlSetting, monitors]) => {
        if (cancelled) return;
        const relayUrl = relayUrlSetting || DEFAULT_SIGNALING_SERVER_URL;
        const currentIds = new Set(monitors.map((m) => m.id));
        for (const [id, managed] of managedRef.current) {
          if (!currentIds.has(id) || managed.state.relayUrl !== relayUrl) stopSession(id);
        }
        for (const monitor of monitors) {
          if (!managedRef.current.has(monitor.id)) startSession(monitor, deviceId, relayUrl);
        }
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId, revision]);

  // Central cry-alert polling + connect-timeout watchdog, one interval for every active session.
  React.useEffect(() => {
    const interval = setInterval(() => {
      let changed = false;
      for (const managed of managedRef.current.values()) {
        managed.session.getRemoteAudioLevel().then((levelDb) => {
          if (levelDb == null || managed.state.listening) {
            // A Listen request opens audio regardless of whether the room
            // is actually noisy — classifying that flow would raise a
            // false cry alert ~4s (CryAlertClassifier's sustainedAlertMs)
            // after every "just checking in" tap. Keep the classifier
            // reset so a real cry is still caught cleanly the moment
            // Listen stops.
            managed.classifier.reset();
            return;
          }
          const shouldAlert = managed.classifier.push(levelDb, Date.now());
          if (shouldAlert) {
            fireCryAlert(managed.state.monitor.label).catch(() => {});
            logEvent(managed.state.monitor.id, 'cry_alert');
            if (!managed.state.monitor.beepsMuted) {
              store.getSetting(SETTINGS_KEYS.cryBeepEnabled).then((enabled) => {
                if (enabled !== 'false') playBeep().catch(() => {});
              });
            }
          }
        });
        if (managed.state.connectionState === 'connected') {
          managed.lastDisconnectBeepAtMs = null;
        } else {
          if (!managed.state.connectTimedOut && Date.now() - managed.connectStartedAt > CONNECT_TIMEOUT_MS) {
            managed.state = { ...managed.state, connectTimedOut: true };
            changed = true;
          }
          if (managed.state.rejected === null && !managed.state.monitor.beepsMuted) {
            store.getSetting(SETTINGS_KEYS.disconnectBeepEnabled).then((enabled) => {
              if (enabled === 'false') return;
              const now = Date.now();
              if (shouldFireDisconnectBeep(managed.connectStartedAt, managed.lastDisconnectBeepAtMs, now, DISCONNECT_BEEP_THRESHOLD_MS, DISCONNECT_BEEP_REPEAT_MS)) {
                managed.lastDisconnectBeepAtMs = now;
                playBeep().catch(() => {});
              }
            });
          }
        }
      }
      if (changed) rerender();
    }, LEVEL_POLL_MS);
    return () => clearInterval(interval);
  }, [logEvent, rerender]);

  // Tear every session down when the provider itself unmounts (app close) — not on any screen's lifecycle.
  React.useEffect(() => {
    return () => {
      for (const managed of managedRef.current.values()) managed.session.stop();
      stopForegroundSession().catch(() => {});
    };
  }, []);

  const startTalking = React.useCallback(
    async (monitorId: string): Promise<void> => {
      const managed = managedRef.current.get(monitorId);
      if (!managed) return;
      // False when the button was released before the mic was ready.
      if (!(await managed.session.startTalking())) return;
      managed.state = { ...managed.state, talking: true };
      recomputeForegroundService();
      rerender();
    },
    [recomputeForegroundService, rerender],
  );

  const stopTalking = React.useCallback(
    (monitorId: string): void => {
      const managed = managedRef.current.get(monitorId);
      if (!managed) return;
      managed.session.stopTalking();
      managed.state = { ...managed.state, talking: false };
      recomputeForegroundService();
      rerender();
    },
    [recomputeForegroundService, rerender],
  );

  const setInviteMode = React.useCallback(
    (monitorId: string, open: boolean): void => {
      const managed = managedRef.current.get(monitorId);
      if (!managed) return;
      managed.session.setInviteMode(open);
      managed.state = { ...managed.state, invitingListener: open, inviteCode: open ? managed.state.inviteCode : null };
      rerender();
    },
    [rerender],
  );

  const setListening = React.useCallback(
    (monitorId: string, listening: boolean): void => {
      const managed = managedRef.current.get(monitorId);
      if (!managed) return;
      if (managed.listenTimer !== null) {
        clearTimeout(managed.listenTimer);
        managed.listenTimer = null;
      }
      managed.session.setListenRequest(listening);
      managed.state = { ...managed.state, listening };
      if (listening) {
        // Mirror the Monitor's own safety-net timeout client-side — without
        // this the button keeps reading "Stop listening" long after the
        // Monitor has silently let its own override lapse.
        managed.listenTimer = setTimeout(() => {
          managed.listenTimer = null;
          managed.state = { ...managed.state, listening: false };
          rerender();
        }, LISTEN_OVERRIDE_TIMEOUT_MS);
      }
      rerender();
    },
    [rerender],
  );

  const setBeepsMuted = React.useCallback(
    (monitorId: string, muted: boolean): void => {
      const managed = managedRef.current.get(monitorId);
      if (!managed) return;
      const updated = { ...managed.state.monitor, beepsMuted: muted };
      managed.state = { ...managed.state, monitor: updated };
      store.addMonitor(updated).catch(() => {});
      rerender();
    },
    [store, rerender],
  );

  const renameMonitor = React.useCallback(
    (monitorId: string, label: string): void => {
      const managed = managedRef.current.get(monitorId);
      if (!managed) return;
      const updated = { ...managed.state.monitor, label };
      managed.state = { ...managed.state, monitor: updated, monitorName: label };
      store.addMonitor(updated).catch(() => {});
      managed.session.renameMonitor(label);
      rerender();
    },
    [store, rerender],
  );

  const value = React.useMemo<ParentSessionsValue>(() => {
    const states = new Map<string, ParentSessionState>();
    for (const [id, managed] of managedRef.current) states.set(id, managed.state);
    return {
      states,
      getSession: (monitorId) => managedRef.current.get(monitorId)?.session,
      startTalking,
      stopTalking,
      setInviteMode,
      setListening,
      setBeepsMuted,
      renameMonitor,
    };
    // `tick` is read only to force this memo to recompute after an
    // in-place `managedRef.current` mutation elsewhere in this component —
    // it has no other use.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, startTalking, stopTalking, setInviteMode, setListening, setBeepsMuted, renameMonitor]);

  return <ParentSessionsReactContext.Provider value={value}>{children}</ParentSessionsReactContext.Provider>;
}
