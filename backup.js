// Cloud backup client for かさね (rhythm-note-app)
// Implements DESIGN §6.3, §6.4, §6.5, §6.6, §6.7, and §10.3-10.4 (Bearer auth over CORS).

import { CONFIG } from './config.js';
import {
  bytesEqual,
  createDailyKeyAndEnvelope,
  decryptBackupSnapshot,
  encryptBackupSnapshot,
  generateDeviceId,
  joinChunks,
  sha256Hex,
  splitIntoChunks,
  unwrapDailyKeyEnvelope,
  verifyKeysMatch,
} from './crypto.js';
import {
  clearAuthPass,
  deleteOutboxRow,
  enqueueManualBackupIfNeeded,
  getAuthPass,
  getDailyKeyRecord,
  getOutboxRows,
  isBusinessDataEmpty,
  loadAllState,
  putOutboxRow,
  readSnapshotForBackup,
  saveAuthPass,
  saveDailyKeyRecord,
  updateBackupState,
  updateDeviceSettings,
  validateBusinessData,
} from './records.js';

let syncTimerId = null;
let statusListeners = new Set();
let activePhase = null; // null | 'uploading' | 'verifying'
let inFlightPromise = null;
let pausedForRestore = false;

export function subscribeBackupStatus(listener) {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

function notifyStatus(detail = {}) {
  for (const fn of statusListeners) {
    try {
      fn({ activePhase, ...detail });
    } catch {
      // ignore listener errors
    }
  }
}

export function setBackupPausedForRestore(paused) {
  pausedForRestore = Boolean(paused);
  if (pausedForRestore && syncTimerId) {
    clearTimeout(syncTimerId);
    syncTimerId = null;
  }
}

export function getActiveSyncPhase() {
  return activePhase;
}

function buildApiUrl(path) {
  const base = CONFIG.apiBase.replace(/\/+$/, '');
  return `${base}/api/v1${path}`;
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.requestTimeoutMs);
  try {
    return await fetch(url, {
      ...options,
      credentials: 'omit',
      redirect: 'error',
      mode: 'cors',
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function getValidAuthHeaders() {
  const auth = await getAuthPass();
  if (!auth || !auth.pass || !auth.deviceId) {
    const err = new Error('未接続です');
    err.status = 401;
    err.code = 'NO_AUTH';
    throw err;
  }
  if (auth.expiresAt && Date.parse(auth.expiresAt) <= Date.now()) {
    const err = new Error('認証期限切れです。再接続してください');
    err.status = 401;
    err.code = 'AUTH_EXPIRED';
    throw err;
  }
  return {
    Authorization: `Bearer ${auth.pass}`,
    'X-RN-Device-Id': auth.deviceId,
  };
}

async function apiRequest(path, { method = 'GET', auth = true, body = undefined, contentType = 'application/json', rawResponse = false } = {}) {
  const headers = {};
  if (auth) {
    Object.assign(headers, await getValidAuthHeaders());
  }
  let payloadBody;
  if (body !== undefined) {
    if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
      headers['Content-Type'] = 'application/octet-stream';
      payloadBody = body;
    } else {
      headers['Content-Type'] = contentType;
      payloadBody = JSON.stringify(body);
    }
  }

  let res;
  try {
    res = await fetchWithTimeout(buildApiUrl(path), {
      method,
      headers,
      body: payloadBody,
    });
  } catch (err) {
    const netErr = new Error(
      err?.name === 'AbortError'
        ? '通信がタイムアウトしました'
        : '通信に失敗しました'
    );
    netErr.isNetworkError = true;
    throw netErr;
  }

  if (!res.ok) {
    let errJson = null;
    try {
      errJson = await res.json();
    } catch {
      // ignore
    }
    const err = new Error(errJson?.message || `サーバーエラー (${res.status})`);
    err.status = res.status;
    err.code = errJson?.code || null;
    err.retryAfter = errJson?.retryAfter || res.headers.get('Retry-After') || null;
    throw err;
  }

  if (res.status === 204) return null;
  if (rawResponse) {
    return new Uint8Array(await res.arrayBuffer());
  }
  return res.json();
}

/**
 * Step 1 of connection/reconnection: authenticate with recoveryKey and store Bearer pass (§10.3-10.4).
 */
export async function connectWithRecoveryKey(recoveryKey) {
  if (typeof recoveryKey !== 'string' || recoveryKey.trim().length === 0) {
    throw new Error('接続用復旧キーを入力してください');
  }
  const state = await loadAllState();
  const deviceId = state.backupState.deviceId || generateDeviceId();
  if (!state.backupState.deviceId) {
    await updateBackupState({ deviceId });
  }

  const res = await apiRequest('/sessions', {
    method: 'POST',
    auth: false,
    body: { recoveryKey, deviceId },
  });

  await saveAuthPass({
    pass: res.pass,
    deviceId: res.deviceId || deviceId,
    expiresAt: res.expiresAt,
    issuedAt: new Date().toISOString(),
  });

  await updateBackupState({
    deviceId: res.deviceId || deviceId,
    lastError: null,
  });

  return {
    initialized: Boolean(res.initialized),
    deviceId: res.deviceId || deviceId,
    expiresAt: res.expiresAt,
  };
}

/**
 * Fetch key envelope metadata from server. Returns null on 404.
 */
export async function fetchKeyEnvelope() {
  try {
    return await apiRequest('/key-envelope', { method: 'GET', auth: true });
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

/**
 * First-time key creation, wrap with passphrase, register on server, read back and verify (§6.3).
 */
export async function setupInitialCloudKey(recoveryKey, passphrase, confirmPassphrase) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('復号用パスフレーズを入力してください');
  }
  if (passphrase !== confirmPassphrase) {
    throw new Error('確認用の復号用パスフレーズが一致しません');
  }

  // Verify neither key envelope nor backups already exist (§6.3)
  const existingEnv = await fetchKeyEnvelope();
  if (existingEnv) {
    throw new Error('すでにクラウドに鍵の控えが登録されています。復旧手順を使ってください');
  }
  const existingBackups = await listCloudBackups();
  if (existingBackups.length > 0) {
    throw new Error('鍵の控えがないのに履歴が存在する異常状態です。自動保存を停止しました');
  }

  const { keyRecord, envelope } = await createDailyKeyAndEnvelope(passphrase);

  await apiRequest('/key-envelope', {
    method: 'POST',
    auth: true,
    body: {
      recoveryKey,
      envelope,
    },
  });

  // Read back envelope from server, unwrap with passphrase, and verify round-trip (§6.3)
  const fetched = await fetchKeyEnvelope();
  if (!fetched) {
    throw new Error('登録した鍵の控えを読み戻せませんでした');
  }
  const unwrapped = await unwrapDailyKeyEnvelope(fetched, passphrase, { extractable: false });
  const matched = await verifyKeysMatch(keyRecord.cryptoKey, unwrapped.cryptoKey);
  if (!matched) {
    throw new Error('鍵の読み戻し検証に失敗しました');
  }

  await saveDailyKeyRecord(keyRecord);
  await updateDeviceSettings({ keyId: keyRecord.keyId, autoBackup: true });
  await updateBackupState({
    connection: 'connected',
    baseBackupId: null,
    lastError: null,
  });

  notifyStatus({ event: 'connected' });
  return { keyId: keyRecord.keyId };
}

/**
 * Recover existing daily key from cloud envelope using passphrase (§6.6.2).
 */
export async function recoverCloudKeyWithPassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('復号用パスフレーズを入力してください');
  }
  const fetched = await fetchKeyEnvelope();
  if (!fetched) {
    throw new Error('クラウドに鍵の控えが見つかりません');
  }

  const unwrapped = await unwrapDailyKeyEnvelope(fetched, passphrase, { extractable: false });
  await saveDailyKeyRecord(unwrapped);
  await updateDeviceSettings({ keyId: unwrapped.keyId });
  await updateBackupState({
    connection: 'connected',
    lastError: null,
  });

  notifyStatus({ event: 'key_recovered' });
  return { keyId: unwrapped.keyId };
}

/**
 * Enable auto-backup on existing connected device (after user confirms initial or adopt-latest).
 */
export async function enableAutoBackup({ baseBackupId = undefined, triggerInitialUpload = false } = {}) {
  await updateDeviceSettings({ autoBackup: true });
  const patch = { connection: 'connected', lastError: null };
  if (baseBackupId !== undefined) patch.baseBackupId = baseBackupId;
  await updateBackupState(patch);
  if (triggerInitialUpload) {
    await triggerManualBackupNow();
  }
  notifyStatus({ event: 'auto_backup_enabled' });
}

/**
 * List sessions (devices) (§10.4).
 */
export async function listSessions() {
  const res = await apiRequest('/sessions', { method: 'GET', auth: true });
  return res?.sessions || [];
}

/**
 * Revoke a single device (requires recoveryKey re-confirmation, §10.4).
 */
export async function revokeDeviceSession(targetDeviceId, recoveryKey) {
  await apiRequest(`/sessions/${encodeURIComponent(targetDeviceId)}/revoke`, {
    method: 'POST',
    auth: true,
    body: { recoveryKey },
  });
  const state = await loadAllState();
  if (targetDeviceId === state.backupState.deviceId) {
    await clearAuthPass();
    await updateBackupState({ connection: 'revoked', lastError: '端末の認証が取り消されました' });
  }
  notifyStatus({ event: 'session_revoked' });
}

/**
 * Revoke all devices including self (requires recoveryKey re-confirmation, §10.4).
 */
export async function revokeAllDeviceSessions(recoveryKey) {
  await apiRequest('/sessions/revoke-all', {
    method: 'POST',
    auth: true,
    body: { recoveryKey },
  });
  await clearAuthPass();
  await updateBackupState({ connection: 'revoked', lastError: '全端末の認証を取り消しました' });
  notifyStatus({ event: 'all_revoked' });
}

/**
 * List committed backups (up to 5 latest, §6.2).
 */
export async function listCloudBackups() {
  const res = await apiRequest('/backups', { method: 'GET', auth: true });
  return res?.backups || [];
}

/**
 * Download all chunks of a backup, verify integrity, decrypt, and validate business data (§6.5 & §6.6.3).
 */
export async function downloadAndVerifyBackup(backupId, { expectedEnvelopeBytes = null, expectedPlaintextBytes = null } = {}) {
  const meta = await apiRequest(`/backups/${encodeURIComponent(backupId)}`, {
    method: 'GET',
    auth: true,
  });

  if (!meta || !Number.isInteger(meta.chunkCount) || meta.chunkCount < 1) {
    throw new Error('バックアップのメタ情報が不正です');
  }

  const chunkArrays = [];
  for (let i = 0; i < meta.chunkCount; i += 1) {
    const chunkBytes = await apiRequest(
      `/backups/${encodeURIComponent(backupId)}/chunks/${i}`,
      { method: 'GET', auth: true, rawResponse: true }
    );
    chunkArrays.push(chunkBytes);
  }

  const combined = joinChunks(chunkArrays);
  if (combined.length !== meta.totalBytes) {
    throw new Error('取得したバックアップの総バイト数が一致しません');
  }

  const digest = await sha256Hex(combined);
  if (digest !== meta.sha256) {
    throw new Error('取得したバックアップのSHA-256ハッシュが一致しません');
  }

  if (expectedEnvelopeBytes && !bytesEqual(combined, expectedEnvelopeBytes)) {
    throw new Error('サーバーから読み戻した暗号データが端末のデータと一致しません');
  }

  const keyRec = await getDailyKeyRecord(meta.keyId);
  if (!keyRec || !keyRec.cryptoKey) {
    throw new Error('復号に必要な日常鍵が端末にありません。パスフレーズで鍵を取り出してください');
  }

  const decrypted = await decryptBackupSnapshot(combined, {
    cryptoKey: keyRec.cryptoKey,
    expectedKeyId: meta.keyId,
    expectedOpId: meta.opId,
    expectedRevision: meta.revision,
  });

  if (expectedPlaintextBytes && !bytesEqual(decrypted.plaintextBytes, expectedPlaintextBytes)) {
    throw new Error('読み戻し復号後の平文が送信元と一致しません');
  }

  const validatedData = validateBusinessData(decrypted.payload.data);
  return {
    meta,
    envelope: decrypted.envelope,
    payload: decrypted.payload,
    data: validatedData,
  };
}

/**
 * Run exclusive upload worker across tabs using Web Locks if available (§6.4.3).
 */
async function withSyncLock(fn) {
  if (typeof navigator !== 'undefined' && navigator.locks?.request) {
    return navigator.locks.request(
      `${CONFIG.appId}-backup-sync`,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) return { skipped: true };
        return fn();
      }
    );
  }
  return fn();
}

/**
 * Schedule sync based on outbox rows.
 */
export async function scheduleBackupSync() {
  if (syncTimerId) {
    clearTimeout(syncTimerId);
    syncTimerId = null;
  }
  if (pausedForRestore) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

  const state = await loadAllState();
  if (state.backupState.connection !== 'connected') return;
  if (!state.device.keyId) return;

  const rows = state.outbox || [];
  if (rows.length === 0) return;

  const sending = rows.find((r) => r.state === 'sending');
  const pending = rows.find((r) => r.state === 'pending');
  const target = sending || pending;
  if (!target) return;

  const nextMs = target.nextTryAt ? Date.parse(target.nextTryAt) : Date.now();
  const delay = Math.max(0, nextMs - Date.now());

  syncTimerId = setTimeout(() => {
    syncTimerId = null;
    processOutboxOnce().catch(() => {});
  }, delay);
}

/**
 * Immediate manual backup ("今すぐクラウド保存", skips 3s wait, §6.4.7).
 */
export async function triggerManualBackupNow() {
  const state = await loadAllState();
  if (state.backupState.connection !== 'connected') {
    throw new Error('クラウドに接続されていません');
  }
  if (!state.device.keyId) {
    throw new Error('日常鍵が設定されていません');
  }
  const res = await enqueueManualBackupIfNeeded();
  if (!res.enqueued && res.reason === 'empty') {
    throw new Error('端末は空のため送信できません');
  }
  if (!res.enqueued && res.reason === 'already_synced') {
    return { status: 'already_synced' };
  }
  if (syncTimerId) {
    clearTimeout(syncTimerId);
    syncTimerId = null;
  }
  return processOutboxOnce();
}

/**
 * Process a single sending or pending outbox item with full read-back verification (§6.4 & §6.5).
 */
export async function processOutboxOnce() {
  if (pausedForRestore) return { skipped: true };
  if (inFlightPromise) return inFlightPromise;

  inFlightPromise = withSyncLock(async () => {
    try {
      const state = await loadAllState();
      if (state.backupState.connection !== 'connected' || !state.device.keyId) {
        return { skipped: true };
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { skipped: true, reason: 'offline' };
      }

      const auth = await getAuthPass();
      if (!auth || !auth.pass) {
        await updateBackupState({ connection: 'expired', lastError: '認証情報が見つかりません' });
        notifyStatus({ event: 'auth_expired' });
        return { stopped: true };
      }
      if (auth.expiresAt && Date.parse(auth.expiresAt) <= Date.now()) {
        await updateBackupState({ connection: 'expired', lastError: '認証期限切れ' });
        notifyStatus({ event: 'auth_expired' });
        return { stopped: true };
      }

      const keyRec = await getDailyKeyRecord(state.device.keyId);
      if (!keyRec || !keyRec.cryptoKey) {
        await updateBackupState({ connection: 'error', lastError: '日常鍵が見つかりません。鍵を確認してください' });
        notifyStatus({ event: 'key_missing' });
        return { stopped: true };
      }

      let rows = await getOutboxRows();
      let job = rows.find((r) => r.state === 'sending');
      let plaintextBytesForVerify = null;

      if (!job) {
        const pending = rows.find((r) => r.state === 'pending');
        if (!pending) return { idle: true };

        // Freeze snapshot atomically (§6.4.3)
        let snap = await readSnapshotForBackup();
        if (isBusinessDataEmpty(snap.data)) {
          await deleteOutboxRow(pending.opId);
          notifyStatus({ event: 'empty_skipped' });
          return { skipped: true, reason: 'empty' };
        }

        let encrypted = await encryptBackupSnapshot(
          {
            opId: pending.opId,
            revision: snap.revision,
            data: snap.data,
          },
          {
            cryptoKey: keyRec.cryptoKey,
            keyId: keyRec.keyId,
          }
        );

        // Re-check revision & outbox after encryption (§6.4.3)
        const latestRows = await getOutboxRows();
        const latestPending = latestRows.find((r) => r.opId === pending.opId && r.state === 'pending');
        const recheckSnap = await readSnapshotForBackup();
        if (!latestPending || recheckSnap.revision !== snap.revision) {
          // Revision moved while encrypting: discard un-sent ciphertext and reschedule
          await scheduleBackupSync();
          return { restarted: true };
        }

        plaintextBytesForVerify = encrypted.plaintextBytes;
        job = {
          ...pending,
          revision: snap.revision,
          state: 'sending',
          baseBackupId: snap.backupState?.baseBackupId ?? null,
          envelope: encrypted.envelopeBytes,
          sha256: encrypted.sha256,
          nextTryAt: null,
        };
        await putOutboxRow(job);
      }

      activePhase = 'uploading';
      notifyStatus({ event: 'uploading', opId: job.opId, revision: job.revision });

      const envelopeBytes =
        job.envelope instanceof Uint8Array ? job.envelope : new Uint8Array(job.envelope);
      const chunks = await splitIntoChunks(envelopeBytes, CONFIG.chunkBytes);

      // Step 1: Create or resume staging backup (idempotent by opId)
      const createRes = await apiRequest('/backups', {
        method: 'POST',
        auth: true,
        body: {
          opId: job.opId,
          revision: job.revision,
          baseBackupId: job.baseBackupId ?? null,
          keyId: keyRec.keyId,
          formatVersion: CONFIG.backupFormatVersion,
          totalBytes: envelopeBytes.length,
          chunkCount: chunks.length,
          sha256: job.sha256,
        },
      });

      const backupId = createRes.backupId;
      let committedResult = null;

      if (createRes.status === 'committed') {
        // Previous commit succeeded but response was lost (§6.4.5)
        committedResult = createRes;
      } else {
        const uploadedSet = new Set(createRes.uploadedChunks || []);
        for (const chunk of chunks) {
          if (uploadedSet.has(chunk.index)) continue;
          await apiRequest(
            `/backups/${encodeURIComponent(backupId)}/chunks/${chunk.index}`,
            {
              method: 'PUT',
              auth: true,
              body: chunk.bytes,
            }
          );
        }

        // Step 2: Mandatory read-back & authenticated decryption verification (§6.5)
        activePhase = 'verifying';
        notifyStatus({ event: 'verifying', opId: job.opId, revision: job.revision });

        await downloadAndVerifyBackup(backupId, {
          expectedEnvelopeBytes: envelopeBytes,
          expectedPlaintextBytes: plaintextBytesForVerify,
        });

        // Step 3: Commit verified backup
        committedResult = await apiRequest(
          `/backups/${encodeURIComponent(backupId)}/commit`,
          {
            method: 'POST',
            auth: true,
            body: {
              opId: job.opId,
              baseBackupId: job.baseBackupId ?? null,
            },
          }
        );
      }

      // Step 4: Only after commit succeeds, mark local success & remove sending row
      await deleteOutboxRow(job.opId);
      const latestState = await loadAllState();
      await updateBackupState({
        lastSuccessRevision: Math.max(latestState.backupState.lastSuccessRevision || 0, job.revision),
        lastSuccessAt: committedResult.committedAt || new Date().toISOString(),
        baseBackupId: committedResult.backupId || backupId,
        lastError: null,
        restoreStatus: null,
      });

      activePhase = null;
      notifyStatus({ event: 'committed', backupId: committedResult.backupId || backupId });

      // If another pending row arrived during upload, schedule it immediately (§6.4.4)
      await scheduleBackupSync();
      return { committed: true, backupId: committedResult.backupId || backupId };
    } catch (err) {
      activePhase = null;
      await handleUploadError(err);
      throw err;
    } finally {
      inFlightPromise = null;
    }
  });

  return inFlightPromise;
}

async function handleUploadError(err) {
  const status = err?.status;
  const rows = await getOutboxRows();
  const sending = rows.find((r) => r.state === 'sending');

  if (status === 401) {
    await updateBackupState({
      connection: 'expired',
      lastError: '認証期限切れです。再接続してください',
    });
    notifyStatus({ event: 'auth_expired' });
    return;
  }
  if (status === 403) {
    await updateBackupState({
      connection: 'revoked',
      lastError: '端末の認証が取り消されました',
    });
    notifyStatus({ event: 'auth_revoked' });
    return;
  }
  if (status === 409) {
    await updateBackupState({
      connection: 'conflict',
      lastError: '履歴の確認が必要です（クラウド側が更新されています）',
    });
    notifyStatus({ event: 'conflict' });
    return;
  }
  if (status === 400 || status === 413) {
    await updateBackupState({
      connection: 'error',
      lastError: err.message || '送信エラーが発生しました',
    });
    notifyStatus({ event: 'error', message: err.message });
    return;
  }
  if (status === 429) {
    const retryMs = err.retryAfter ? Date.parse(err.retryAfter) : Date.now() + 900_000;
    const nextTryAt = new Date(Number.isNaN(retryMs) ? Date.now() + 900_000 : retryMs).toISOString();
    if (sending) {
      await putOutboxRow({ ...sending, nextTryAt });
    }
    await updateBackupState({ lastError: '試行回数上限のため一時停止中です' });
    notifyStatus({ event: 'rate_limited', nextTryAt });
    await scheduleBackupSync();
    return;
  }

  // Network / timeout / 5xx: keep frozen sending row and schedule retry (§6.4.6)
  if (sending) {
    const retryCount = (sending.retryCount || 0) + 1;
    const idx = Math.min(retryCount - 1, CONFIG.retryScheduleMs.length - 1);
    const delayMs = CONFIG.retryScheduleMs[idx];
    const nextTryAt = new Date(Date.now() + delayMs).toISOString();
    await putOutboxRow({ ...sending, retryCount, nextTryAt });
    await updateBackupState({
      lastError: '通信に失敗しました。端末に保存済み・再送待ち',
    });
    notifyStatus({ event: 'retry_scheduled', nextTryAt });
    await scheduleBackupSync();
  } else {
    await updateBackupState({
      lastError: err.message || '通信に失敗しました',
    });
    notifyStatus({ event: 'error', message: err.message });
  }
}

/**
 * Derive user-facing cloud status label strictly following DESIGN §6.7.
 */
export function describeCloudStatus(state) {
  const { backupState, device, outbox, records } = state;
  const isEmpty = isBusinessDataEmpty(records);
  const conn = backupState.connection;
  const sending = (outbox || []).find((r) => r.state === 'sending');
  const pending = (outbox || []).find((r) => r.state === 'pending');

  if (conn === 'disconnected' || !device.keyId) {
    return {
      tone: 'neutral',
      label: 'クラウド未接続・この端末だけに保存',
      subLabel: '',
      canManualSync: false,
      manualDisabledReason: 'クラウド未接続',
    };
  }
  if (conn === 'revoked') {
    return {
      tone: 'warn',
      label: '端末の認証が取り消されました',
      subLabel: '再接続するまで自動送信を停止しています',
      canManualSync: false,
      manualDisabledReason: '再接続が必要です',
    };
  }
  if (conn === 'expired') {
    return {
      tone: 'warn',
      label: '認証期限切れ',
      subLabel: '再接続するまで自動送信を停止しています',
      canManualSync: false,
      manualDisabledReason: '再接続が必要です',
    };
  }
  if (conn === 'conflict') {
    return {
      tone: 'warn',
      label: '履歴の確認が必要です',
      subLabel: backupState.lastError || 'クラウドの履歴を確認してください',
      canManualSync: false,
      manualDisabledReason: '履歴の確認が必要です',
    };
  }
  if (conn === 'error') {
    return {
      tone: 'warn',
      label: backupState.lastError || '鍵を確認してください',
      subLabel: 'ファイル書き出しで控えを残せます',
      canManualSync: false,
      manualDisabledReason: '停止中',
    };
  }
  if (isEmpty) {
    return {
      tone: 'neutral',
      label: '端末は空です。以前の履歴を保持中',
      subLabel: '最初の記録を保存すると自動保存が始まります',
      canManualSync: false,
      manualDisabledReason: '記録が空のため送信しません',
    };
  }
  if (activePhase === 'verifying') {
    return {
      tone: 'info',
      label: '読み戻し確認中',
      subLabel: pending ? '新しい変更は送信待ち' : '',
      canManualSync: false,
      manualDisabledReason: '確認中',
    };
  }
  if (activePhase === 'uploading') {
    return {
      tone: 'info',
      label: 'クラウドへ送信中',
      subLabel: pending ? '新しい変更は送信待ち' : '',
      canManualSync: false,
      manualDisabledReason: '送信中',
    };
  }
  if (sending && sending.retryCount > 0) {
    return {
      tone: 'warn',
      label: '通信に失敗しました。端末に保存済み・再送待ち',
      subLabel: sending.nextTryAt ? `次の再試行予定: ${sending.nextTryAt}` : '',
      canManualSync: true,
      manualDisabledReason: '',
    };
  }
  if (sending || pending) {
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    return {
      tone: 'info',
      label: 'クラウド送信待ち',
      subLabel: offline ? 'オンライン復帰時に再開します' : '',
      canManualSync: !offline,
      manualDisabledReason: offline ? 'オフラインのため待機中' : '',
    };
  }
  if (backupState.restoreStatus === 'latest') {
    return {
      tone: 'ok',
      label: '最新の履歴から復元済み',
      subLabel: '',
      canManualSync: false,
      manualDisabledReason: '変更はありません',
    };
  }
  if (backupState.restoreStatus === 'older') {
    return {
      tone: 'info',
      label: '以前の履歴を復元・未送信',
      subLabel: '「今すぐクラウド保存」または次の編集で送信します',
      canManualSync: true,
      manualDisabledReason: '',
    };
  }
  if (backupState.restoreStatus === 'file') {
    return {
      tone: 'info',
      label: 'ファイルから復元・未送信',
      subLabel: '「今すぐクラウド保存」または次の編集で送信します',
      canManualSync: true,
      manualDisabledReason: '',
    };
  }
  if (
    backupState.baseBackupId &&
    backupState.lastSuccessRevision >= backupState.revision &&
    backupState.revision > 0
  ) {
    return {
      tone: 'ok',
      label: 'クラウドへ保存済み',
      subLabel: '',
      canManualSync: false,
      manualDisabledReason: '最新の記録まで保存済み',
    };
  }
  return {
    tone: 'info',
    label: 'クラウド送信待ち',
    subLabel: '初回保存または未送信の記録があります',
    canManualSync: true,
    manualDisabledReason: '',
  };
}
