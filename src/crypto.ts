// Pure Web Crypto API (AES-256-GCM + SHA-256) — works identically on Desktop Electron & Mobile Capacitor WebView.

function getSubtle(): SubtleCrypto {
  if (typeof globalThis !== "undefined" && globalThis.crypto && globalThis.crypto.subtle) {
    return globalThis.crypto.subtle;
  }
  throw new Error("Web Crypto API is unavailable in this environment.");
}

export function randomBytes(length: number): Uint8Array {
  const arr = new Uint8Array(length);
  globalThis.crypto.getRandomValues(arr);
  return arr;
}

export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode.apply(null, Array.from(slice));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function toBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str);
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(b64url: string): string {
  let b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4 !== 0) b64 += "=";
  const bytes = base64ToBytes(b64);
  return new TextDecoder().decode(bytes);
}

export function generateKeyBase64(): string {
  return bytesToBase64(randomBytes(32)); // 256-bit AES key
}

export function generateToken(): string {
  return toHex(randomBytes(24)); // 192-bit bearer token
}

export function generateDeviceId(): string {
  return "jhola-" + toHex(randomBytes(8));
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const view = data instanceof Uint8Array ? data : new Uint8Array(data);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  const digest = await getSubtle().digest("SHA-256", copy.buffer);
  return toHex(new Uint8Array(digest));
}

async function importAesKey(keyB64: string): Promise<CryptoKey> {
  const raw = base64ToBytes(keyB64);
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  return getSubtle().importKey("raw", copy.buffer, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptBytes(plain: Uint8Array, keyB64: string): Promise<Uint8Array> {
  const key = await importAesKey(keyB64);
  const iv = randomBytes(12);
  const plainCopy = new Uint8Array(plain.byteLength);
  plainCopy.set(plain);
  const cipherBuf = await getSubtle().encrypt({ name: "AES-GCM", iv: iv.buffer as ArrayBuffer }, key, plainCopy.buffer);
  const cipherBytes = new Uint8Array(cipherBuf);
  const out = new Uint8Array(iv.length + cipherBytes.length);
  out.set(iv, 0);
  out.set(cipherBytes, iv.length);
  return out;
}

export async function decryptBytes(blob: Uint8Array, keyB64: string): Promise<Uint8Array> {
  if (blob.length < 13) {
    throw new Error("Encrypted payload is too short.");
  }
  const key = await importAesKey(keyB64);
  const iv = new Uint8Array(12);
  iv.set(blob.subarray(0, 12));
  const cipher = new Uint8Array(blob.length - 12);
  cipher.set(blob.subarray(12));
  const plainBuf = await getSubtle().decrypt({ name: "AES-GCM", iv: iv.buffer as ArrayBuffer }, key, cipher.buffer);
  return new Uint8Array(plainBuf);
}

export async function encryptJson(obj: unknown, keyB64: string): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  const enc = await encryptBytes(bytes, keyB64);
  return bytesToBase64(enc);
}

export async function decryptJson<T>(b64: string, keyB64: string): Promise<T> {
  const enc = base64ToBytes(b64);
  const plain = await decryptBytes(enc, keyB64);
  return JSON.parse(new TextDecoder().decode(plain)) as T;
}
