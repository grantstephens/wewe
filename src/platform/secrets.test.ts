import { generateSecret, provenId } from './secrets';

test('generateSecret gives 256 fresh bits as hex', async () => {
  const secret = await generateSecret();
  expect(secret).toMatch(/^[0-9a-f]{64}$/);
  await expect(generateSecret()).resolves.not.toBe(secret);
});

test('provenId matches what the relay recomputes', async () => {
  // From `printf 'monitor-secret' | sha256sum`; signal-server's tests use the same pair.
  await expect(provenId('monitor-secret')).resolves.toBe('se1f271b523fa3572104fa3e1ebe6284');
});
