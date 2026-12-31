import { SETTINGS_KEYS, type Store } from './store';

const DEVICE_ID_BYTES = 16; // 128 bits — see the module doc for why Math.random-grade randomness is fine here.

/** Uniform integer in [0, maxExclusive), using the platform's default RNG — same injection pattern as pairing.ts's generatePairingCode. */
function defaultRandomInt(maxExclusive: number): number {
  return Math.floor(Math.random() * maxExclusive);
}

/**
 * Generates an opaque identifier, only for telling things apart. Math.random is
 * guessable, so anything that grants access must come from
 * `platform/secrets.ts` instead.
 */
export function generateDeviceId(randomInt: (maxExclusive: number) => number = defaultRandomInt): string {
  let id = '';
  for (let i = 0; i < DEVICE_ID_BYTES; i++) {
    id += randomInt(256).toString(16).padStart(2, '0');
  }
  return id;
}

/**
 * Returns this install's persistent device identifier, generating and
 * persisting one on first use. Not tied to any account or PII. Only monitors
 * paired before `PairedMonitor.deviceSecret` existed still know this device by it.
 */
export async function getOrCreateDeviceId(store: Store): Promise<string> {
  const existing = await store.getSetting(SETTINGS_KEYS.deviceId);
  if (existing) return existing;
  const id = generateDeviceId();
  await store.setSetting(SETTINGS_KEYS.deviceId, id);
  return id;
}

/**
 * Returns the secret this install's Monitor room is derived from, making and
 * persisting one on first use. Whoever holds it can be this Monitor, so it goes
 * to the relay and nowhere else.
 *
 * A Monitor that has none yet may have run a version whose room id alone was
 * enough to join as it, and so to collect its listeners' ids. They are
 * forgotten here; a new room means everyone pairs again anyway.
 */
export async function getOrCreateMonitorSecret(store: Store, generateSecret: () => Promise<string>): Promise<string> {
  const existing = await store.getSetting(SETTINGS_KEYS.monitorSecret);
  if (existing) return existing;
  const secret = await generateSecret();
  await store.forgetListeners();
  await store.setSetting(SETTINGS_KEYS.monitorSecret, secret);
  return secret;
}

/** Whether `id` was derived from a secret (see `platform/secrets.ts`'s `provenId`), unlike a pairing code or an older version's id. */
export function isProvenId(id: string): boolean {
  return /^s[0-9a-f]{31}$/.test(id);
}
