// IndexedDB data layer, validation, fragment reconciliation, safetyCopy, and plain JSON file I/O.
// Implements DESIGN §5.1, §5.2, §5.3, §6.6.

import { CONFIG, MOOD_MAP } from './config.js';
import {
  addDays,
  countCodePoints,
  diffDays,
  getTokyoDateString,
  isValidDateString,
} from './calendar.js';
import { canonicalizeBusinessData, generateDeviceId, generateUuid, utf8Encode } from './crypto.js';

const AUTH_PASS_KEY_ID = '__auth_pass__';
const VALID_PERIOD_SOURCES = new Set([null, 'direct', 'dayNumber', 'endedToday', 'estimated']);

let dbPromise = null;

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

/**
 * Open IndexedDB with exact 10 stores from DESIGN §5.1.
 */
export function openDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(CONFIG.dbName, CONFIG.dbVersion);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      const oldVersion = event.oldVersion;
      if (oldVersion < 1) {
        const periods = db.createObjectStore('periods', { keyPath: 'id' });
        periods.createIndex('startDate', 'startDate', { unique: true });
        periods.createIndex('endDate', 'endDate', { unique: true });

        db.createObjectStore('daily', { keyPath: 'date' });
        db.createObjectStore('attempts', { keyPath: 'date' });
        db.createObjectStore('ovulations', { keyPath: 'date' });

        const pregnancies = db.createObjectStore('pregnancies', { keyPath: 'id' });
        pregnancies.createIndex('knownDate', 'knownDate', { unique: false });
        pregnancies.createIndex('status', 'status', { unique: false });

        db.createObjectStore('settings', { keyPath: 'key' });
        db.createObjectStore('backupState', { keyPath: 'key' });

        const outbox = db.createObjectStore('outbox', { keyPath: 'opId' });
        outbox.createIndex('revision', 'revision', { unique: true });
        outbox.createIndex('state', 'state', { unique: false });

        db.createObjectStore('keys', { keyPath: 'keyId' });
        db.createObjectStore('safetyCopy', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error('端末の記録を開けません'));
    };
  });
  return dbPromise;
}

export function defaultProfileSettings() {
  return { key: 'profile', calendarStart: 'sun' };
}

export function defaultDeviceSettings() {
  return { key: 'device', coverOnResume: false, autoBackup: false, keyId: null };
}

export function defaultBackupState(deviceId = null) {
  return {
    key: 'main',
    deviceId: deviceId || generateDeviceId(),
    revision: 0,
    lastSuccessRevision: 0,
    lastSuccessAt: null,
    baseBackupId: null,
    connection: 'disconnected', // disconnected | connected | expired | revoked | conflict | error
    lastError: null,
    restoreStatus: null, // null | 'latest' | 'older' | 'file'
  };
}

/**
 * Initialize default settings and backupState if missing.
 */
export async function ensureInitialized() {
  const db = await openDatabase();
  const tx = db.transaction(['settings', 'backupState'], 'readwrite');
  const settingsStore = tx.objectStore('settings');
  const stateStore = tx.objectStore('backupState');

  const [profile, device, main] = await Promise.all([
    reqToPromise(settingsStore.get('profile')),
    reqToPromise(settingsStore.get('device')),
    reqToPromise(stateStore.get('main')),
  ]);

  if (!profile) settingsStore.put(defaultProfileSettings());
  if (!device) settingsStore.put(defaultDeviceSettings());
  if (!main) stateStore.put(defaultBackupState());

  await txDone(tx);
}

/**
 * Check if business records (excluding settings) are empty (§5.1).
 */
export function isBusinessDataEmpty(data) {
  return (
    (!data.periods || data.periods.length === 0) &&
    (!data.daily || data.daily.length === 0) &&
    (!data.attempts || data.attempts.length === 0) &&
    (!data.ovulations || data.ovulations.length === 0) &&
    (!data.pregnancies || data.pregnancies.length === 0)
  );
}

/**
 * Read complete app state snapshot from IndexedDB.
 */
export async function loadAllState() {
  await ensureInitialized();
  const db = await openDatabase();
  const storeNames = [
    'periods',
    'daily',
    'attempts',
    'ovulations',
    'pregnancies',
    'settings',
    'backupState',
    'outbox',
    'safetyCopy',
  ];
  const tx = db.transaction(storeNames, 'readonly');
  const [
    periods,
    daily,
    attempts,
    ovulations,
    pregnancies,
    settingsList,
    backupStateList,
    outbox,
    safetyCopyList,
  ] = await Promise.all(storeNames.map((n) => reqToPromise(tx.objectStore(n).getAll())));
  await txDone(tx);

  const profile =
    settingsList.find((s) => s.key === 'profile') || defaultProfileSettings();
  const device =
    settingsList.find((s) => s.key === 'device') || defaultDeviceSettings();
  const backupState =
    backupStateList.find((s) => s.key === 'main') || defaultBackupState();
  const safetyCopy =
    safetyCopyList.find((s) => s.key === 'beforeRestore') || null;

  return {
    records: {
      periods,
      daily,
      attempts,
      ovulations,
      pregnancies,
      settings: [profile],
    },
    profile,
    device,
    backupState,
    outbox,
    safetyCopy,
  };
}

/**
 * Read business data + current revision in a single readonly transaction (§6.4.3).
 */
export async function readSnapshotForBackup() {
  const db = await openDatabase();
  const stores = ['periods', 'daily', 'attempts', 'ovulations', 'pregnancies', 'settings', 'backupState'];
  const tx = db.transaction(stores, 'readonly');
  const [periods, daily, attempts, ovulations, pregnancies, settings, backupState] =
    await Promise.all([
      reqToPromise(tx.objectStore('periods').getAll()),
      reqToPromise(tx.objectStore('daily').getAll()),
      reqToPromise(tx.objectStore('attempts').getAll()),
      reqToPromise(tx.objectStore('ovulations').getAll()),
      reqToPromise(tx.objectStore('pregnancies').getAll()),
      reqToPromise(tx.objectStore('settings').getAll()),
      reqToPromise(tx.objectStore('backupState').get('main')),
    ]);
  await txDone(tx);

  const profile = settings.find((s) => s.key === 'profile') || defaultProfileSettings();
  const data = canonicalizeBusinessData({
    periods,
    daily,
    attempts,
    ovulations,
    pregnancies,
    settings: [profile],
  });

  return {
    data,
    revision: backupState?.revision ?? 0,
    backupState,
  };
}

/**
 * Execute a business mutation inside a single readwrite transaction,
 * incrementing revision and updating/creating pending outbox atomically (§5.3).
 */
export async function commitBusinessMutation(mutator, { expectedRevision = null } = {}) {
  await ensureInitialized();
  const db = await openDatabase();
  const stores = [
    'periods',
    'daily',
    'attempts',
    'ovulations',
    'pregnancies',
    'settings',
    'backupState',
    'outbox',
  ];
  const tx = db.transaction(stores, 'readwrite');
  const storeMap = Object.fromEntries(stores.map((s) => [s, tx.objectStore(s)]));

  const [mainState, deviceSetting, currentOutbox] = await Promise.all([
    reqToPromise(storeMap.backupState.get('main')),
    reqToPromise(storeMap.settings.get('device')),
    reqToPromise(storeMap.outbox.getAll()),
  ]);

  const state = mainState || defaultBackupState();
  const device = deviceSetting || defaultDeviceSettings();

  if (expectedRevision !== null && state.revision !== expectedRevision) {
    tx.abort();
    const err = new Error('別のタブで記録が更新されています。最新内容を確認してください');
    err.code = 'REVISION_CONFLICT';
    throw err;
  }

  const result = await mutator(storeMap, state, reqToPromise);

  if (result && result.noChange) {
    await txDone(tx);
    return { changed: false, revision: state.revision, result };
  }

  // Re-check emptiness after mutation
  const [pCount, dCount, aCount, oCount, gCount] = await Promise.all([
    reqToPromise(storeMap.periods.count()),
    reqToPromise(storeMap.daily.count()),
    reqToPromise(storeMap.attempts.count()),
    reqToPromise(storeMap.ovulations.count()),
    reqToPromise(storeMap.pregnancies.count()),
  ]);
  const isEmptyNow = pCount + dCount + aCount + oCount + gCount === 0;

  const nextRevision = (state.revision || 0) + 1;
  const updatedState = {
    ...state,
    revision: nextRevision,
    restoreStatus: null,
  };
  storeMap.backupState.put(updatedState);

  // Coalesce pending outbox row inside the same transaction (§5.3, §6.4)
  const existingPending = currentOutbox.find((row) => row.state === 'pending');
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (isEmptyNow) {
    // Do not auto-upload when empty (§6.4.2)
    if (existingPending) {
      storeMap.outbox.delete(existingPending.opId);
    }
  } else if (state.connection === 'connected' && device.autoBackup && device.keyId) {
    const firstQueuedAt = existingPending?.firstQueuedAt || nowIso;
    const firstMs = Date.parse(firstQueuedAt) || nowMs;
    const targetMs = Math.min(nowMs + CONFIG.debounceMs, firstMs + CONFIG.maxDebounceMs);
    if (existingPending) {
      storeMap.outbox.delete(existingPending.opId);
    }
    storeMap.outbox.put({
      opId: generateUuid(),
      revision: nextRevision,
      state: 'pending',
      firstQueuedAt,
      baseBackupId: null,
      retryCount: 0,
      nextTryAt: new Date(targetMs).toISOString(),
      envelope: null,
      sha256: null,
    });
  }

  await txDone(tx);
  return {
    changed: true,
    revision: nextRevision,
    isEmptyNow,
    result,
  };
}

/**
 * Update device-only settings (does NOT increment business revision, §5.3).
 */
export async function updateDeviceSettings(patch) {
  await ensureInitialized();
  const db = await openDatabase();
  const tx = db.transaction(['settings'], 'readwrite');
  const store = tx.objectStore('settings');
  const current = (await reqToPromise(store.get('device'))) || defaultDeviceSettings();
  const next = { ...current, ...patch, key: 'device' };
  store.put(next);
  await txDone(tx);
  return next;
}

/**
 * Update backupState metadata (does NOT increment business revision).
 */
export async function updateBackupState(patch) {
  await ensureInitialized();
  const db = await openDatabase();
  const tx = db.transaction(['backupState'], 'readwrite');
  const store = tx.objectStore('backupState');
  const current = (await reqToPromise(store.get('main'))) || defaultBackupState();
  const next = { ...current, ...patch, key: 'main' };
  store.put(next);
  await txDone(tx);
  return next;
}

/**
 * Store or retrieve auth Bearer pass in dedicated `keys` store (§10.3).
 */
export async function saveAuthPass({ pass, deviceId, expiresAt, issuedAt }) {
  const db = await openDatabase();
  const tx = db.transaction(['keys'], 'readwrite');
  tx.objectStore('keys').put({
    keyId: AUTH_PASS_KEY_ID,
    type: 'auth_pass',
    pass,
    deviceId,
    expiresAt,
    issuedAt: issuedAt || new Date().toISOString(),
  });
  await txDone(tx);
}

export async function getAuthPass() {
  const db = await openDatabase();
  const tx = db.transaction(['keys'], 'readonly');
  const rec = await reqToPromise(tx.objectStore('keys').get(AUTH_PASS_KEY_ID));
  await txDone(tx);
  return rec || null;
}

export async function clearAuthPass() {
  const db = await openDatabase();
  const tx = db.transaction(['keys'], 'readwrite');
  tx.objectStore('keys').delete(AUTH_PASS_KEY_ID);
  await txDone(tx);
}

/**
 * Store or retrieve non-extractable daily CryptoKey in `keys` store (§5.1).
 */
export async function saveDailyKeyRecord(keyRecord) {
  const db = await openDatabase();
  const tx = db.transaction(['keys'], 'readwrite');
  tx.objectStore('keys').put({
    keyId: keyRecord.keyId,
    version: keyRecord.version,
    cryptoKey: keyRecord.cryptoKey,
  });
  await txDone(tx);
}

export async function getDailyKeyRecord(keyId) {
  if (!keyId || keyId === AUTH_PASS_KEY_ID) return null;
  const db = await openDatabase();
  const tx = db.transaction(['keys'], 'readonly');
  const rec = await reqToPromise(tx.objectStore('keys').get(keyId));
  await txDone(tx);
  return rec || null;
}

/**
 * Outbox helpers for backup.js.
 */
export async function getOutboxRows() {
  const db = await openDatabase();
  const tx = db.transaction(['outbox'], 'readonly');
  const rows = await reqToPromise(tx.objectStore('outbox').getAll());
  await txDone(tx);
  return rows;
}

export async function putOutboxRow(row) {
  const db = await openDatabase();
  const tx = db.transaction(['outbox'], 'readwrite');
  tx.objectStore('outbox').put(row);
  await txDone(tx);
}

export async function deleteOutboxRow(opId) {
  const db = await openDatabase();
  const tx = db.transaction(['outbox'], 'readwrite');
  tx.objectStore('outbox').delete(opId);
  await txDone(tx);
}

export async function enqueueManualBackupIfNeeded() {
  await ensureInitialized();
  const db = await openDatabase();
  const stores = ['periods', 'daily', 'attempts', 'ovulations', 'pregnancies', 'backupState', 'outbox'];
  const tx = db.transaction(stores, 'readwrite');
  const [pCount, dCount, aCount, oCount, gCount, state, rows] = await Promise.all([
    reqToPromise(tx.objectStore('periods').count()),
    reqToPromise(tx.objectStore('daily').count()),
    reqToPromise(tx.objectStore('attempts').count()),
    reqToPromise(tx.objectStore('ovulations').count()),
    reqToPromise(tx.objectStore('pregnancies').count()),
    reqToPromise(tx.objectStore('backupState').get('main')),
    reqToPromise(tx.objectStore('outbox').getAll()),
  ]);

  if (pCount + dCount + aCount + oCount + gCount === 0) {
    await txDone(tx);
    return { enqueued: false, reason: 'empty' };
  }
  const hasSending = rows.some((r) => r.state === 'sending');
  const pending = rows.find((r) => r.state === 'pending');
  const nowIso = new Date().toISOString();

  if (pending) {
    tx.objectStore('outbox').put({ ...pending, nextTryAt: nowIso });
    await txDone(tx);
    return { enqueued: true, opId: pending.opId };
  }
  if (hasSending) {
    await txDone(tx);
    return { enqueued: false, reason: 'sending' };
  }
  if (
    state.lastSuccessRevision === state.revision &&
    state.baseBackupId &&
    state.restoreStatus !== 'older' &&
    state.restoreStatus !== 'file'
  ) {
    await txDone(tx);
    return { enqueued: false, reason: 'already_synced' };
  }

  // If restoreStatus is older/file or initial backup with revision===0, ensure unique revision
  const targetRevision = state.revision > 0 ? state.revision : 1;
  if (state.revision === 0) {
    tx.objectStore('backupState').put({ ...state, revision: 1 });
  }
  const opId = generateUuid();
  tx.objectStore('outbox').put({
    opId,
    revision: targetRevision,
    state: 'pending',
    firstQueuedAt: nowIso,
    baseBackupId: null,
    retryCount: 0,
    nextTryAt: nowIso,
    envelope: null,
    sha256: null,
  });
  await txDone(tx);
  return { enqueued: true, opId };
}

/**
 * Find nearby / conflicting periods when adding a start date (§5.2).
 */
export function findNearbyPeriodsForStart(periods, candidateStart, targetDate) {
  const candidates = [];
  for (const p of periods) {
    if (!p) continue;
    if (p.startDate && p.startDate === candidateStart) {
      candidates.push({ period: p, reason: 'same_start' });
      continue;
    }
    if (p.startDate && Math.abs(diffDays(p.startDate, candidateStart)) <= 7) {
      candidates.push({ period: p, reason: 'near_start' });
      continue;
    }
    if (p.startDate && p.endDate) {
      const rangeEnd = targetDate >= candidateStart ? targetDate : candidateStart;
      if (p.startDate <= rangeEnd && p.endDate >= candidateStart) {
        candidates.push({ period: p, reason: 'overlap' });
        continue;
      }
    }
    if (!p.startDate && p.endDate) {
      const d = diffDays(p.endDate, candidateStart);
      if (d >= 0 && d <= 14) {
        candidates.push({ period: p, reason: 'end_only_match' });
      }
    }
  }
  return candidates;
}

/**
 * Find candidate unended periods for "今日終わった" (§5.2).
 */
export function findCandidatesForEndedToday(periods, today) {
  const withStart = periods
    .filter((p) => p && isValidDateString(p.startDate) && p.startDate <= today)
    .slice()
    .sort((a, b) => (a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0));

  const latest = withStart.length > 0 ? withStart[withStart.length - 1] : null;
  const endOnlyToday = periods.find((p) => p && !p.startDate && p.endDate === today) || null;
  if (endOnlyToday) {
    return { existingEndToday: endOnlyToday, defaultCandidate: null, manualCandidates: [] };
  }

  if (!latest) {
    return { existingEndToday: null, defaultCandidate: null, manualCandidates: [] };
  }

  if (latest.endDate) {
    // Latest started period already has an end date
    return {
      existingEndToday: latest.endDate === today ? latest : null,
      alreadyEndedPeriod: latest,
      defaultCandidate: null,
      manualCandidates: [],
    };
  }

  const elapsed = diffDays(today, latest.startDate);
  if (elapsed <= 14) {
    return {
      existingEndToday: null,
      defaultCandidate: latest,
      manualCandidates: [latest],
    };
  }
  return {
    existingEndToday: null,
    defaultCandidate: null,
    manualCandidates: [latest],
  };
}

/**
 * Strict validation of full 6-collection business data (§5.1, §5.2, §6.6).
 */
export function validateBusinessData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('データ本体の形式が不正です');
  }
  const allowedTop = new Set(['periods', 'daily', 'attempts', 'ovulations', 'pregnancies', 'settings']);
  for (const k of Object.keys(data)) {
    if (!allowedTop.has(k)) {
      throw new Error(`想定外の項目が含まれています: ${k}`);
    }
  }
  for (const k of allowedTop) {
    if (!Array.isArray(data[k])) {
      throw new Error(`必須配列が欠損しています: ${k}`);
    }
  }

  // 1. periods
  const periodIds = new Set();
  const startDates = new Set();
  const endDates = new Set();
  const knownIntervals = [];
  const periodAllowed = new Set([
    'id',
    'startDate',
    'startSource',
    'startConfirmed',
    'endDate',
    'endSource',
    'endConfirmed',
  ]);
  for (const p of data.periods) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      throw new Error('生理記録の形式が不正です');
    }
    for (const k of Object.keys(p)) {
      if (!periodAllowed.has(k)) throw new Error(`生理記録に想定外の項目: ${k}`);
    }
    if (typeof p.id !== 'string' || p.id.length === 0 || periodIds.has(p.id)) {
      throw new Error('生理記録のIDが不正または重複しています');
    }
    periodIds.add(p.id);

    if (p.startDate !== null && !isValidDateString(p.startDate)) {
      throw new Error(`不正な開始日です: ${p.startDate}`);
    }
    if (p.endDate !== null && !isValidDateString(p.endDate)) {
      throw new Error(`不正な終了日です: ${p.endDate}`);
    }
    if (p.startDate === null && p.endDate === null) {
      throw new Error('開始日と終了日の両方が空の生理記録があります');
    }
    if (p.startDate !== null && p.endDate !== null && p.startDate > p.endDate) {
      throw new Error('開始日が終了日より後の生理記録があります');
    }
    if (!VALID_PERIOD_SOURCES.has(p.startSource) || !VALID_PERIOD_SOURCES.has(p.endSource)) {
      throw new Error('生理記録の入力元が不正です');
    }
    if (typeof p.startConfirmed !== 'boolean' || typeof p.endConfirmed !== 'boolean') {
      throw new Error('生理記録の確定フラグが不正です');
    }
    if (p.startDate !== null) {
      if (startDates.has(p.startDate)) throw new Error(`開始日が重複しています: ${p.startDate}`);
      startDates.add(p.startDate);
    }
    if (p.endDate !== null) {
      if (endDates.has(p.endDate)) throw new Error(`終了日が重複しています: ${p.endDate}`);
      endDates.add(p.endDate);
    }
    if (p.startDate !== null && p.endDate !== null) {
      knownIntervals.push([p.startDate, p.endDate]);
    }
  }
  knownIntervals.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  for (let i = 1; i < knownIntervals.length; i += 1) {
    if (knownIntervals[i][0] <= knownIntervals[i - 1][1]) {
      throw new Error('生理期間が重なっている記録があります');
    }
  }

  // 2. daily
  const dailyDates = new Set();
  const dailyAllowed = new Set(['date', 'choice', 'memo']);
  for (const d of data.daily) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) {
      throw new Error('日次記録の形式が不正です');
    }
    for (const k of Object.keys(d)) {
      if (!dailyAllowed.has(k)) throw new Error(`日次記録に想定外の項目: ${k}`);
    }
    if (!isValidDateString(d.date) || dailyDates.has(d.date)) {
      throw new Error(`日次記録の日付が不正または重複しています: ${d.date}`);
    }
    dailyDates.add(d.date);
    if (d.choice !== null && !MOOD_MAP[d.choice]) {
      throw new Error(`未対応の調子選択肢です: ${d.choice}`);
    }
    if (typeof d.memo !== 'string') {
      throw new Error('メモは文字列である必要があります');
    }
    if (countCodePoints(d.memo) > CONFIG.maxMemoCodePoints) {
      throw new Error(`メモが${CONFIG.maxMemoCodePoints}文字を超えています`);
    }
  }

  // 3. attempts
  const attemptDates = new Set();
  for (const a of data.attempts) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) {
      throw new Error('子作り記録の形式が不正です');
    }
    for (const k of Object.keys(a)) {
      if (k !== 'date') throw new Error(`子作り記録に想定外の項目: ${k}`);
    }
    if (!isValidDateString(a.date) || attemptDates.has(a.date)) {
      throw new Error(`子作り日が不正または重複しています: ${a.date}`);
    }
    attemptDates.add(a.date);
  }

  // 4. ovulations
  const ovDates = new Set();
  for (const o of data.ovulations) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) {
      throw new Error('排卵記録の形式が不正です');
    }
    for (const k of Object.keys(o)) {
      if (k !== 'date' && k !== 'source') throw new Error(`排卵記録に想定外の項目: ${k}`);
    }
    if (!isValidDateString(o.date) || ovDates.has(o.date)) {
      throw new Error(`排卵日が不正または重複しています: ${o.date}`);
    }
    if (o.source !== 'direct') {
      throw new Error('排卵記録の入力元が不正です');
    }
    ovDates.add(o.date);
  }

  // Check at most 1 ovulation per confirmed cycle
  const confirmedStarts = data.periods
    .filter((p) => p.startDate && p.startConfirmed)
    .map((p) => p.startDate)
    .sort();
  for (let i = 0; i < confirmedStarts.length; i += 1) {
    const s = confirmedStarts[i];
    const t = confirmedStarts[i + 1] || null;
    const inCycle = [...ovDates].filter((d) => d >= s && (!t || d < t));
    if (inCycle.length > 1) {
      throw new Error('同じ周期に複数の排卵日が含まれています');
    }
  }

  // 5. pregnancies
  const pregIds = new Set();
  let activeCount = 0;
  const pregAllowed = new Set([
    'id',
    'knownDate',
    'periodId',
    'ovulationDate',
    'attemptDates',
    'selectedAttempt',
    'status',
    'endedDate',
  ]);
  for (const g of data.pregnancies) {
    if (!g || typeof g !== 'object' || Array.isArray(g)) {
      throw new Error('妊娠モード記録の形式が不正です');
    }
    for (const k of Object.keys(g)) {
      if (!pregAllowed.has(k)) throw new Error(`妊娠記録に想定外の項目: ${k}`);
    }
    if (typeof g.id !== 'string' || g.id.length === 0 || pregIds.has(g.id)) {
      throw new Error('妊娠記録のIDが不正または重複しています');
    }
    pregIds.add(g.id);
    if (!isValidDateString(g.knownDate)) {
      throw new Error('妊娠の分かった日が不正です');
    }
    if (g.status !== 'active' && g.status !== 'ended') {
      throw new Error('妊娠モードの状態値が不正です');
    }
    if (g.status === 'active') {
      activeCount += 1;
      if (activeCount > 1) throw new Error('進行中の妊娠モードが複数あります');
      if (g.endedDate !== null) throw new Error('進行中の妊娠モードに終了日があります');
    } else {
      if (!isValidDateString(g.endedDate) || g.endedDate < g.knownDate) {
        throw new Error('妊娠モードの終了日が不正です');
      }
    }
    if (g.periodId !== null && !periodIds.has(g.periodId)) {
      throw new Error('妊娠記録の参照先生理IDが存在しません');
    }
    if (g.ovulationDate !== null && !ovDates.has(g.ovulationDate)) {
      throw new Error('妊娠記録の参照先排卵日が存在しません');
    }
    if (!Array.isArray(g.attemptDates)) {
      throw new Error('妊娠記録の子作り日配列が不正です');
    }
    for (const cd of g.attemptDates) {
      if (!attemptDates.has(cd)) {
        throw new Error(`妊娠記録の参照先子作り日が存在しません: ${cd}`);
      }
    }
    if (g.selectedAttempt !== null && !g.attemptDates.includes(g.selectedAttempt)) {
      throw new Error('選択された子作り日が候補に含まれていません');
    }
  }

  // 6. settings (profile only)
  if (data.settings.length > 1) {
    throw new Error('設定データに想定外の項目が含まれています');
  }
  for (const s of data.settings) {
    if (!s || typeof s !== 'object' || s.key !== 'profile') {
      throw new Error('設定データに profile 以外が含まれています');
    }
    for (const k of Object.keys(s)) {
      if (k !== 'key' && k !== 'calendarStart') {
        throw new Error(`設定データに想定外の項目: ${k}`);
      }
    }
    if (s.calendarStart !== 'sun' && s.calendarStart !== 'mon') {
      throw new Error('カレンダー開始曜日の設定が不正です');
    }
  }

  return canonicalizeBusinessData(data);
}

/**
 * Build plain JSON export payload & bytes (no secrets, §6.6).
 */
export function buildPlainExportJson(records, now = new Date()) {
  const canonical = canonicalizeBusinessData(records);
  const payload = {
    appId: CONFIG.appId,
    schemaVersion: CONFIG.schemaVersion,
    exportedAt: now.toISOString(),
    data: canonical,
  };
  const jsonText = JSON.stringify(payload, null, 2);
  const bytes = utf8Encode(jsonText);
  if (bytes.length > CONFIG.maxExportBytes) {
    throw new Error('書き出しサイズが上限（32 MiB）を超えています');
  }
  const tokyoDate = getTokyoDateString(now).replace(/-/g, '');
  return {
    filename: `note-${tokyoDate}.json`,
    jsonText,
    bytes,
    payload,
  };
}

/**
 * Parse and strictly validate imported plain JSON file (§6.6).
 */
export function parsePlainImportJson(textOrBytes) {
  const bytes =
    typeof textOrBytes === 'string'
      ? utf8Encode(textOrBytes)
      : new Uint8Array(textOrBytes);
  if (bytes.length === 0 || bytes.length > CONFIG.maxExportBytes) {
    throw new Error('ファイルサイズが空または上限（32 MiB）を超えています');
  }

  let parsed;
  try {
    const str = typeof textOrBytes === 'string' ? textOrBytes : new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    parsed = JSON.parse(str);
  } catch {
    throw new Error('JSONファイルとして読み込めませんでした');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('ファイルの構造が不正です');
  }
  const allowedRoot = new Set(['appId', 'schemaVersion', 'exportedAt', 'data']);
  for (const k of Object.keys(parsed)) {
    if (!allowedRoot.has(k)) {
      throw new Error(`ファイルに想定外の項目が含まれています: ${k}`);
    }
  }
  if (parsed.appId !== CONFIG.appId) {
    throw new Error('別のアプリのファイルのため読み込めません');
  }
  if (parsed.schemaVersion !== CONFIG.schemaVersion) {
    throw new Error('未対応のファイル形式バージョンです');
  }

  const data = validateBusinessData(parsed.data);
  return {
    exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : null,
    data,
  };
}

/**
 * Compute preview summary comparing current records and incoming restore data (§6.6.4).
 */
export function buildRestorePreview(currentRecords, incomingData, meta = {}) {
  const summarize = (d) => {
    const dates = [];
    for (const p of d.periods || []) {
      if (p.startDate) dates.push(p.startDate);
      if (p.endDate) dates.push(p.endDate);
    }
    for (const r of d.daily || []) if (r.date) dates.push(r.date);
    for (const a of d.attempts || []) if (a.date) dates.push(a.date);
    for (const o of d.ovulations || []) if (o.date) dates.push(o.date);
    dates.sort();
    const activePreg = (d.pregnancies || []).some((g) => g.status === 'active');
    return {
      periods: (d.periods || []).length,
      daily: (d.daily || []).length,
      attempts: (d.attempts || []).length,
      ovulations: (d.ovulations || []).length,
      pregnancies: (d.pregnancies || []).length,
      dateMin: dates.length > 0 ? dates[0] : null,
      dateMax: dates.length > 0 ? dates[dates.length - 1] : null,
      mode: activePreg ? '妊娠モード' : '通常モード',
      isEmpty: isBusinessDataEmpty(d),
    };
  };

  return {
    source: meta.source || 'cloud',
    savedAt: meta.savedAt || null,
    backupId: meta.backupId || null,
    isLatestCloud: Boolean(meta.isLatestCloud),
    current: summarize(currentRecords),
    incoming: summarize(incomingData),
    hasUnsentChanges: Boolean(meta.hasUnsentChanges),
  };
}

/**
 * Save current 6 collections into safetyCopy and read back to verify (§6.6.5).
 */
export async function createAndVerifySafetyCopy() {
  const snap = await readSnapshotForBackup();
  const db = await openDatabase();
  const record = {
    key: 'beforeRestore',
    savedAt: new Date().toISOString(),
    revision: snap.revision,
    data: snap.data,
  };
  const tx = db.transaction(['safetyCopy'], 'readwrite');
  tx.objectStore('safetyCopy').put(record);
  await txDone(tx);

  // Read back and verify
  const rtx = db.transaction(['safetyCopy'], 'readonly');
  const readBack = await reqToPromise(rtx.objectStore('safetyCopy').get('beforeRestore'));
  await txDone(rtx);

  if (!readBack || JSON.stringify(readBack.data) !== JSON.stringify(record.data)) {
    throw new Error('退避データの読み戻し確認に失敗しました');
  }
  return readBack;
}

export async function getSafetyCopy() {
  const db = await openDatabase();
  const tx = db.transaction(['safetyCopy'], 'readonly');
  const rec = await reqToPromise(tx.objectStore('safetyCopy').get('beforeRestore'));
  await txDone(tx);
  return rec || null;
}

export async function deleteSafetyCopy() {
  const db = await openDatabase();
  const tx = db.transaction(['safetyCopy'], 'readwrite');
  tx.objectStore('safetyCopy').delete('beforeRestore');
  await txDone(tx);
}

/**
 * Atomically replace all business stores + profile after safetyCopy verification (§6.6.6-7).
 */
export async function replaceBusinessDataAtomically(
  incomingData,
  { expectedRevision, backupStatePatch = null, keyRecord = null } = {}
) {
  const validated = validateBusinessData(incomingData);
  const db = await openDatabase();
  const stores = [
    'periods',
    'daily',
    'attempts',
    'ovulations',
    'pregnancies',
    'settings',
    'backupState',
    'outbox',
    'keys',
  ];
  const tx = db.transaction(stores, 'readwrite');
  const s = Object.fromEntries(stores.map((n) => [n, tx.objectStore(n)]));

  const mainState = (await reqToPromise(s.backupState.get('main'))) || defaultBackupState();
  if (expectedRevision !== undefined && mainState.revision !== expectedRevision) {
    tx.abort();
    throw new Error('退避後に別の更新がありました。最初からやり直してください');
  }

  // Clear all 5 business stores and outbox
  s.periods.clear();
  s.daily.clear();
  s.attempts.clear();
  s.ovulations.clear();
  s.pregnancies.clear();
  s.outbox.clear();

  for (const r of validated.periods) s.periods.put(r);
  for (const r of validated.daily) s.daily.put(r);
  for (const r of validated.attempts) s.attempts.put(r);
  for (const r of validated.ovulations) s.ovulations.put(r);
  for (const r of validated.pregnancies) s.pregnancies.put(r);

  const profile = validated.settings[0] || defaultProfileSettings();
  s.settings.put(profile);

  if (keyRecord) {
    s.keys.put({
      keyId: keyRecord.keyId,
      version: keyRecord.version,
      cryptoKey: keyRecord.cryptoKey,
    });
  }

  const nextRevision = (mainState.revision || 0) + 1;
  const nextBackupState = {
    ...mainState,
    ...(backupStatePatch || {}),
    revision: nextRevision,
    key: 'main',
  };
  if (backupStatePatch?.restoreStatus === 'latest') {
    nextBackupState.lastSuccessRevision = nextRevision;
  }
  s.backupState.put(nextBackupState);

  await txDone(tx);

  // Read back and verify full equality (§6.6.7)
  const verifySnap = await readSnapshotForBackup();
  if (JSON.stringify(verifySnap.data) !== JSON.stringify(validated)) {
    throw new Error('復元後のデータ照合に失敗しました');
  }
  return { revision: nextRevision, data: verifySnap.data, backupState: nextBackupState };
}
