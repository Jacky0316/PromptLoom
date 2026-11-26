import { z } from 'zod';

export const VAULT_STORAGE_KEY = 'promptloom:vault:v1';
export const DEFAULT_PBKDF2_ITERATIONS = 250_000;
export const IDLE_LOCK_MS = 30 * 60 * 1000;
export const VAULT_DECRYPT_ERROR = '口令错误或密文已损坏';

const SALT_BYTE_LENGTH = 16;
const IV_BYTE_LENGTH = 12;
const PAT_EXPIRING_SOON_DAYS = 7;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const EncryptedVaultPayloadSchema = z.object({
  version: z.literal(1),
  kdf: z.literal('PBKDF2-SHA256'),
  iterations: z.number().int().min(1),
  saltB64: z.string().min(1),
  ivB64: z.string().min(1),
  cipherB64: z.string().min(1),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1)
});

export type EncryptedVaultPayload = z.infer<typeof EncryptedVaultPayloadSchema>;

export const VaultSecretDataSchema = z.object({
  pat: z.string().min(1),
  owner: z.string().min(1),
  repo: z.string().min(1),
  branch: z.string().min(1),
  expiresAt: z.string().nullable().optional()
});

export type VaultSecretData = z.infer<typeof VaultSecretDataSchema>;

export type PatExpiryStatus = 'none' | 'ok' | 'expiring_soon' | 'expired';

export interface PatExpiryWarning {
  daysLeft: number | null;
  status: PatExpiryStatus;
  message?: string;
}

function getWebCrypto(): Crypto {
  const webCrypto = globalThis.crypto;
  if (!webCrypto || !webCrypto.subtle || typeof webCrypto.getRandomValues !== 'function') {
    throw new Error('当前运行环境不支持标准 WebCrypto API');
  }
  return webCrypto;
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...chunk);
  }
  return globalThis.btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = globalThis.atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function deriveAesKey(
  passphrase: string,
  salt: Uint8Array,
  iterations = DEFAULT_PBKDF2_ITERATIONS
): Promise<CryptoKey> {
  const { subtle } = getWebCrypto();
  const encoder = new TextEncoder();
  const keyMaterial = await subtle.importKey(
    'raw',
    toArrayBufferView(encoder.encode(passphrase)),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: toArrayBufferView(salt),
      iterations,
      hash: 'SHA-256'
    },
    keyMaterial,
    {
      name: 'AES-GCM',
      length: 256
    },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptVaultSecret(
  secret: VaultSecretData,
  passphrase: string,
  iterations = DEFAULT_PBKDF2_ITERATIONS
): Promise<EncryptedVaultPayload> {
  if (!passphrase) {
    throw new Error('口令不能为空');
  }

  const validatedSecret = VaultSecretDataSchema.parse(secret);
  const webCrypto = getWebCrypto();

  const salt = new Uint8Array(new ArrayBuffer(SALT_BYTE_LENGTH));
  const iv = new Uint8Array(new ArrayBuffer(IV_BYTE_LENGTH));
  webCrypto.getRandomValues(salt);
  webCrypto.getRandomValues(iv);

  const key = await deriveAesKey(passphrase, salt, iterations);
  const plaintextBytes = toArrayBufferView(new TextEncoder().encode(JSON.stringify(validatedSecret)));
  const cipherBuffer = await webCrypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv
    },
    key,
    plaintextBytes
  );

  const nowIso = new Date().toISOString();
  return EncryptedVaultPayloadSchema.parse({
    version: 1,
    kdf: 'PBKDF2-SHA256',
    iterations,
    saltB64: bytesToBase64(salt),
    ivB64: bytesToBase64(iv),
    cipherB64: bytesToBase64(new Uint8Array(cipherBuffer)),
    createdAt: nowIso,
    updatedAt: nowIso
  });
}

export async function decryptVaultSecret(
  payload: EncryptedVaultPayload,
  passphrase: string
): Promise<VaultSecretData> {
  const parsedPayload = EncryptedVaultPayloadSchema.safeParse(payload);
  if (!parsedPayload.success) {
    throw new Error(VAULT_DECRYPT_ERROR);
  }

  const { saltB64, ivB64, cipherB64, iterations } = parsedPayload.data;

  try {
    const salt = base64ToBytes(saltB64);
    const iv = base64ToBytes(ivB64);
    const cipherBytes = base64ToBytes(cipherB64);

    if (salt.byteLength === 0 || iv.byteLength !== IV_BYTE_LENGTH || cipherBytes.byteLength === 0) {
      throw new Error(VAULT_DECRYPT_ERROR);
    }

    const key = await deriveAesKey(passphrase, salt, iterations);
    const webCrypto = getWebCrypto();
    const plaintextBuffer = await webCrypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv
      },
      key,
      cipherBytes
    );

    const decoded = new TextDecoder().decode(plaintextBuffer);
    const parsedJson: unknown = JSON.parse(decoded);
    const validatedSecret = VaultSecretDataSchema.safeParse(parsedJson);
    if (!validatedSecret.success) {
      throw new Error(VAULT_DECRYPT_ERROR);
    }

    return validatedSecret.data;
  } catch {
    throw new Error(VAULT_DECRYPT_ERROR);
  }
}

export function getPatExpiryWarning(
  expiresAt: string | null | undefined,
  nowMs: number = Date.now()
): PatExpiryWarning {
  if (!expiresAt || expiresAt.trim() === '') {
    return {
      daysLeft: null,
      status: 'none'
    };
  }

  const expiryMs = Date.parse(expiresAt);
  if (Number.isNaN(expiryMs)) {
    return {
      daysLeft: null,
      status: 'none'
    };
  }

  const diffMs = expiryMs - nowMs;

  if (diffMs <= 0) {
    const daysLeft = diffMs === 0 ? 0 : Math.floor(diffMs / MS_PER_DAY);
    return {
      daysLeft,
      status: 'expired',
      message: 'GitHub PAT 已过期，请重新生成并更新凭据'
    };
  }

  const daysLeft = Math.ceil(diffMs / MS_PER_DAY);
  if (daysLeft <= PAT_EXPIRING_SOON_DAYS) {
    return {
      daysLeft,
      status: 'expiring_soon',
      message: `GitHub PAT 将在 ${daysLeft} 天内过期，请尽快续期`
    };
  }

  return {
    daysLeft,
    status: 'ok'
  };
}

export class MemoryVaultSession {
  static readonly IDLE_LOCK_MS = IDLE_LOCK_MS;
  readonly IDLE_LOCK_MS = IDLE_LOCK_MS;

  #secret: VaultSecretData | null = null;
  #lastActivityAt: number | null = null;
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #idleLockMs: number;
  #onLockListeners = new Set<() => void>();

  constructor(idleLockMs: number = MemoryVaultSession.IDLE_LOCK_MS) {
    this.#idleLockMs = idleLockMs;
  }

  async unlock(payload: EncryptedVaultPayload, passphrase: string): Promise<VaultSecretData> {
    const secret = await decryptVaultSecret(payload, passphrase);
    this.#secret = { ...secret };
    this.#lastActivityAt = Date.now();
    this.#scheduleIdleLock();
    return { ...secret };
  }

  activateSecret(secret: VaultSecretData): void {
    const validated = VaultSecretDataSchema.parse(secret);
    this.#secret = { ...validated };
    this.#lastActivityAt = Date.now();
    this.#scheduleIdleLock();
  }

  getSecret(): VaultSecretData | null {
    if (this.checkIdleTimeout() || !this.#secret) {
      return null;
    }
    this.touch();
    return { ...this.#secret };
  }

  isUnlocked(): boolean {
    if (this.checkIdleTimeout()) {
      return false;
    }
    return this.#secret !== null;
  }

  touch(nowMs: number = Date.now()): void {
    if (!this.#secret) {
      return;
    }
    this.#lastActivityAt = nowMs;
    this.#scheduleIdleLock();
  }

  isIdleExpired(nowMs: number = Date.now()): boolean {
    if (!this.#secret || this.#lastActivityAt === null) {
      return false;
    }
    return nowMs - this.#lastActivityAt >= this.#idleLockMs;
  }

  getIdleRemainingMs(nowMs: number = Date.now()): number {
    if (!this.#secret || this.#lastActivityAt === null) {
      return 0;
    }
    return Math.max(0, this.#idleLockMs - (nowMs - this.#lastActivityAt));
  }

  checkIdleTimeout(nowMs: number = Date.now()): boolean {
    if (this.isIdleExpired(nowMs)) {
      this.lock();
      return true;
    }
    return false;
  }

  onLock(listener: () => void): () => void {
    this.#onLockListeners.add(listener);
    return () => {
      this.#onLockListeners.delete(listener);
    };
  }

  lock(): void {
    this.#clearIdleTimer();
    const wasUnlocked = this.#secret !== null;
    this.#secret = null;
    this.#lastActivityAt = null;
    if (wasUnlocked) {
      for (const listener of this.#onLockListeners) {
        listener();
      }
    }
  }

  #scheduleIdleLock(): void {
    this.#clearIdleTimer();
    const timer = setTimeout(() => {
      this.lock();
    }, this.#idleLockMs);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref();
    }
    this.#idleTimer = timer;
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== null) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
  }
}

function getDefaultStorage(): Storage | null {
  try {
    if (typeof globalThis.localStorage !== 'undefined' && globalThis.localStorage !== null) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function loadEncryptedVault(storage?: Pick<Storage, 'getItem'>): EncryptedVaultPayload | null {
  const target = storage ?? getDefaultStorage();
  if (!target) {
    return null;
  }

  try {
    const raw = target.getItem(VAULT_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    const validated = EncryptedVaultPayloadSchema.safeParse(parsed);
    return validated.success ? validated.data : null;
  } catch {
    return null;
  }
}

export function saveEncryptedVault(
  payload: EncryptedVaultPayload,
  storage?: Pick<Storage, 'setItem'>
): boolean {
  const validated = EncryptedVaultPayloadSchema.parse(payload);
  const target = storage ?? getDefaultStorage();
  if (!target) {
    return false;
  }

  try {
    target.setItem(VAULT_STORAGE_KEY, JSON.stringify(validated));
    return true;
  } catch {
    return false;
  }
}

export function clearEncryptedVault(storage?: Pick<Storage, 'removeItem'>): void {
  const target = storage ?? getDefaultStorage();
  if (!target) {
    return;
  }

  try {
    target.removeItem(VAULT_STORAGE_KEY);
  } catch {
    // Ignore storage access failures in restricted environments.
  }
}
