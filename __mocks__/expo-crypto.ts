/** The parts of expo-crypto the app uses, backed by Node: the real one needs its native module. Jest picks this up by itself. */
import { createHash, randomBytes } from 'node:crypto';

export const CryptoDigestAlgorithm = { SHA256: 'SHA-256' };

export async function getRandomBytesAsync(byteCount: number): Promise<Uint8Array> {
  return new Uint8Array(randomBytes(byteCount));
}

export async function digestStringAsync(algorithm: string, data: string): Promise<string> {
  return createHash(algorithm.replace('-', '')).update(data).digest('hex');
}
