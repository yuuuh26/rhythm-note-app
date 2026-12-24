// WebCrypto module for かさね (rhythm-note-app)
// Works in both modern browsers and Node.js (WebCrypto API).
// Implements DESIGN §6.3 (daily key, PBKDF2-HMAC-SHA-256 wrapping, AES-256-GCM snapshot encryption)
// and §6.5 (256 KiB chunking & SHA-256 integrity verification).

import { CONFIG } from './config.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function getSubtle() {
  const c = globalThis.crypto;
  if (!c || !c.subtle) {
    throw new Error('WebCrypto API is not available');
  }
  return c.subtle;
}

export function randomBytes(length) {
  const buf = new Uint8Array(length);
  globalThis.crypto.getRandomValues(buf);
  return buf;
}

export function generateUuid() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = bytesToHex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function generateDeviceId() {
  // 16 random bytes (128-bit), base64url without padding (no '|' delimiter)
  return base64urlEncode(randomBytes(16));
}

export function generateKeyId() {
  return `k_${bytesToHex(randomBytes(12))}`;
}

export function utf8Encode(str) {
  return encoder.encode(str);
}

export function utf8Decode(bytes) {
  return decoder.decode(bytes);
}

export function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function base64urlEncode(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < arr.length; i += chunk) {
    binary += String.fromCharCode(...arr.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64urlDecode(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]*$/.test(str)) {
    throw new Error('Invalid base64url string');
  }
  let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = base64.length % 4;
  if (pad === 1) throw new Error('Invalid base64url length');
  if (pad > 0) base64 += '='.repeat(4 - pad);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function sha256Bytes(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await getSubtle().digest('SHA-256', arr);
  return new Uint8Array(digest);
}

export async function sha256Hex(bytes) {
  return bytesToHex(await sha256Bytes(bytes));
}

export function bytesEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function assertNoDelimiter(val, name) {
  if (typeof val !== 'string' || val.length === 0 || val.includes('|')) {
    throw new Error(`Invalid ${name}`);
  }
}

export function buildWrapAad(keyId, version = CONFIG.keyEnvelopeVersion) {
  assertNoDelimiter(keyId, 'keyId');
  return utf8Encode(`${CONFIG.appId}|wrap|${version}|${keyId}`);
}

export function buildBackupAad(keyId, opId, revision, version = CONFIG.backupFormatVersion) {
  assertNoDelimiter(keyId, 'keyId');
  assertNoDelimiter(opId, 'opId');
  if (!Number.isInteger(revision) || revision < 0) {
    throw new Error('Invalid revision');
  }
  return utf8Encode(`${CONFIG.appId}|backup|${version}|${keyId}|${opId}|${revision}`);
}

/**
 * Derive 256-bit AES-GCM wrapping key from passphrase (NFC-normalized, never trimmed).
 */
async function deriveWrappingKey(passphrase, salt, iterations) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('復号用パスフレーズを入力してください');
  }
  if (iterations !== CONFIG.kdfIterations) {
    throw new Error('未対応のKDF反復回数です');
  }
  if (!(salt instanceof Uint8Array) || salt.length !== 16) {
    throw new Error('不正なsaltです');
  }

  const normalized = passphrase.normalize('NFC');
  const passBytes = utf8Encode(normalized);
  try {
    const subtle = getSubtle();
    const baseKey = await subtle.importKey('raw', passBytes, 'PBKDF2', false, ['deriveKey']);
    return await subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt,
        iterations,
        hash: 'SHA-256',
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  } finally {
    passBytes.fill(0);
  }
}

/**
 * Import raw 32-byte material into an AES-GCM-256 CryptoKey (default extractable=false).
 */
export async function importDailyKey(rawKeyBytes, { extractable = false } = {}) {
  if (!(rawKeyBytes instanceof Uint8Array) || rawKeyBytes.length !== 32) {
    throw new Error('日常鍵の素材は32バイトである必要があります');
  }
  return getSubtle().importKey(
    'raw',
    rawKeyBytes,
    { name: 'AES-GCM', length: 256 },
    Boolean(extractable),
    ['encrypt', 'decrypt']
  );
}

/**
 * Generate new daily key (extractable=false CryptoKey) and its passphrase-wrapped envelope.
 * Supports optional deterministic injection of rawKeyBytes, keyId, salt, iv for tests (§8.2).
 */
export async function createDailyKeyAndEnvelope(passphrase, options = {}) {
  const keyId = options.keyId || generateKeyId();
  const rawMaterial = options.rawKeyBytes
    ? new Uint8Array(options.rawKeyBytes)
    : randomBytes(32);
  const salt = options.salt ? new Uint8Array(options.salt) : randomBytes(16);
  const iv = options.iv ? new Uint8Array(options.iv) : randomBytes(12);
  const iterations = options.iterations ?? CONFIG.kdfIterations;

  try {
    const envelope = await wrapDailyKeyMaterial(rawMaterial, passphrase, {
      keyId,
      salt,
      iv,
      iterations,
    });
    const cryptoKey = await importDailyKey(rawMaterial, { extractable: false });
    return {
      keyRecord: {
        keyId,
        version: CONFIG.keyEnvelopeVersion,
        cryptoKey,
      },
      envelope,
    };
  } finally {
    rawMaterial.fill(0);
  }
}

/**
 * Wrap raw 32-byte key material with passphrase using PBKDF2-HMAC-SHA-256 + AES-256-GCM.
 */
export async function wrapDailyKeyMaterial(rawKeyBytes, passphrase, options = {}) {
  if (!(rawKeyBytes instanceof Uint8Array) || rawKeyBytes.length !== 32) {
    throw new Error('日常鍵素材は32バイトである必要があります');
  }
  const keyId = options.keyId || generateKeyId();
  assertNoDelimiter(keyId, 'keyId');
  const salt = options.salt ? new Uint8Array(options.salt) : randomBytes(16);
  const iv = options.iv ? new Uint8Array(options.iv) : randomBytes(12);
  const iterations = options.iterations ?? CONFIG.kdfIterations;

  if (iv.length !== 12) {
    throw new Error('ラップIVは12バイトである必要があります');
  }

  const wrapKey = await deriveWrappingKey(passphrase, salt, iterations);
  const aad = buildWrapAad(keyId, CONFIG.keyEnvelopeVersion);
  const encrypted = new Uint8Array(
    await getSubtle().encrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
      wrapKey,
      rawKeyBytes
    )
  );

  return {
    version: CONFIG.keyEnvelopeVersion,
    keyId,
    kdf: CONFIG.kdfName,
    iterations,
    salt: base64urlEncode(salt),
    iv: base64urlEncode(iv),
    wrappedKey: base64urlEncode(encrypted),
  };
}

/**
 * Unwrap daily key envelope with passphrase and return non-extractable CryptoKey.
 */
export async function unwrapDailyKeyEnvelope(envelope, passphrase, options = {}) {
  if (!envelope || typeof envelope !== 'object') {
    throw new Error('鍵の控えの形式が不正です');
  }
  if (envelope.version !== CONFIG.keyEnvelopeVersion) {
    throw new Error('未対応の鍵控え形式です');
  }
  if (envelope.kdf !== CONFIG.kdfName || envelope.iterations !== CONFIG.kdfIterations) {
    throw new Error('未対応の鍵導出設定です');
  }
  assertNoDelimiter(envelope.keyId, 'keyId');

  const salt = base64urlDecode(envelope.salt);
  const iv = base64urlDecode(envelope.iv);
  const wrappedBytes = base64urlDecode(envelope.wrappedKey);
  if (salt.length !== 16 || iv.length !== 12 || wrappedBytes.length !== 48) {
    throw new Error('鍵の控えのデータ長が不正です');
  }

  const wrapKey = await deriveWrappingKey(passphrase, salt, envelope.iterations);
  const aad = buildWrapAad(envelope.keyId, envelope.version);

  let rawBytes;
  try {
    rawBytes = new Uint8Array(
      await getSubtle().decrypt(
        { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
        wrapKey,
        wrappedBytes
      )
    );
  } catch {
    throw new Error('鍵を取り出せません。復号用パスフレーズを確認してください');
  }

  try {
    if (rawBytes.length !== 32) {
      throw new Error('取り出した鍵のサイズが不正です');
    }
    const cryptoKey = await importDailyKey(rawBytes, {
      extractable: Boolean(options.extractable),
    });
    return {
      keyId: envelope.keyId,
      version: envelope.version,
      cryptoKey,
    };
  } finally {
    rawBytes.fill(0);
  }
}

/**
 * Verify that two AES-GCM CryptoKeys represent the exact same key via challenge round-trip (§6.3).
 */
export async function verifyKeysMatch(keyA, keyB) {
  const challenge = randomBytes(32);
  const iv = randomBytes(12);
  const aad = utf8Encode(`${CONFIG.appId}|verify|1`);
  const subtle = getSubtle();
  const cipher = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
    keyA,
    challenge
  );
  try {
    const plain = new Uint8Array(
      await subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
        keyB,
        cipher
      )
    );
    return bytesEqual(challenge, plain);
  } catch {
    return false;
  } finally {
    challenge.fill(0);
  }
}

/**
 * Sort data collections by primary key for deterministic snapshot bytes (§6.3).
 */
export function canonicalizeBusinessData(data) {
  const sortBy = (arr, key) =>
    (Array.isArray(arr) ? arr : [])
      .slice()
      .sort((a, b) => (String(a?.[key] ?? '') < String(b?.[key] ?? '') ? -1 : String(a?.[key] ?? '') > String(b?.[key] ?? '') ? 1 : 0));

  const profileOnly = (Array.isArray(data?.settings) ? data.settings : []).filter(
    (s) => s && s.key === 'profile'
  );

  return {
    periods: sortBy(data?.periods, 'id'),
    daily: sortBy(data?.daily, 'date'),
    attempts: sortBy(data?.attempts, 'date'),
    ovulations: sortBy(data?.ovulations, 'date'),
    pregnancies: sortBy(data?.pregnancies, 'id'),
    settings:
      profileOnly.length > 0
        ? [{ key: 'profile', calendarStart: profileOnly[0].calendarStart === 'mon' ? 'mon' : 'sun' }]
        : [{ key: 'profile', calendarStart: 'sun' }],
  };
}

/**
 * Encrypt full snapshot payload into outer envelope JSON bytes (§6.3).
 */
export async function encryptBackupSnapshot(
  { opId, revision, createdAt, data },
  { cryptoKey, keyId, iv: injectedIv } = {}
) {
  assertNoDelimiter(keyId, 'keyId');
  assertNoDelimiter(opId, 'opId');
  if (!Number.isInteger(revision) || revision < 0) {
    throw new Error('Invalid revision');
  }

  const plaintextPayload = {
    appId: CONFIG.appId,
    schemaVersion: CONFIG.schemaVersion,
    opId,
    revision,
    createdAt: createdAt || new Date().toISOString(),
    data: canonicalizeBusinessData(data),
  };

  const plaintextBytes = utf8Encode(JSON.stringify(plaintextPayload));
  const iv = injectedIv ? new Uint8Array(injectedIv) : randomBytes(12);
  if (iv.length !== 12) {
    throw new Error('IV must be 12 bytes');
  }

  const aad = buildBackupAad(keyId, opId, revision, CONFIG.backupFormatVersion);
  const cipherWithTag = new Uint8Array(
    await getSubtle().encrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
      cryptoKey,
      plaintextBytes
    )
  );

  const envelope = {
    v: CONFIG.backupFormatVersion,
    alg: 'A256GCM',
    keyId,
    opId,
    revision,
    iv: base64urlEncode(iv),
    ciphertext: base64urlEncode(cipherWithTag),
  };

  const envelopeBytes = utf8Encode(JSON.stringify(envelope));
  if (envelopeBytes.length > CONFIG.maxBackupBytes) {
    throw new Error('バックアップサイズが上限（16 MiB）を超えています');
  }
  const sha256 = await sha256Hex(envelopeBytes);

  return {
    envelope,
    envelopeBytes,
    plaintextPayload,
    plaintextBytes,
    sha256,
  };
}

/**
 * Decrypt outer envelope JSON bytes and verify metadata/integrity (§6.3 & §6.5).
 */
export async function decryptBackupSnapshot(
  envelopeBytes,
  { cryptoKey, expectedKeyId, expectedOpId, expectedRevision } = {}
) {
  const bytes =
    envelopeBytes instanceof Uint8Array ? envelopeBytes : new Uint8Array(envelopeBytes);

  let envelope;
  try {
    envelope = JSON.parse(utf8Decode(bytes));
  } catch {
    throw new Error('暗号化データのJSON解析に失敗しました');
  }

  if (!envelope || typeof envelope !== 'object') {
    throw new Error('暗号化データの形式が不正です');
  }
  if (envelope.v !== CONFIG.backupFormatVersion) {
    throw new Error('未対応のバックアップ形式バージョンです');
  }
  if (envelope.alg !== 'A256GCM') {
    throw new Error('未対応の暗号方式です');
  }
  assertNoDelimiter(envelope.keyId, 'keyId');
  assertNoDelimiter(envelope.opId, 'opId');
  if (!Number.isInteger(envelope.revision) || envelope.revision < 0) {
    throw new Error('更新番号が不正です');
  }

  if (expectedKeyId !== undefined && envelope.keyId !== expectedKeyId) {
    throw new Error('鍵IDが一致しません');
  }
  if (expectedOpId !== undefined && envelope.opId !== expectedOpId) {
    throw new Error('処理IDが一致しません');
  }
  if (expectedRevision !== undefined && envelope.revision !== expectedRevision) {
    throw new Error('更新番号が一致しません');
  }

  const iv = base64urlDecode(envelope.iv);
  const cipherWithTag = base64urlDecode(envelope.ciphertext);
  if (iv.length !== 12 || cipherWithTag.length < 16) {
    throw new Error('暗号データのIVまたはタグ長が不正です');
  }

  const aad = buildBackupAad(envelope.keyId, envelope.opId, envelope.revision, envelope.v);

  let plaintextBytes;
  try {
    plaintextBytes = new Uint8Array(
      await getSubtle().decrypt(
        { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
        cryptoKey,
        cipherWithTag
      )
    );
  } catch {
    throw new Error('復号または認証タグの検証に失敗しました');
  }

  let payload;
  try {
    payload = JSON.parse(utf8Decode(plaintextBytes));
  } catch {
    throw new Error('復号後のJSON解析に失敗しました');
  }

  if (!payload || typeof payload !== 'object') {
    throw new Error('復号後のデータ構造が不正です');
  }
  if (payload.appId !== CONFIG.appId) {
    throw new Error('対象アプリが一致しません');
  }
  if (payload.schemaVersion !== CONFIG.schemaVersion) {
    throw new Error('未対応のスキーマバージョンです');
  }
  if (payload.opId !== envelope.opId || payload.revision !== envelope.revision) {
    throw new Error('暗号文の外側と内側の識別子が一致しません');
  }

  return {
    envelope,
    payload,
    plaintextBytes,
  };
}

/**
 * Split Uint8Array into 256 KiB chunks with SHA-256 per chunk (§6.5).
 */
export async function splitIntoChunks(bytes, chunkSize = CONFIG.chunkBytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (arr.length === 0) {
    throw new Error('空のデータは分割できません');
  }
  if (arr.length > CONFIG.maxBackupBytes) {
    throw new Error('バックアップサイズが上限（16 MiB）を超えています');
  }
  const chunks = [];
  let index = 0;
  for (let offset = 0; offset < arr.length; offset += chunkSize) {
    const slice = arr.subarray(offset, Math.min(offset + chunkSize, arr.length));
    chunks.push({
      index,
      bytes: slice,
      byteLength: slice.length,
      sha256: await sha256Hex(slice),
    });
    index += 1;
  }
  if (chunks.length > CONFIG.maxBackupChunks) {
    throw new Error('分割数が上限（64片）を超えています');
  }
  return chunks;
}

/**
 * Concatenate ordered chunk Uint8Arrays into a single Uint8Array.
 */
export function joinChunks(chunkByteArrays) {
  const total = chunkByteArrays.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunkByteArrays) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}
