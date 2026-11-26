/**
 * Git Blob SHA-1 calculator using WebCrypto (works identically in Browser & Node 20+).
 * Formula: SHA-1("blob " + utf8ByteLength + "\0" + utf8ContentBytes)
 */

const textEncoder = new TextEncoder();

export function normalizeLf(input: string): string {
  return input.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export async function computeGitBlobSha(content: string): Promise<string> {
  const bodyBytes = textEncoder.encode(content);
  const headerBytes = textEncoder.encode(`blob ${bodyBytes.byteLength}\0`);
  const payload = new Uint8Array(headerBytes.byteLength + bodyBytes.byteLength);
  payload.set(headerBytes, 0);
  payload.set(bodyBytes, headerBytes.byteLength);

  const hashBuffer = await globalThis.crypto.subtle.digest('SHA-1', payload);
  const hashArray = new Uint8Array(hashBuffer);
  let hex = '';
  for (let i = 0; i < hashArray.length; i++) {
    hex += hashArray[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const key of keys) {
      const val = (value as Record<string, unknown>)[key];
      if (val !== undefined) {
        sorted[key] = sortKeysDeep(val);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Canonical JSON serialization: sorted object keys, 2-space indent, LF newlines, trailing LF.
 */
export function canonicalJsonStringify(value: unknown): string {
  const normalized = sortKeysDeep(value);
  return `${normalizeLf(JSON.stringify(normalized, null, 2))}\n`;
}
