import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PBKDF2_ITERATIONS,
  EncryptedVaultPayloadSchema,
  IDLE_LOCK_MS,
  MemoryVaultSession,
  VAULT_DECRYPT_ERROR,
  VAULT_STORAGE_KEY,
  base64ToBytes,
  bytesToBase64,
  clearEncryptedVault,
  decryptVaultSecret,
  deriveAesKey,
  encryptVaultSecret,
  getPatExpiryWarning,
  loadEncryptedVault,
  saveEncryptedVault,
  type VaultSecretData
} from '../src/core/cryptoVault';

const FAST_ITERATIONS = 10_000;

const SAMPLE_SECRET: VaultSecretData = {
  pat: 'github_pat_11ABCDEFG_testSecretTokenValue9876543210',
  owner: 'promptloom-org',
  repo: 'promptloom-vault',
  branch: 'main',
  expiresAt: '2026-12-31T00:00:00.000Z'
};

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    }
  };
}

describe('M4 Crypto Vault: WebCrypto PBKDF2 + AES-GCM', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('encrypts and decrypts VaultSecretData round-trip and verifies default 250,000 iterations', async () => {
    expect(DEFAULT_PBKDF2_ITERATIONS).toBe(250_000);

    const fastPayload = await encryptVaultSecret(SAMPLE_SECRET, 'correct-horse-battery', FAST_ITERATIONS);
    expect(EncryptedVaultPayloadSchema.safeParse(fastPayload).success).toBe(true);
    expect(fastPayload.version).toBe(1);
    expect(fastPayload.kdf).toBe('PBKDF2-SHA256');
    expect(fastPayload.iterations).toBe(FAST_ITERATIONS);
    expect(base64ToBytes(fastPayload.saltB64).byteLength).toBe(16);
    expect(base64ToBytes(fastPayload.ivB64).byteLength).toBe(12);

    const decrypted = await decryptVaultSecret(fastPayload, 'correct-horse-battery');
    expect(decrypted).toEqual(SAMPLE_SECRET);

    const defaultPayload = await encryptVaultSecret(SAMPLE_SECRET, 'default-iter-pass');
    expect(defaultPayload.iterations).toBe(250_000);
    const decryptedDefault = await decryptVaultSecret(defaultPayload, 'default-iter-pass');
    expect(decryptedDefault).toEqual(SAMPLE_SECRET);
  });

  it('throws clear Chinese error on wrong passphrase and rejects tampered ciphertext via GCM auth tag', async () => {
    const payload = await encryptVaultSecret(SAMPLE_SECRET, 'valid-passphrase', FAST_ITERATIONS);

    await expect(decryptVaultSecret(payload, 'wrong-passphrase')).rejects.toThrow(VAULT_DECRYPT_ERROR);

    const cipherBytes = base64ToBytes(payload.cipherB64);
    const firstByte = cipherBytes[0] ?? 0;
    cipherBytes[0] = firstByte ^ 0xff;
    const tamperedPayload = {
      ...payload,
      cipherB64: bytesToBase64(cipherBytes)
    };

    await expect(decryptVaultSecret(tamperedPayload, 'valid-passphrase')).rejects.toThrow('口令错误或密文已损坏');
  });

  it('generates fresh random salt and IV producing different ciphertexts for identical input', async () => {
    const first = await encryptVaultSecret(SAMPLE_SECRET, 'same-passphrase', FAST_ITERATIONS);
    const second = await encryptVaultSecret(SAMPLE_SECRET, 'same-passphrase', FAST_ITERATIONS);

    expect(first.saltB64).not.toBe(second.saltB64);
    expect(first.ivB64).not.toBe(second.ivB64);
    expect(first.cipherB64).not.toBe(second.cipherB64);
  });

  it('derives a non-extractable AES-GCM 256-bit CryptoKey', async () => {
    const salt = new Uint8Array(16);
    globalThis.crypto.getRandomValues(salt);

    const key = await deriveAesKey('non-extractable-test', salt, FAST_ITERATIONS);
    expect(key.extractable).toBe(false);
    expect(key.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 });
    expect(key.usages).toEqual(expect.arrayContaining(['encrypt', 'decrypt']));
  });

  it('manages in-memory session unlock, read, lock, and 30-minute idle timeout', async () => {
    vi.useFakeTimers();
    const baseTime = Date.parse('2026-11-26T12:00:00.000Z');
    vi.setSystemTime(baseTime);

    expect(MemoryVaultSession.IDLE_LOCK_MS).toBe(30 * 60 * 1000);
    expect(IDLE_LOCK_MS).toBe(30 * 60 * 1000);

    const payload = await encryptVaultSecret(SAMPLE_SECRET, 'session-pass', FAST_ITERATIONS);
    const session = new MemoryVaultSession();

    expect(session.isUnlocked()).toBe(false);
    expect(session.getSecret()).toBeNull();

    const unlocked = await session.unlock(payload, 'session-pass');
    expect(unlocked).toEqual(SAMPLE_SECRET);
    expect(session.isUnlocked()).toBe(true);
    expect(session.getSecret()).toEqual(SAMPLE_SECRET);
    expect(session.IDLE_LOCK_MS).toBe(30 * 60 * 1000);

    // Manual lock clears secret from memory immediately
    session.lock();
    expect(session.isUnlocked()).toBe(false);
    expect(session.getSecret()).toBeNull();

    // Auto-lock after 30 minutes of inactivity
    await session.unlock(payload, 'session-pass');
    expect(session.isUnlocked()).toBe(true);
    vi.advanceTimersByTime(MemoryVaultSession.IDLE_LOCK_MS - 1);
    expect(session.isUnlocked()).toBe(true);

    vi.advanceTimersByTime(1);
    expect(session.isUnlocked()).toBe(false);
    expect(session.getSecret()).toBeNull();
  });

  it('evaluates PAT expiry warnings for ok, expiring_soon, expired, and none', () => {
    const nowMs = Date.parse('2026-11-26T00:00:00.000Z');
    const dayMs = 24 * 60 * 60 * 1000;

    const okResult = getPatExpiryWarning(new Date(nowMs + 30 * dayMs).toISOString(), nowMs);
    expect(okResult).toEqual({ daysLeft: 30, status: 'ok' });

    const soonResult = getPatExpiryWarning(new Date(nowMs + 5 * dayMs).toISOString(), nowMs);
    expect(soonResult.daysLeft).toBe(5);
    expect(soonResult.status).toBe('expiring_soon');
    expect(soonResult.message).toBeTruthy();

    const expiredResult = getPatExpiryWarning(new Date(nowMs - 1 * dayMs).toISOString(), nowMs);
    expect(expiredResult.daysLeft).toBe(-1);
    expect(expiredResult.status).toBe('expired');
    expect(expiredResult.message).toBeTruthy();

    const noneResult = getPatExpiryWarning(null, nowMs);
    expect(noneResult).toEqual({ daysLeft: null, status: 'none' });
  });

  it('safely saves, loads, and clears only encrypted vault payloads in localStorage', async () => {
    const storage = createMemoryStorage();
    const payload = await encryptVaultSecret(SAMPLE_SECRET, 'storage-pass', FAST_ITERATIONS);

    expect(loadEncryptedVault(storage)).toBeNull();
    expect(saveEncryptedVault(payload, storage)).toBe(true);

    const rawStored = storage.getItem(VAULT_STORAGE_KEY);
    expect(rawStored).toBeTruthy();
    expect(rawStored).not.toContain(SAMPLE_SECRET.pat);
    expect(loadEncryptedVault(storage)).toEqual(payload);

    // Corrupted JSON returns null safely
    storage.setItem(VAULT_STORAGE_KEY, '{broken-json');
    expect(loadEncryptedVault(storage)).toBeNull();

    clearEncryptedVault(storage);
    expect(storage.getItem(VAULT_STORAGE_KEY)).toBeNull();
  });
});
