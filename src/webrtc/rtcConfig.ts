import { SETTINGS_KEYS, type Store } from '../domain/store';

/**
 * Public STUN only for v1 (see PLAN.md's "Confirmed scope decisions" #3):
 * no TURN relay is run or shipped. Accepted limitation — carrier-grade NAT
 * on either end (common on cellular) can make ICE fail with no TURN
 * fallback. A user who runs their own TURN server can add it in Settings.
 */
export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

export interface TurnServer {
  url: string;
  username: string;
  credential: string;
}

/** `turn:host[:port]` or `turns:`, optionally with a transport. */
const TURN_URL = /^turns?:[^\s/?]+(\?transport=(udp|tcp))?$/;

/**
 * Why `server` can't be used, or null if it can (or is left blank). WebRTC
 * throws while creating the connection on a bad entry, which would stop the
 * monitor working at all, so this is checked before anything is saved.
 */
export function turnServerProblem({ url, username, credential }: TurnServer): string | null {
  if (!url && !username && !credential) return null;
  if (!TURN_URL.test(url)) return 'Use a URL like turn:turn.example.com:3478';
  if (!username || !credential) return 'A TURN server needs both a username and a password.';
  return null;
}

/** The public STUN servers, plus the user's TURN server if they saved one. */
export async function loadIceServers(store: Store): Promise<RTCIceServer[]> {
  const [url, username, credential] = await Promise.all([
    store.getSetting(SETTINGS_KEYS.turnUrl),
    store.getSetting(SETTINGS_KEYS.turnUsername),
    store.getSetting(SETTINGS_KEYS.turnCredential),
  ]);
  if (!url || !username || !credential) return DEFAULT_ICE_SERVERS;
  return [...DEFAULT_ICE_SERVERS, { urls: url, username, credential }];
}
