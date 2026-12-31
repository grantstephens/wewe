import { CryptoDigestAlgorithm, digestStringAsync, getRandomBytesAsync } from 'expo-crypto';

/**
 * Generates a secret for `provenId`. Deliberately not expo-crypto's synchronous
 * `getRandomBytes`, which falls back to Math.random in development builds.
 */
export async function generateSecret(): Promise<string> {
  const bytes = await getRandomBytesAsync(32);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The relay id that only the holder of `secret` can join under, so it is safe to
 * show to peers. The format is the relay's: see "Proven ids" in
 * signal-server/README.md.
 */
export async function provenId(secret: string): Promise<string> {
  return `s${(await digestStringAsync(CryptoDigestAlgorithm.SHA256, secret)).slice(0, 31)}`;
}
