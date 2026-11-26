/**
 * RFC 9562 UUIDv7 generator (monotonic millisecond timestamp + cryptographic randomness).
 * Zero external dependencies; works identically in Browser and Node 20+.
 */

let lastTimestamp = 0;
let lastSeq = 0;

export function generateUuidV7(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);

  let now = Date.now();
  if (now <= lastTimestamp) {
    lastSeq = (lastSeq + 1) & 0x0fff;
    if (lastSeq === 0) {
      now = lastTimestamp + 1;
    }
  } else {
    lastSeq = ((bytes[6]! & 0x0f) << 8) | bytes[7]!;
  }
  lastTimestamp = now;

  // 48-bit big-endian Unix timestamp in milliseconds
  bytes[0] = Math.floor(now / 0x10000000000) & 0xff;
  bytes[1] = Math.floor(now / 0x100000000) & 0xff;
  bytes[2] = Math.floor(now / 0x1000000) & 0xff;
  bytes[3] = Math.floor(now / 0x10000) & 0xff;
  bytes[4] = Math.floor(now / 0x100) & 0xff;
  bytes[5] = now & 0xff;

  // Version 7 (0111) + 12-bit sequence
  bytes[6] = 0x70 | ((lastSeq >> 8) & 0x0f);
  bytes[7] = lastSeq & 0xff;

  // Variant 10xx
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;

  let hex = '';
  for (let i = 0; i < 16; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
