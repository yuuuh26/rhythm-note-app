// Main controller for かさね (rhythm-note-app) v1.0.1
// Handles startup (IndexedDB first), navigation, Tokyo date rollover, privacy cover,
// quick inputs, detail editing, pregnancy mode, cloud backup/restore, and file I/O.

import { CONFIG, DISCLAIMERS, MOOD_MAP } from './config.js';
import {
  addDays,
  calculateForecast,
  countCodePoints,
  diffDays,
  formatDisplayDate,
  formatTokyoDateTime,
  getTokyoDateString,
  isValidDateString,
  reverseCalculateStartFromDayNumber,
} from './calendar.js';
import { generateUuid } from './crypto.js';
import {
  buildPlainExportJson,
  buildRestorePreview,
  commitBusinessMutation,
  createAndVerifySafetyCopy,
  deleteSafetyCopy,
  findCandidatesForEndedToday,
  findNearbyPeriodsForStart,
  getSafetyCopy,
  isBusinessDataEmpty,
  loadAllState,
  parsePlainImportJson,
  replaceBusinessDataAtomically,
  updateDeviceSettings,
} from './records.js';
import {
  connectWithRecoveryKey,
  describeCloudStatus,
  downloadAndVerifyBackup,
  enableAutoBackup,
  fetchKeyEnvelope,
  listCloudBackups,
  listSessions,
  recoverCloudKeyWithPassphrase,
  revokeAllDeviceSessions,
  revokeDeviceSession,
  scheduleBackupSync,
  setBackupPausedForRestore,
  setupInitialCloudKey,
  subscribeBackupStatus,
  triggerManualBackupNow,
} from './backup.js';
import {
  el,
  renderCalendarView,
  renderAttemptBirthEstimate,
  renderDetailView,
  renderForecastView,
  renderSettingsView,
  renderTodayView,
} from './views.js';

const HEADING_MAP = {
  today: '今日',
  calendar: 'カレンダー',
  detail: '詳細',
  forecast: '見通し',
  settings: '設定',
};

const appState = {
  today: getTokyoDateString(),
  tab: 'today',
  returnTab: 'today',
  calYear: 0,
  calMonth: 0,
  selectedCalendarDate: null,
  detailDate: null,
  detailDraft: null,
  detailDirty: false,
  db: null,
  forecast: null,
  localSaveStatus: { tone: 'ok', label: '端末に保存済み' },
  storageStatus: { label: '取得不可', canRequest: false },
  copyFeedback: '',
  swWaiting: null,
  openModalClose: null,
  lastMoodUndo: null,
};

function initCalendarCursor(dateStr) {
  appState.calYear = Number(dateStr.slice(0, 4));
  appState.calMonth = Number(dateStr.slice(5, 7));
  appState.selectedCalendarDate = dateStr;
}

// ============================================================
// Privacy cover & light screen lock (DESIGN §1.1, §9)
// ============================================================
function showPrivacyCover({ requireUnlock = false } = {}) {
  const cover = document.getElementById('privacy-cover');
  const btn = document.getElementById('privacy-unlock-btn');
  if (!cover || !btn) return;
  cover.hidden = false;
  cover.setAttribute('aria-hidden', 'false');
  btn.hidden = !requireUnlock;
}

function hidePrivacyCover() {
  const cover = document.getElementById('privacy-cover');
  const btn = document.getElementById('privacy-unlock-btn');
  if (!cover || !btn) return;
  cover.hidden = true;
  cover.setAttribute('aria-hidden', 'true');
  btn.hidden = true;
}

function setupPrivacyCoverListeners() {
  const unlockBtn = document.getElementById('privacy-unlock-btn');
  unlockBtn?.addEventListener('click', () => {
    hidePrivacyCover();
  });

  document.addEventListener('visibilitychange', () => {
    const coverOnResume = Boolean(appState.db?.device?.coverOnResume);
    if (document.hidden) {
      showPrivacyCover({ requireUnlock: coverOnResume });
    } else {
      refreshTokyoTodayIfChanged();
      refreshStorageStatus();
      if (coverOnResume) {
        showPrivacyCover({ requireUnlock: true });
      } else {
        hidePrivacyCover();
      }
      scheduleBackupSync().catch(() => {});
    }
  });

  window.addEventListener('pagehide', () => {
    showPrivacyCover({ requireUnlock: Boolean(appState.db?.device?.coverOnResume) });
  });
}

// ============================================================
// Toast & Modal Sheet Helpers
// ============================================================
function showToast(message, { isError = false, actionLabel = null, onAction = null, durationMs = 3500 } = {}) {
  const region = document.getElementById('toast-region');
  if (!region) return;
  const toast = el(
    'div',
    { class: `toast${isError ? ' is-error' : ''}`, role: 'status' },
    el('span', null, message),
    actionLabel && onAction
      ? el(
          'button',
          {
            type: 'button',
            class: 'toast-action',
            onClick: () => {
              toast.remove();
              onAction();
            },
          },
          actionLabel
        )
      : null
  );
  region.appendChild(toast);
  setTimeout(() => toast.remove(), durationMs);
}

function closeModal() {
  const root = document.getElementById('modal-root');
  if (!root) return;
  root.hidden = true;
  root.textContent = '';
  appState.openModalClose = null;
}

function openModal(title, contentNodes, { onClose = null } = {}) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  root.textContent = '';
  const sheet = el(
    'div',
    { class: 'modal-sheet', role: 'dialog', 'aria-modal': 'true' },
    el('h3', { class: 'modal-title' }, title),
    contentNodes
  );
  root.appendChild(sheet);
  root.hidden = false;
  appState.openModalClose = () => {
    closeModal();
    if (onClose) onClose();
  };
}

function showConfirmSheet({ title, bodyNodes, confirmLabel = '実行', danger = false }) {
  return new Promise((resolve) => {
    const finish = (val) => {
      closeModal();
      resolve(val);
    };
    openModal(
      title,
      [
        ...(Array.isArray(bodyNodes) ? bodyNodes : [bodyNodes]),
        el(
          'div',
          { class: 'btn-row' },
          el('button', { type: 'button', class: 'btn', onClick: () => finish(false) }, 'やめる'),
          el(
            'button',
            {
              type: 'button',
              class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`,
              onClick: () => finish(true),
            },
            confirmLabel
          )
        ),
      ],
      { onClose: () => resolve(false) }
    );
  });
}

// ============================================================
// Tokyo Date Rollover & Persistent Storage Status
// ============================================================
function refreshTokyoTodayIfChanged() {
  const current = getTokyoDateString();
  if (current !== appState.today) {
    appState.today = current;
    if (appState.db) {
      appState.forecast = calculateForecast(appState.today, appState.db.records);
      render();
    }
  }
}

async function refreshStorageStatus() {
  try {
    if (navigator.storage && typeof navigator.storage.persisted === 'function') {
      const persisted = await navigator.storage.persisted();
      appState.storageStatus = {
        label: persisted ? '許可済み' : '未許可',
        canRequest: !persisted && typeof navigator.storage.persist === 'function',
      };
    } else {
      appState.storageStatus = { label: '取得不可', canRequest: false };
    }
  } catch {
    appState.storageStatus = { label: '取得不可', canRequest: false };
  }
  if (appState.tab === 'settings') render();
}

// ============================================================
// Data Reload & Mutation Wrapper (DESIGN §5.3)
// ============================================================
async function reloadFromDb() {
  appState.db = await loadAllState();
  appState.today = getTokyoDateString();
  appState.forecast = calculateForecast(appState.today, appState.db.records);
  if (!appState.calYear) {
    initCalendarCursor(appState.today);
  }
}

async function runBusinessMutation(mutator, { successToast = null, toastAction = null } = {}) {
  const expectedRevision = appState.db?.backupState?.revision ?? null;
  try {
    const res = await commitBusinessMutation(mutator, { expectedRevision });
    await reloadFromDb();
    if (res.changed) {
      appState.localSaveStatus = { tone: 'ok', label: '端末に保存済み' };
      scheduleBackupSync().catch(() => {});
    }
    render();
    if (successToast) {
      showToast(successToast, toastAction || {});
    }
    return res;
  } catch (err) {
    appState.localSaveStatus = { tone: 'warn', label: '端末に保存できませんでした' };
    render();
    if (err?.code === 'REVISION_CONFLICT') {
      await reloadFromDb();
      render();
      showToast(err.message, { isError: true, durationMs: 5000 });
    } else {
      showToast('端末に保存できませんでした・再試行してください', { isError: true, durationMs: 5000 });
    }
    throw err;
  }
}

// Check if date rolled over while user had a confirmation dialog open (§2.2)
async function resolveTargetDateIfRolledOver(startedDate) {
  const nowToday = getTokyoDateString();
  if (nowToday === startedDate) return startedDate;
  return new Promise((resolve) => {
    openModal(
      '日付が変わりました',
      [
        el(
          'div',
          { class: 'small-note' },
          `操作中に日付が ${formatDisplayDate(startedDate)} から ${formatDisplayDate(nowToday)} へ変わりました。どちらの日付で記録しますか？`
        ),
        el(
          'div',
          { class: 'btn-row' },
          el(
            'button',
            { type: 'button', class: 'btn btn-soft', onClick: () => { closeModal(); resolve(startedDate); } },
            formatDisplayDate(startedDate)
          ),
          el(
            'button',
            { type: 'button', class: 'btn btn-primary', onClick: () => { closeModal(); resolve(nowToday); } },
            formatDisplayDate(nowToday)
          )
        ),
      ],
      { onClose: () => resolve(null) }
    );
  });
}

// ============================================================
// Quick Inputs & Record Actions
// ============================================================
async function handleToggleMood(dateStr, choiceValue) {
  const prevDaily = (appState.db.records.daily || []).find((d) => d.date === dateStr) || null;
  const prevChoice = prevDaily?.choice ?? null;
  const prevMemo = prevDaily?.memo ?? '';
  const nextChoice = prevChoice === choiceValue ? null : choiceValue;

  await runBusinessMutation(
    async (stores) => {
      if (nextChoice === null && prevMemo === '') {
        stores.daily.delete(dateStr);
      } else {
        stores.daily.put({ date: dateStr, choice: nextChoice, memo: prevMemo });
      }
      return { prevChoice, nextChoice };
    },
    {
      successToast: nextChoice
        ? `「${MOOD_MAP[nextChoice].label}」を端末に保存済み`
        : '調子の選択を解除しました',
      toastAction: {
        durationMs: 5000,
        actionLabel: '元に戻す',
        onAction: () => {
          runBusinessMutation(async (stores) => {
            if (prevChoice === null && prevMemo === '') {
              stores.daily.delete(dateStr);
            } else {
              stores.daily.put({ date: dateStr, choice: prevChoice, memo: prevMemo });
            }
          }, { successToast: '元に戻しました' }).catch(() => {});
        },
      },
    }
  );
}

function handleOpenMemoSheet(dateStr) {
  const existing = (appState.db.records.daily || []).find((d) => d.date === dateStr) || null;
  let memoVal = existing?.memo || '';
  const counterEl = el('div', { class: 'small-note' }, '');
  const errEl = el('div', { class: 'danger-box', hidden: true }, '');
  const saveBtn = el('button', { type: 'button', class: 'btn btn-primary' }, '保存');

  const updateCounter = () => {
    const rem = CONFIG.maxMemoCodePoints - countCodePoints(memoVal);
    counterEl.textContent = `残り ${rem} 文字`;
    if (rem < 0) {
      errEl.textContent = `最大 ${CONFIG.maxMemoCodePoints} 文字を超えています`;
      errEl.hidden = false;
      saveBtn.disabled = true;
    } else {
      errEl.hidden = true;
      saveBtn.disabled = false;
    }
  };

  const textarea = el('textarea', {
    class: 'textarea',
    value: memoVal,
    placeholder: '今日のメモ（最大2,000文字）',
    onInput: (e) => {
      memoVal = e.target.value;
      updateCounter();
    },
  });
  updateCounter();

  saveBtn.addEventListener('click', async () => {
    const chosenDate = await resolveTargetDateIfRolledOver(dateStr);
    if (!chosenDate) return;
    closeModal();
    await runBusinessMutation(
      async (stores, _state, reqToPromise) => {
        const cur = await reqToPromise(stores.daily.get(chosenDate));
        const choice = cur?.choice ?? null;
        if (choice === null && memoVal === '') {
          if (!cur) return { noChange: true };
          stores.daily.delete(chosenDate);
        } else {
          stores.daily.put({ date: chosenDate, choice, memo: memoVal });
        }
      },
      { successToast: 'メモを端末に保存済み' }
    ).catch(() => {});
  });

  openModal(`${formatDisplayDate(dateStr)} のメモ`, [
    textarea,
    counterEl,
    errEl,
    el(
      'div',
      { class: 'btn-row' },
      el('button', { type: 'button', class: 'btn', onClick: closeModal }, 'やめる'),
      saveBtn
    ),
  ]);
}

async function saveStartDateWithReconciliation({
  candidateStart,
  targetDate,
  source,
  confirmed,
}) {
  if (!isValidDateString(candidateStart)) {
    showToast('日付が正しくありません', { isError: true });
    return;
  }
  if (candidateStart > getTokyoDateString()) {
    showToast('未来の日付は実記録として保存できません', { isError: true });
    return;
  }

  const periods = appState.db.records.periods || [];
  const exactSame = periods.find((p) => p.startDate === candidateStart);
  if (exactSame) {
    if (exactSame.startConfirmed && !confirmed) {
      showToast('同じ開始日が確定済みのため変更しませんでした');
      return;
    }
    if (exactSame.startConfirmed === confirmed) {
      showToast('すでに同じ開始日が記録されています');
      return;
    }
    // Promote tentative to confirmed
    await runBusinessMutation(
      async (stores) => {
        stores.periods.put({
          ...exactSame,
          startSource: source === 'direct' ? 'direct' : exactSame.startSource,
          startConfirmed: true,
        });
      },
      { successToast: '開始日を確定して端末に保存済み' }
    ).catch(() => {});
    return;
  }

  const nearby = findNearbyPeriodsForStart(periods, candidateStart, targetDate);
  if (nearby.length === 0) {
    await runBusinessMutation(
      async (stores) => {
        stores.periods.put({
          id: generateUuid(),
          startDate: candidateStart,
          startSource: source,
          startConfirmed: confirmed,
          endDate: null,
          endSource: null,
          endConfirmed: false,
        });
      },
      {
        successToast: confirmed
          ? '生理開始を端末に保存済み'
          : '仮の開始日を端末に保存済み',
      }
    ).catch(() => {});
    return;
  }

  // Nearby/conflicting records exist: never silently merge (§5.2)
  const items = nearby.map(({ period, reason }) => {
    const desc = period.startDate
      ? `開始 ${formatDisplayDate(period.startDate)}（${period.startConfirmed ? '確定' : '仮'}）${
          period.endDate ? ` 〜 終了 ${formatDisplayDate(period.endDate)}` : ''
        }`
      : `終了のみ ${formatDisplayDate(period.endDate)}`;
    const btnLabel = reason === 'end_only_match' ? 'この終了記録に開始日を追加' : 'この記録を修正';
    return el(
      'li',
      { class: 'data-list-item' },
      el('div', null, desc),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-soft btn-small',
          onClick: async () => {
            closeModal();
            if (period.endDate && candidateStart > period.endDate) {
              showToast('開始日が終了日より後になるため更新できません', { isError: true });
              return;
            }
            await runBusinessMutation(
              async (stores) => {
                stores.periods.put({
                  ...period,
                  startDate: candidateStart,
                  startSource: source,
                  startConfirmed: confirmed,
                });
              },
              { successToast: '記録を更新して端末に保存済み' }
            ).catch(() => {});
          },
        },
        btnLabel
      )
    );
  });

  openModal('近い日付の生理記録があります', [
    el(
      'div',
      { class: 'small-note' },
      `入力候補：${formatDisplayDate(candidateStart)}。既存の記録を修正するか、別の期間として登録するか選んでください。`
    ),
    el('ul', { class: 'data-list' }, items),
    el(
      'div',
      { class: 'btn-row' },
      el('button', { type: 'button', class: 'btn', onClick: closeModal }, 'やめる'),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-primary',
          onClick: async () => {
            closeModal();
            await runBusinessMutation(
              async (stores) => {
                stores.periods.put({
                  id: generateUuid(),
                  startDate: candidateStart,
                  startSource: source,
                  startConfirmed: confirmed,
                  endDate: null,
                  endSource: null,
                  endConfirmed: false,
                });
              },
              { successToast: '別の期間として端末に保存済み' }
            ).catch(() => {});
          },
        },
        '別の期間として登録'
      )
    ),
  ]);
}

function handleQuickPeriodStart(initialDate) {
  let chosen = initialDate;
  const dateInput = el('input', {
    type: 'date',
    class: 'input',
    max: appState.today,
    value: chosen,
    onChange: (e) => {
      chosen = e.target.value;
    },
  });

  openModal('生理開始を記録', [
    el('div', { class: 'field' }, el('label', null, '開始日'), dateInput),
    el(
      'div',
      { class: 'btn-row' },
      el('button', { type: 'button', class: 'btn', onClick: closeModal }, 'やめる'),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-primary',
          onClick: async () => {
            closeModal();
            await saveStartDateWithReconciliation({
              candidateStart: chosen,
              targetDate: appState.today,
              source: 'direct',
              confirmed: true,
            });
          },
        },
        '記録'
      )
    ),
  ]);
}

function handleQuickDayNumber(targetDate, dayNum) {
  const candidateStart = reverseCalculateStartFromDayNumber(targetDate, dayNum);
  openModal(`今日は${dayNum}日目`, [
    el(
      'div',
      null,
      `${dayNum}日目なら開始は ${formatDisplayDate(candidateStart)} です。`
    ),
    el(
      'div',
      { class: 'small-note' },
      '仮登録の間は次回予測を保留し、あとから開始日を確認・確定できます。'
    ),
    el(
      'div',
      { class: 'btn-row' },
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-primary',
          onClick: async () => {
            closeModal();
            await saveStartDateWithReconciliation({
              candidateStart,
              targetDate,
              source: 'dayNumber',
              confirmed: false,
            });
          },
        },
        '仮登録'
      ),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-soft',
          onClick: async () => {
            closeModal();
            await saveStartDateWithReconciliation({
              candidateStart,
              targetDate,
              source: 'dayNumber',
              confirmed: true,
            });
          },
        },
        'この開始日で確定'
      )
    ),
    el(
      'div',
      { class: 'btn-row' },
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-soft btn-small',
          onClick: () => {
            closeModal();
            handleQuickPeriodStart(candidateStart);
          },
        },
        '日付を直す'
      ),
      el('button', { type: 'button', class: 'btn btn-small', onClick: closeModal }, 'やめる')
    ),
  ]);
}

function handleQuickCustomDayNumber(targetDate) {
  let raw = '4';
  const errEl = el('div', { class: 'danger-box', hidden: true }, '');
  const input = el('input', {
    type: 'number',
    class: 'input',
    min: '1',
    max: '99',
    step: '1',
    value: raw,
    onInput: (e) => {
      raw = e.target.value;
      errEl.hidden = true;
    },
  });

  openModal('今日は○日目', [
    el('div', { class: 'field' }, el('label', null, '何日目か（1〜99の整数）'), input),
    errEl,
    el(
      'div',
      { class: 'btn-row' },
      el('button', { type: 'button', class: 'btn', onClick: closeModal }, 'やめる'),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-soft',
          onClick: () => {
            closeModal();
            handleQuickPeriodStart(targetDate);
          },
        },
        '開始日を直接指定'
      ),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-primary',
          onClick: () => {
            if (!/^\d+$/.test(raw.trim())) {
              errEl.textContent = '1〜99の整数を入力してください';
              errEl.hidden = false;
              return;
            }
            const n = Number(raw.trim());
            if (!Number.isInteger(n) || n < 1 || n > 99) {
              errEl.textContent = '1〜99の範囲で入力してください';
              errEl.hidden = false;
              return;
            }
            closeModal();
            handleQuickDayNumber(targetDate, n);
          },
        },
        '次へ'
      )
    ),
  ]);
}

function handleQuickEndedToday(today) {
  const { existingEndToday, alreadyEndedPeriod, defaultCandidate, manualCandidates } =
    findCandidatesForEndedToday(appState.db.records.periods || [], today);

  if (existingEndToday) {
    showToast('今日の終了日はすでに記録されています');
    return;
  }

  if (defaultCandidate) {
    openModal('今日終わった', [
      el(
        'div',
        null,
        `開始 ${formatDisplayDate(defaultCandidate.startDate)} の生理の最終日を ${formatDisplayDate(
          today
        )} に記録しますか？`
      ),
      !defaultCandidate.startConfirmed
        ? el('div', { class: 'small-note' }, '※開始日は仮のまま残ります。あとから確定できます。')
        : null,
      el(
        'div',
        { class: 'btn-row' },
        el('button', { type: 'button', class: 'btn', onClick: closeModal }, 'やめる'),
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-primary',
            onClick: async () => {
              closeModal();
              await runBusinessMutation(
                async (stores) => {
                  stores.periods.put({
                    ...defaultCandidate,
                    endDate: today,
                    endSource: 'endedToday',
                    endConfirmed: true,
                  });
                },
                { successToast: '終了日を端末に保存済み' }
              ).catch(() => {});
            },
          },
          '終了を記録'
        )
      ),
    ]);
    return;
  }

  // Either 15+ days elapsed, already ended, or no started period -> ask explicitly (§5.2)
  const nodes = [];
  if (manualCandidates.length > 0) {
    const p = manualCandidates[0];
    nodes.push(
      el(
        'div',
        { class: 'small-note' },
        `直近の未終了の開始（${formatDisplayDate(p.startDate)}）から15日以上経過しています。対象を選んでください。`
      ),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-soft',
          onClick: async () => {
            closeModal();
            await runBusinessMutation(
              async (stores) => {
                stores.periods.put({
                  ...p,
                  endDate: today,
                  endSource: 'endedToday',
                  endConfirmed: true,
                });
              },
              { successToast: '終了日を端末に保存済み' }
            ).catch(() => {});
          },
        },
        `開始 ${formatDisplayDate(p.startDate)} の終了にする`
      )
    );
  } else if (alreadyEndedPeriod) {
    nodes.push(
      el(
        'div',
        { class: 'small-note' },
        `直近の生理（開始 ${formatDisplayDate(alreadyEndedPeriod.startDate)}）はすでに ${formatDisplayDate(
          alreadyEndedPeriod.endDate
        )} で終了済みです。`
      ),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-soft',
          onClick: async () => {
            closeModal();
            await runBusinessMutation(
              async (stores) => {
                stores.periods.put({
                  ...alreadyEndedPeriod,
                  endDate: today,
                  endSource: 'endedToday',
                  endConfirmed: true,
                });
              },
              { successToast: '終了日を訂正して端末に保存済み' }
            ).catch(() => {});
          },
        },
        `終了日を ${formatDisplayDate(today)} に訂正する`
      )
    );
  } else {
    nodes.push(el('div', null, '開始日は未入力です。後から追加できます。'));
  }

  nodes.push(
    el(
      'div',
      { class: 'btn-row' },
      el('button', { type: 'button', class: 'btn', onClick: closeModal }, 'やめる'),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-primary',
          onClick: async () => {
            closeModal();
            await runBusinessMutation(
              async (stores) => {
                stores.periods.put({
                  id: generateUuid(),
                  startDate: null,
                  startSource: null,
                  startConfirmed: false,
                  endDate: today,
                  endSource: 'endedToday',
                  endConfirmed: true,
                });
              },
              { successToast: '終了日のみ端末に保存済み' }
            ).catch(() => {});
          },
        },
        '終了のみ記録'
      )
    )
  );
  openModal('今日終わった', nodes);
}

function handleQuickAttempt(initialDate) {
  let chosen = initialDate;
  const estimateRegion = el('div', { 'aria-live': 'polite' });
  const refreshEstimate = () => {
    estimateRegion.textContent = '';
    if (isValidDateString(chosen) && chosen <= appState.today) {
      const card = renderAttemptBirthEstimate(chosen);
      if (card) estimateRegion.appendChild(card);
    }
  };
  const dateInput = el('input', {
    type: 'date',
    class: 'input',
    max: appState.today,
    value: chosen,
    onInput: (e) => {
      chosen = e.target.value;
      refreshEstimate();
    },
  });

  refreshEstimate();
  openModal('子作りを記録', [
    el('div', { class: 'field' }, el('label', null, '日付'), dateInput),
    estimateRegion,
    el(
      'div',
      { class: 'btn-row' },
      el('button', { type: 'button', class: 'btn', onClick: closeModal }, 'やめる'),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-primary',
          onClick: async () => {
            if (!isValidDateString(chosen) || chosen > appState.today) {
              showToast('今日以前の日付を選んでください', { isError: true });
              return;
            }
            closeModal();
            await runBusinessMutation(
              async (stores, _s, reqToPromise) => {
                const exists = await reqToPromise(stores.attempts.get(chosen));
                if (exists) return { noChange: true };
                stores.attempts.put({ date: chosen });
              },
              { successToast: '子作りを端末に保存済み' }
            ).catch(() => {});
          },
        },
        '記録'
      )
    ),
  ]);
}

function findOvulationConflictInSameCycle(periods, ovulations, newDate) {
  const confirmedStarts = (periods || [])
    .filter((p) => p.startDate && p.startConfirmed)
    .map((p) => p.startDate)
    .sort();
  let cycleStart = null;
  let cycleEnd = null;
  for (let i = 0; i < confirmedStarts.length; i += 1) {
    const s = confirmedStarts[i];
    const t = confirmedStarts[i + 1] || null;
    if (newDate >= s && (!t || newDate < t)) {
      cycleStart = s;
      cycleEnd = t;
      break;
    }
  }
  if (!cycleStart) return null;
  return (ovulations || []).find(
    (o) => o.date !== newDate && o.date >= cycleStart && (!cycleEnd || o.date < cycleEnd)
  ) || null;
}

function handleQuickOvulation(initialDate) {
  let chosen = initialDate;
  const dateInput = el('input', {
    type: 'date',
    class: 'input',
    max: appState.today,
    value: chosen,
    onChange: (e) => {
      chosen = e.target.value;
    },
  });

  openModal('排卵日を直接記録', [
    el('div', { class: 'small-note' }, '排卵日が分かった時だけ記録してください。'),
    el('div', { class: 'field' }, el('label', null, '排卵日'), dateInput),
    el(
      'div',
      { class: 'btn-row' },
      el('button', { type: 'button', class: 'btn', onClick: closeModal }, 'やめる'),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-primary',
          onClick: async () => {
            if (!isValidDateString(chosen) || chosen > appState.today) {
              showToast('今日以前の日付を選んでください', { isError: true });
              return;
            }
            closeModal();
            const conflict = findOvulationConflictInSameCycle(
              appState.db.records.periods,
              appState.db.records.ovulations,
              chosen
            );
            if (conflict) {
              const ok = await showConfirmSheet({
                title: '同じ周期に別の排卵日があります',
                bodyNodes: el(
                  'div',
                  null,
                  `現在の記録（${formatDisplayDate(conflict.date)}）を ${formatDisplayDate(
                    chosen
                  )} に差し替えますか？`
                ),
                confirmLabel: '差し替える',
              });
              if (!ok) return;
            }
            await runBusinessMutation(
              async (stores, _s, reqToPromise) => {
                if (conflict) {
                  stores.ovulations.delete(conflict.date);
                  // Keep pregnancy references consistent (§5.1)
                  const pregs = await reqToPromise(stores.pregnancies.getAll());
                  for (const g of pregs) {
                    if (g.ovulationDate === conflict.date) {
                      stores.pregnancies.put({ ...g, ovulationDate: chosen });
                    }
                  }
                }
                stores.ovulations.put({ date: chosen, source: 'direct' });
              },
              { successToast: '排卵日を端末に保存済み' }
            ).catch(() => {});
          },
        },
        '記録'
      )
    ),
  ]);
}

// ============================================================
// Detail Screen Editing & Navigation
// ============================================================
function openDetailScreen(dateStr) {
  if (dateStr > appState.today) {
    showToast('未来の日付は編集できません');
    return;
  }
  const dailyRec = (appState.db.records.daily || []).find((d) => d.date === dateStr) || null;
  appState.returnTab = appState.tab === 'detail' ? appState.returnTab : appState.tab;
  appState.tab = 'detail';
  appState.detailDate = dateStr;
  appState.detailDraft = {
    choice: dailyRec?.choice ?? null,
    memo: dailyRec?.memo ?? '',
    hasAttempt: (appState.db.records.attempts || []).some((a) => a.date === dateStr),
    hasOvulation: (appState.db.records.ovulations || []).some((o) => o.date === dateStr),
  };
  appState.detailDirty = false;
  render();
}

async function navigateBackFromDetail() {
  if (appState.detailDirty) {
    const discard = await showConfirmSheet({
      title: '未保存の変更があります',
      bodyNodes: el('div', null, '変更を破棄して前の画面に戻りますか？'),
      confirmLabel: '破棄して戻る',
      danger: true,
    });
    if (!discard) return;
  }
  appState.detailDirty = false;
  appState.tab = appState.returnTab || 'today';
  render();
}

async function handleSaveDetailDraft() {
  const dateStr = appState.detailDate;
  const draft = appState.detailDraft;
  if (!dateStr || !draft) return;

  if (countCodePoints(draft.memo) > CONFIG.maxMemoCodePoints) {
    showToast(`メモは最大 ${CONFIG.maxMemoCodePoints} 文字までです`, { isError: true });
    return;
  }

  let ovConflict = null;
  if (draft.hasOvulation) {
    ovConflict = findOvulationConflictInSameCycle(
      appState.db.records.periods,
      appState.db.records.ovulations,
      dateStr
    );
    if (ovConflict) {
      const ok = await showConfirmSheet({
        title: '同じ周期に別の排卵日があります',
        bodyNodes: el(
          'div',
          null,
          `既存の排卵日（${formatDisplayDate(ovConflict.date)}）を ${formatDisplayDate(
            dateStr
          )} に置き換えますか？`
        ),
        confirmLabel: '置き換える',
      });
      if (!ok) return;
    }
  }

  await runBusinessMutation(
    async (stores, _s, reqToPromise) => {
      if (draft.choice === null && draft.memo === '') {
        stores.daily.delete(dateStr);
      } else {
        stores.daily.put({ date: dateStr, choice: draft.choice, memo: draft.memo });
      }

      const pregs = await reqToPromise(stores.pregnancies.getAll());

      if (draft.hasAttempt) {
        stores.attempts.put({ date: dateStr });
      } else {
        stores.attempts.delete(dateStr);
        for (const g of pregs) {
          if (Array.isArray(g.attemptDates) && g.attemptDates.includes(dateStr)) {
            const nextAttempts = g.attemptDates.filter((d) => d !== dateStr);
            stores.pregnancies.put({
              ...g,
              attemptDates: nextAttempts,
              selectedAttempt: g.selectedAttempt === dateStr ? null : g.selectedAttempt,
            });
          }
        }
      }

      if (draft.hasOvulation) {
        if (ovConflict) stores.ovulations.delete(ovConflict.date);
        stores.ovulations.put({ date: dateStr, source: 'direct' });
      } else {
        stores.ovulations.delete(dateStr);
        for (const g of pregs) {
          if (g.ovulationDate === dateStr) {
            stores.pregnancies.put({ ...g, ovulationDate: null });
          }
        }
      }
    },
    { successToast: '端末に保存済み' }
  ).catch(() => {});

  appState.detailDirty = false;
  appState.tab = appState.returnTab || 'today';
  render();
}

async function handleConfirmPeriodStart(periodId) {
  const period = (appState.db.records.periods || []).find((p) => p.id === periodId);
  if (!period) return;
  await runBusinessMutation(
    async (stores) => {
      stores.periods.put({ ...period, startConfirmed: true });
    },
    { successToast: '開始日を確定して端末に保存済み' }
  ).catch(() => {});
}

function handleEditPeriodDates(period) {
  let startVal = period.startDate || '';
  let endVal = period.endDate || '';
  const startInput = el('input', {
    type: 'date',
    class: 'input',
    max: appState.today,
    value: startVal,
    onChange: (e) => {
      startVal = e.target.value;
    },
  });
  const endInput = el('input', {
    type: 'date',
    class: 'input',
    max: appState.today,
    value: endVal,
    onChange: (e) => {
      endVal = e.target.value;
    },
  });

  openModal('生理の日付を変更', [
    el('div', { class: 'field' }, el('label', null, '開始日（空欄可）'), startInput),
    el('div', { class: 'field' }, el('label', null, '終了日（空欄可）'), endInput),
    el(
      'div',
      { class: 'btn-row' },
      el('button', { type: 'button', class: 'btn', onClick: closeModal }, 'やめる'),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-primary',
          onClick: async () => {
            const s = startVal || null;
            const e = endVal || null;
            if (!s && !e) {
              showToast('開始日か終了日のどちらかが必要です', { isError: true });
              return;
            }
            if ((s && !isValidDateString(s)) || (e && !isValidDateString(e))) {
              showToast('日付が正しくありません', { isError: true });
              return;
            }
            if ((s && s > appState.today) || (e && e > appState.today)) {
              showToast('未来の日付は指定できません', { isError: true });
              return;
            }
            if (s && e && s > e) {
              showToast('開始日が終了日より後になっています', { isError: true });
              return;
            }
            // Check duplicate or overlap with other periods
            const others = (appState.db.records.periods || []).filter((p) => p.id !== period.id);
            if (s && others.some((p) => p.startDate === s)) {
              showToast('同じ開始日の記録がすでにあります', { isError: true });
              return;
            }
            if (e && others.some((p) => p.endDate === e)) {
              showToast('同じ終了日の記録がすでにあります', { isError: true });
              return;
            }
            if (s && e) {
              const overlap = others.some(
                (p) => p.startDate && p.endDate && s <= p.endDate && e >= p.startDate
              );
              if (overlap) {
                showToast('他の生理期間と重なっています', { isError: true });
                return;
              }
            }
            closeModal();
            await runBusinessMutation(
              async (stores) => {
                stores.periods.put({
                  ...period,
                  startDate: s,
                  startSource: s ? (s !== period.startDate ? 'direct' : period.startSource || 'direct') : null,
                  startConfirmed: s ? true : false,
                  endDate: e,
                  endSource: e ? (e !== period.endDate ? 'direct' : period.endSource || 'direct') : null,
                  endConfirmed: e ? true : false,
                });
              },
              { successToast: '生理の日付を更新しました' }
            ).catch(() => {});
          },
        },
        '保存'
      )
    ),
  ]);
}

async function handleDeletePeriod(period) {
  const ok = await showConfirmSheet({
    title: '生理記録を削除しますか？',
    bodyNodes: [
      el(
        'div',
        null,
        `対象：${period.startDate ? formatDisplayDate(period.startDate) : '開始未入力'} 〜 ${
          period.endDate ? formatDisplayDate(period.endDate) : '終了未入力'
        }`
      ),
      el('div', { class: 'small-note' }, '削除すると周期平均と予測が再計算されます。'),
    ],
    confirmLabel: '削除する',
    danger: true,
  });
  if (!ok) return;

  await runBusinessMutation(
    async (stores, _s, reqToPromise) => {
      stores.periods.delete(period.id);
      const pregs = await reqToPromise(stores.pregnancies.getAll());
      for (const g of pregs) {
        if (g.periodId === period.id) {
          stores.pregnancies.put({ ...g, periodId: null });
        }
      }
    },
    { successToast: '生理記録を削除しました' }
  ).catch(() => {});
}

async function handleMergeEndOnlyPeriod(targetPeriodId, endOnlyId) {
  const target = (appState.db.records.periods || []).find((p) => p.id === targetPeriodId);
  const eo = (appState.db.records.periods || []).find((p) => p.id === endOnlyId);
  if (!target || !eo || !eo.endDate) return;
  if (target.startDate && eo.endDate < target.startDate) {
    showToast('終了日が開始日より前のため結合できません', { isError: true });
    return;
  }

  const ok = await showConfirmSheet({
    title: '終了のみの記録を結合しますか？',
    bodyNodes: el(
      'div',
      null,
      `開始 ${formatDisplayDate(target.startDate)} に 終了 ${formatDisplayDate(
        eo.endDate
      )} を結合し、単独の終了記録を削除します。`
    ),
    confirmLabel: '結合する',
  });
  if (!ok) return;

  await runBusinessMutation(
    async (stores) => {
      stores.periods.delete(eo.id);
      stores.periods.put({
        ...target,
        endDate: eo.endDate,
        endSource: eo.endSource || 'endedToday',
        endConfirmed: eo.endConfirmed,
      });
    },
    { successToast: '記録を結合して端末に保存済み' }
  ).catch(() => {});
}

// ============================================================
// Pregnancy Mode Setup & End (DESIGN §3.5)
// ============================================================
function handleOpenPregnancySetup(isEdit = false) {
  const active = (appState.db.records.pregnancies || []).find((g) => g.status === 'active') || null;
  let knownDate = active?.knownDate || appState.today;
  let periodId = active?.periodId || '';
  let ovulationDate = active?.ovulationDate || '';
  let selectedAttempts = new Set(active?.attemptDates || []);
  let selectedPrimaryAttempt = active?.selectedAttempt || '';

  const confirmedPeriods = (appState.db.records.periods || [])
    .filter((p) => p.startDate && p.startConfirmed)
    .slice()
    .sort((a, b) => (a.startDate > b.startDate ? -1 : 1));
  const ovs = (appState.db.records.ovulations || [])
    .slice()
    .sort((a, b) => (a.date > b.date ? -1 : 1));
  const attempts = (appState.db.records.attempts || [])
    .slice()
    .sort((a, b) => (a.date > b.date ? -1 : 1));

  const primaryAttemptSelect = el('select', { class: 'select' });
  const refreshPrimaryAttemptOptions = () => {
    primaryAttemptSelect.textContent = '';
    primaryAttemptSelect.appendChild(el('option', { value: '' }, '選択しない（範囲のみ）'));
    const sorted = [...selectedAttempts].sort();
    for (const d of sorted) {
      primaryAttemptSelect.appendChild(
        el(
          'option',
          { value: d, selected: selectedPrimaryAttempt === d },
          `${formatDisplayDate(d)} を仮の基準にする`
        )
      );
    }
    if (!selectedAttempts.has(selectedPrimaryAttempt)) {
      selectedPrimaryAttempt = '';
    }
  };
  primaryAttemptSelect.addEventListener('change', (e) => {
    selectedPrimaryAttempt = e.target.value;
  });
  refreshPrimaryAttemptOptions();

  const attemptCheckboxes =
    attempts.length === 0
      ? el('div', { class: 'small-note' }, '記録された子作り日はありません')
      : el(
          'div',
          { class: 'data-list' },
          attempts.map((a) =>
            el(
              'label',
              { class: 'toggle-row' },
              el('span', null, formatDisplayDate(a.date)),
              el('input', {
                type: 'checkbox',
                checked: selectedAttempts.has(a.date),
                onChange: (e) => {
                  if (e.target.checked) selectedAttempts.add(a.date);
                  else selectedAttempts.delete(a.date);
                  refreshPrimaryAttemptOptions();
                },
              })
            )
          )
        );

  openModal(isEdit ? '妊娠モードの基準を編集' : '妊娠モードを開始', [
    el(
      'div',
      { class: 'small-note' },
      '今回に関係する確定済みの記録を選んでください。優先順位は 排卵日 → 最終生理開始日 → 子作り日 です。未選択のまま開始もできます。'
    ),
    el(
      'div',
      { class: 'field' },
      el('label', null, '分かった日'),
      el('input', {
        type: 'date',
        class: 'input',
        max: appState.today,
        value: knownDate,
        onChange: (e) => {
          knownDate = e.target.value;
        },
      })
    ),
    el(
      'div',
      { class: 'field' },
      el('label', null, '最終生理開始日（確定済みのみ）'),
      el(
        'select',
        {
          class: 'select',
          onChange: (e) => {
            periodId = e.target.value;
          },
        },
        el('option', { value: '', selected: periodId === '' }, '選択しない'),
        confirmedPeriods.map((p) =>
          el(
            'option',
            { value: p.id, selected: periodId === p.id },
            formatDisplayDate(p.startDate)
          )
        )
      )
    ),
    el(
      'div',
      { class: 'field' },
      el('label', null, '今回の直接入力の排卵日'),
      el(
        'select',
        {
          class: 'select',
          onChange: (e) => {
            ovulationDate = e.target.value;
          },
        },
        el('option', { value: '', selected: ovulationDate === '' }, '選択しない'),
        ovs.map((o) =>
          el(
            'option',
            { value: o.date, selected: ovulationDate === o.date },
            formatDisplayDate(o.date)
          )
        )
      )
    ),
    el('div', { class: 'field' }, el('label', null, '今回に関係する子作り日'), attemptCheckboxes),
    el(
      'div',
      { class: 'field' },
      el('label', null, '子作り日のみ複数ある場合の仮基準'),
      primaryAttemptSelect
    ),
    el(
      'div',
      { class: 'btn-row' },
      el('button', { type: 'button', class: 'btn', onClick: closeModal }, 'やめる'),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-primary',
          onClick: async () => {
            if (!isValidDateString(knownDate) || knownDate > appState.today) {
              showToast('分かった日は今日以前の日付を指定してください', { isError: true });
              return;
            }
            const chosenPeriod = confirmedPeriods.find((p) => p.id === periodId) || null;
            if (chosenPeriod && ovulationDate && ovulationDate < chosenPeriod.startDate) {
              showToast('排卵日が最終生理開始日より前になっています。見直してください', {
                isError: true,
              });
              return;
            }
            closeModal();
            const attemptArr = [...selectedAttempts].sort();
            const selAtt =
              selectedPrimaryAttempt && attemptArr.includes(selectedPrimaryAttempt)
                ? selectedPrimaryAttempt
                : null;
            await runBusinessMutation(
              async (stores) => {
                stores.pregnancies.put({
                  id: active?.id || generateUuid(),
                  knownDate,
                  periodId: periodId || null,
                  ovulationDate: ovulationDate || null,
                  attemptDates: attemptArr,
                  selectedAttempt: selAtt,
                  status: 'active',
                  endedDate: null,
                });
              },
              {
                successToast: isEdit
                  ? '妊娠モードの基準を更新しました'
                  : '妊娠モードに切り替えました',
              }
            ).catch(() => {});
          },
        },
        isEdit ? '保存' : '妊娠モードを開始'
      )
    ),
  ]);
}

function handleEndPregnancyMode() {
  const active = (appState.db.records.pregnancies || []).find((g) => g.status === 'active');
  if (!active) return;
  let endedDate = appState.today;

  openModal('妊娠モードを終了', [
    el(
      'div',
      { class: 'small-note' },
      '終了すると通常表示へ戻ります。終了日より後の新しい生理開始から周期を集計し直します（以前の記録は閲覧用に残ります）。'
    ),
    el(
      'div',
      { class: 'field' },
      el('label', null, '終了日'),
      el('input', {
        type: 'date',
        class: 'input',
        min: active.knownDate,
        max: appState.today,
        value: endedDate,
        onChange: (e) => {
          endedDate = e.target.value;
        },
      })
    ),
    el(
      'div',
      { class: 'btn-row' },
      el('button', { type: 'button', class: 'btn', onClick: closeModal }, 'やめる'),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-danger',
          onClick: async () => {
            if (!isValidDateString(endedDate) || endedDate < active.knownDate || endedDate > appState.today) {
              showToast('終了日は分かった日以降〜今日以前を指定してください', { isError: true });
              return;
            }
            closeModal();
            await runBusinessMutation(
              async (stores) => {
                stores.pregnancies.put({
                  ...active,
                  status: 'ended',
                  endedDate,
                });
              },
              { successToast: '妊娠モードを終了しました' }
            ).catch(() => {});
          },
        },
        '終了する'
      )
    ),
  ]);
}

// ============================================================
// Cloud Connect, History Restore, Sessions, File Export/Import
// ============================================================
function handleOpenCloudConnectSheet() {
  let recoveryKey = '';
  const statusEl = el('div', { class: 'small-note' }, '');
  const keyInput = el('input', {
    type: 'password',
    class: 'input',
    autocomplete: 'off',
    placeholder: '接続用復旧キーを入力',
    onInput: (e) => {
      recoveryKey = e.target.value;
    },
  });

  const nextBtn = el('button', { type: 'button', class: 'btn btn-primary' }, '接続する');
  nextBtn.addEventListener('click', async () => {
    nextBtn.disabled = true;
    statusEl.textContent = '接続を確認中…';
    try {
      const res = await connectWithRecoveryKey(recoveryKey);
      closeModal();
      if (!res.initialized) {
        openInitialPassphraseSheet(recoveryKey);
      } else {
        openRecoverPassphraseSheet();
      }
    } catch (err) {
      statusEl.textContent = err.message || '接続情報を確認してください';
      nextBtn.disabled = false;
    }
  });

  openModal('クラウドへ接続・復旧', [
    el('div', { class: 'small-note' }, DISCLAIMERS.recoveryGuide),
    el('div', { class: 'field' }, el('label', null, '接続用復旧キー'), keyInput),
    statusEl,
    el(
      'div',
      { class: 'btn-row' },
      el('button', { type: 'button', class: 'btn', onClick: closeModal }, 'やめる'),
      nextBtn
    ),
  ]);
}

function openInitialPassphraseSheet(recoveryKey) {
  let pass1 = '';
  let pass2 = '';
  const msgEl = el('div', { class: 'small-note' }, '');
  const submitBtn = el('button', { type: 'button', class: 'btn btn-primary' }, '鍵を作成して登録');

  submitBtn.addEventListener('click', async () => {
    submitBtn.disabled = true;
    msgEl.textContent = '鍵を生成・検証中（数秒かかります）…';
    try {
      await setupInitialCloudKey(recoveryKey, pass1, pass2);
      await reloadFromDb();
      closeModal();
      render();
      const empty = isBusinessDataEmpty(appState.db.records);
      if (!empty) {
        const doFirst = await showConfirmSheet({
          title: '初回バックアップの開始',
          bodyNodes: el(
            'div',
            null,
            'クラウドに履歴がありません。この端末の記録を初回保存しますか？'
          ),
          confirmLabel: 'この端末の記録を初回保存',
        });
        if (doFirst) {
          await triggerManualBackupNow().catch(() => {});
          await reloadFromDb();
          render();
        }
      } else {
        showToast('クラウド接続が完了しました（最初の記録から自動保存されます）');
      }
    } catch (err) {
      msgEl.textContent = err.message || '登録に失敗しました';
      submitBtn.disabled = false;
    }
  });

  openModal('初回設定：復号用パスフレーズ', [
    el('div', { class: 'small-note' }, DISCLAIMERS.recoveryGuide),
    el(
      'div',
      { class: 'field' },
      el('label', null, '復号用パスフレーズ'),
      el('input', {
        type: 'password',
        class: 'input',
        autocomplete: 'new-password',
        onInput: (e) => {
          pass1 = e.target.value;
        },
      })
    ),
    el(
      'div',
      { class: 'field' },
      el('label', null, '確認用（もう一度入力）'),
      el('input', {
        type: 'password',
        class: 'input',
        autocomplete: 'new-password',
        onInput: (e) => {
          pass2 = e.target.value;
        },
      })
    ),
    msgEl,
    el(
      'div',
      { class: 'btn-row' },
      el('button', { type: 'button', class: 'btn', onClick: closeModal }, 'やめる'),
      submitBtn
    ),
  ]);
}

function openRecoverPassphraseSheet() {
  let pass = '';
  const msgEl = el('div', { class: 'small-note' }, '');
  const submitBtn = el('button', { type: 'button', class: 'btn btn-primary' }, '鍵を取り出す');

  submitBtn.addEventListener('click', async () => {
    submitBtn.disabled = true;
    msgEl.textContent = '鍵を取り出しています（数秒かかります）…';
    try {
      await recoverCloudKeyWithPassphrase(pass);
      await reloadFromDb();
      closeModal();
      render();
      showToast('日常鍵を取り出しました。履歴一覧から復元できます。');
      handleOpenHistorySheet();
    } catch (err) {
      msgEl.textContent = err.message || '鍵を取り出せません。復号用パスフレーズを確認してください';
      submitBtn.disabled = false;
    }
  });

  openModal('クラウドの鍵を取り出す', [
    el(
      'div',
      { class: 'small-note' },
      'クラウドに既存の鍵の控えがあります。復号用パスフレーズを入力して日常鍵を取り出してください。'
    ),
    el(
      'div',
      { class: 'field' },
      el('label', null, '復号用パスフレーズ'),
      el('input', {
        type: 'password',
        class: 'input',
        autocomplete: 'current-password',
        onInput: (e) => {
          pass = e.target.value;
        },
      })
    ),
    msgEl,
    el(
      'div',
      { class: 'btn-row' },
      el('button', { type: 'button', class: 'btn', onClick: closeModal }, 'やめる'),
      submitBtn
    ),
  ]);
}

async function handleOpenHistorySheet() {
  openModal('クラウド履歴（最新5件）', [el('div', { class: 'muted' }, '読み込み中…')]);
  try {
    const backups = await listCloudBackups();
    if (backups.length === 0) {
      openModal('クラウド履歴', [
        el('div', { class: 'muted' }, '確定済みのバックアップ履歴はまだありません。'),
        el('button', { type: 'button', class: 'btn', onClick: closeModal }, '閉じる'),
      ]);
      return;
    }
    const latestId = backups[0].backupId;
    const list = el(
      'ul',
      { class: 'data-list' },
      backups.map((b, idx) =>
        el(
          'li',
          { class: 'data-list-item' },
          el(
            'div',
            { class: 'kv-row' },
            el('strong', null, `世代 #${b.generation}${idx === 0 ? '（最新）' : ''}`),
            el('span', { class: 'small-note' }, formatTokyoDateTime(b.committedAt))
          ),
          el('div', { class: 'small-note' }, `サイズ：${(b.totalBytes / 1024).toFixed(1)} KiB`),
          el(
            'button',
            {
              type: 'button',
              class: 'btn btn-soft btn-small',
              onClick: async () => {
                openModal('履歴を取得・検証中', [
                  el('div', { class: 'muted' }, '暗号文の全片取得と復号・検証を行っています…'),
                ]);
                try {
                  const verified = await downloadAndVerifyBackup(b.backupId);
                  await runRestoreFlow({
                    incomingData: verified.data,
                    meta: {
                      source: 'cloud',
                      savedAt: b.committedAt,
                      backupId: b.backupId,
                      latestCloudBackupId: latestId,
                      isLatestCloud: b.backupId === latestId,
                      hasUnsentChanges: (appState.db.outbox || []).length > 0,
                    },
                  });
                } catch (err) {
                  closeModal();
                  showToast(err.message || '履歴の取得・復号に失敗しました', {
                    isError: true,
                    durationMs: 5000,
                  });
                }
              },
            },
            'この履歴をプレビュー'
          )
        )
      )
    );
    openModal('クラウド履歴（最新5件）', [
      list,
      el('button', { type: 'button', class: 'btn', onClick: closeModal }, '閉じる'),
    ]);
  } catch (err) {
    closeModal();
    showToast(err.message || '履歴の取得に失敗しました', { isError: true });
  }
}

async function handleOpenSessionsSheet() {
  openModal('端末管理', [el('div', { class: 'muted' }, '読み込み中…')]);
  try {
    const sessions = await listSessions();
    const askRevoke = (title, message, actionFn) => {
      let rKey = '';
      const errEl = el('div', { class: 'small-note' }, '');
      openModal(title, [
        el('div', { class: 'small-note' }, message),
        el(
          'div',
          { class: 'field' },
          el('label', null, '接続用復旧キー（再確認）'),
          el('input', {
            type: 'password',
            class: 'input',
            autocomplete: 'off',
            onInput: (e) => {
              rKey = e.target.value;
            },
          })
        ),
        errEl,
        el(
          'div',
          { class: 'btn-row' },
          el('button', { type: 'button', class: 'btn', onClick: closeModal }, 'やめる'),
          el(
            'button',
            {
              type: 'button',
              class: 'btn btn-danger',
              onClick: async () => {
                try {
                  await actionFn(rKey);
                  await reloadFromDb();
                  closeModal();
                  render();
                  showToast('端末の取消を完了しました');
                } catch (err) {
                  errEl.textContent = err.message || '取消に失敗しました';
                }
              },
            },
            '取り消す'
          )
        ),
      ]);
    };

    const list = el(
      'ul',
      { class: 'data-list' },
      sessions.map((s) => {
        const tail = String(s.deviceId || '').slice(-6);
        return el(
          'li',
          { class: 'data-list-item' },
          el(
            'div',
            { class: 'kv-row' },
            el('strong', null, `端末 …${tail}${s.isCurrent ? '（この端末）' : ''}`),
            el('span', { class: 'small-note' }, `期限 ${formatTokyoDateTime(s.expiresAt)}`)
          ),
          el(
            'div',
            { class: 'small-note' },
            `発行 ${formatTokyoDateTime(s.issuedAt)} ／ 最終利用 ${formatTokyoDateTime(
              s.lastSeenAt
            )}`
          ),
          el(
            'button',
            {
              type: 'button',
              class: 'btn btn-danger btn-small',
              onClick: () =>
                askRevoke(
                  `端末 …${tail} を取り消しますか？`,
                  'この端末の通行証を失効します。端末内の既存記録は遠隔消去されません。',
                  (rk) => revokeDeviceSession(s.deviceId, rk)
                ),
            },
            'この端末を取り消す'
          )
        );
      })
    );

    openModal('端末管理', [
      list,
      el(
        'div',
        { class: 'btn-row' },
        el('button', { type: 'button', class: 'btn', onClick: closeModal }, '閉じる'),
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-danger',
            onClick: () =>
              askRevoke(
                '全端末を取り消しますか？',
                '操作中のこの端末を含むすべての端末通行証を失効します。',
                (rk) => revokeAllDeviceSessions(rk)
              ),
          },
          '全端末を取り消す'
        )
      ),
    ]);
  } catch (err) {
    closeModal();
    showToast(err.message || '端末一覧の取得に失敗しました', { isError: true });
  }
}

/**
 * Shared restore workflow for Cloud, Plain JSON File, and SafetyCopy (DESIGN §6.6 steps 4-8).
 */
async function runRestoreFlow({ incomingData, meta }) {
  const preview = buildRestorePreview(appState.db.records, incomingData, meta);
  const existingSafety = await getSafetyCopy();

  const summaryTable = el(
    'ul',
    { class: 'data-list' },
    el(
      'li',
      { class: 'data-list-item' },
      el('strong', null, '復元対象の内容'),
      meta.savedAt
        ? el('div', { class: 'small-note' }, `保存日時：${formatTokyoDateTime(meta.savedAt)}`)
        : null,
      el(
        'div',
        null,
        `生理 ${preview.incoming.periods}件 ／ 調子・メモ ${preview.incoming.daily}件 ／ 子作り ${preview.incoming.attempts}件 ／ 排卵 ${preview.incoming.ovulations}件 ／ 妊娠 ${preview.incoming.pregnancies}件`
      ),
      el(
        'div',
        { class: 'small-note' },
        `対象期間：${
          preview.incoming.dateMin
            ? `${formatDisplayDate(preview.incoming.dateMin)}〜${formatDisplayDate(
                preview.incoming.dateMax
              )}`
            : '記録なし（空）'
        } ／ ${preview.incoming.mode}`
      )
    ),
    el(
      'li',
      { class: 'data-list-item' },
      el('strong', null, '現在の端末の内容（退避されます）'),
      el(
        'div',
        null,
        `生理 ${preview.current.periods}件 ／ 調子・メモ ${preview.current.daily}件 ／ 子作り ${preview.current.attempts}件 ／ 排卵 ${preview.current.ovulations}件 ／ 妊娠 ${preview.current.pregnancies}件`
      ),
      preview.hasUnsentChanges
        ? el('div', { class: 'notice-box' }, '未送信の編集があります（置換前に退避されます）')
        : null,
      existingSafety
        ? el(
            'div',
            { class: 'notice-box' },
            `既存の退避データ（${formatTokyoDateTime(existingSafety.savedAt)}）は上書きされます。必要なら先にファイル書き出しを行ってください。`
          )
        : null
    )
  );

  const step1Ok = await showConfirmSheet({
    title: '復元内容のプレビュー',
    bodyNodes: [
      summaryTable,
      el(
        'div',
        { class: 'small-note' },
        '全業務データと表示設定（開始曜日）が置き換わります。端末固有の設定はそのまま残ります。'
      ),
    ],
    confirmLabel: '現在データを退避して次へ',
  });
  if (!step1Ok) return;

  setBackupPausedForRestore(true);
  try {
    const safety = await createAndVerifySafetyCopy();
    const step2Ok = await showConfirmSheet({
      title: '最終確認',
      bodyNodes: el(
        'div',
        null,
        '現在の記録を退避しました。選んだ内容にすべて置き換えますか？'
      ),
      confirmLabel: 'すべて置き換える',
      danger: true,
    });
    if (!step2Ok) return;

    let backupStatePatch = {};
    if (meta.source === 'cloud') {
      backupStatePatch = {
        baseBackupId: meta.latestCloudBackupId || meta.backupId,
        restoreStatus: meta.isLatestCloud ? 'latest' : 'older',
        lastSuccessAt: meta.isLatestCloud ? meta.savedAt : appState.db.backupState.lastSuccessAt,
        lastError: null,
      };
    } else if (meta.source === 'file') {
      backupStatePatch = {
        restoreStatus: 'file',
        lastError: null,
      };
    } else if (meta.source === 'safetyCopy') {
      backupStatePatch = {
        restoreStatus: 'older',
        lastError: null,
      };
    }

    await replaceBusinessDataAtomically(incomingData, {
      expectedRevision: safety.revision,
      backupStatePatch,
    });
    await reloadFromDb();
    appState.tab = 'today';
    render();
    showToast('復元を完了しました');
  } catch (err) {
    showToast(err.message || '復元に失敗しました（元の記録を保持しています）', {
      isError: true,
      durationMs: 6000,
    });
  } finally {
    setBackupPausedForRestore(false);
  }
}

async function handleExportFile() {
  const ok = await showConfirmSheet({
    title: 'ファイル書き出し（平文JSON）',
    bodyNodes: el('div', { class: 'notice-box' }, DISCLAIMERS.exportPlainWarning),
    confirmLabel: '書き出す',
  });
  if (!ok) return;

  try {
    const { filename, jsonText } = buildPlainExportJson(appState.db.records, new Date());
    const blob = new Blob([jsonText], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`${filename} を書き出しました`);
  } catch (err) {
    showToast(err.message || 'ファイル書き出しに失敗しました', { isError: true });
  }
}

async function handleImportFileSelected(file) {
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    const parsed = parsePlainImportJson(buf);
    await runRestoreFlow({
      incomingData: parsed.data,
      meta: {
        source: 'file',
        savedAt: parsed.exportedAt,
        hasUnsentChanges: (appState.db.outbox || []).length > 0,
      },
    });
  } catch (err) {
    showToast(err.message || 'ファイルの読み込みに失敗しました', { isError: true, durationMs: 5000 });
  }
}

async function handleRestoreFromSafetyCopy() {
  const copy = await getSafetyCopy();
  if (!copy) {
    showToast('退避データがありません');
    return;
  }
  await runRestoreFlow({
    incomingData: copy.data,
    meta: {
      source: 'safetyCopy',
      savedAt: copy.savedAt,
      hasUnsentChanges: (appState.db.outbox || []).length > 0,
    },
  });
}

async function handleDeleteSafetyCopy() {
  const ok = await showConfirmSheet({
    title: '退避データを削除しますか？',
    bodyNodes: el('div', null, '置換前の退避データを削除します。現在の記録は消えません。'),
    confirmLabel: '削除する',
    danger: true,
  });
  if (!ok) return;
  await deleteSafetyCopy();
  await reloadFromDb();
  render();
  showToast('退避データを削除しました');
}

// ============================================================
// Settings Actions
// ============================================================
async function handleCopyPublicUrl() {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(CONFIG.publicUrl);
      appState.copyFeedback = 'コピーしました';
      render();
      setTimeout(() => {
        appState.copyFeedback = '';
        if (appState.tab === 'settings') render();
      }, 2000);
      return;
    }
    throw new Error('Clipboard API unavailable');
  } catch {
    // Fallback: select full URL text for manual copy (§7)
    const box = document.getElementById('public-url-text');
    if (box) {
      const range = document.createRange();
      range.selectNodeContents(box);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
    showToast('URLを選択しました。手動でコピーしてください');
  }
}

// ============================================================
// Render Dispatcher
// ============================================================
function render() {
  const main = document.getElementById('main-content');
  const heading = document.getElementById('screen-heading');
  const backBtn = document.getElementById('header-back-btn');
  const bottomNav = document.getElementById('bottom-nav');
  if (!main || !heading || !backBtn || !bottomNav) return;

  heading.textContent = HEADING_MAP[appState.tab] || '今日';
  backBtn.hidden = appState.tab !== 'detail';
  bottomNav.hidden = appState.tab === 'detail';

  for (const btn of bottomNav.querySelectorAll('.nav-tab')) {
    const active = btn.dataset.tab === appState.tab;
    btn.classList.toggle('is-active', active);
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }

  main.textContent = '';

  if (!appState.db) {
    main.appendChild(
      el(
        'div',
        { class: 'card' },
        el('div', { class: 'danger-box' }, '端末の記録を開けません。'),
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-primary',
            onClick: () => boot(),
          },
          '再試行'
        )
      )
    );
    return;
  }

  const cloudStatus = describeCloudStatus(appState.db);

  const actions = {
    onToggleMood: handleToggleMood,
    onOpenMemoSheet: handleOpenMemoSheet,
    onQuickPeriodStart: handleQuickPeriodStart,
    onQuickDayNumber: handleQuickDayNumber,
    onQuickCustomDayNumber: handleQuickCustomDayNumber,
    onQuickEndedToday: handleQuickEndedToday,
    onQuickAttempt: handleQuickAttempt,
    onQuickOvulation: handleQuickOvulation,
    onOpenDetail: openDetailScreen,
    onSwitchTab: (tab) => {
      appState.tab = tab;
      render();
    },
    onChangeMonth: (delta) => {
      let m = appState.calMonth + delta;
      let y = appState.calYear;
      if (m < 1) {
        m = 12;
        y -= 1;
      } else if (m > 12) {
        m = 1;
        y += 1;
      }
      appState.calYear = y;
      appState.calMonth = m;
      render();
    },
    onJumpToday: () => {
      initCalendarCursor(appState.today);
      render();
    },
    onSelectCalendarDate: (d) => {
      appState.selectedCalendarDate = d;
      render();
    },
    onDraftChange: (patch) => {
      appState.detailDraft = { ...appState.detailDraft, ...patch };
      appState.detailDirty = true;
      render();
    },
    onSaveDetailDraft: handleSaveDetailDraft,
    onConfirmPeriodStart: handleConfirmPeriodStart,
    onEditPeriodDates: handleEditPeriodDates,
    onDeletePeriod: handleDeletePeriod,
    onMergeEndOnlyPeriod: handleMergeEndOnlyPeriod,
    onOpenPregnancySetup: handleOpenPregnancySetup,
    onEndPregnancyMode: handleEndPregnancyMode,
    onShowPhaseDates: (bucket) => {
      openModal(`${bucket.title} の記録日`, [
        el(
          'ul',
          { class: 'data-list' },
          bucket.dates.map((item) =>
            el(
              'li',
              { class: 'data-list-item' },
              el(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-soft btn-small',
                  onClick: () => {
                    closeModal();
                    openDetailScreen(item.date);
                  },
                },
                `${formatDisplayDate(item.date)}：${MOOD_MAP[item.choice]?.label || item.choice}`
              )
            )
          )
        ),
        el('button', { type: 'button', class: 'btn', onClick: closeModal }, '閉じる'),
      ]);
    },
    onRequestPersistentStorage: async () => {
      try {
        await navigator.storage.persist();
      } catch {
        // ignore
      }
      await refreshStorageStatus();
    },
    onToggleAutoBackup: async (checked) => {
      if (checked) {
        await enableAutoBackup({ triggerInitialUpload: false });
      } else {
        await updateDeviceSettings({ autoBackup: false });
      }
      await reloadFromDb();
      render();
    },
    onManualBackupNow: async () => {
      try {
        await triggerManualBackupNow();
        await reloadFromDb();
        render();
        showToast('クラウドへ保存しました');
      } catch (err) {
        await reloadFromDb();
        render();
        showToast(err.message || 'クラウド保存に失敗しました', { isError: true });
      }
    },
    onOpenCloudConnectSheet: handleOpenCloudConnectSheet,
    onOpenHistorySheet: handleOpenHistorySheet,
    onOpenSessionsSheet: handleOpenSessionsSheet,
    onExportFile: handleExportFile,
    onImportFileSelected: handleImportFileSelected,
    onRestoreFromSafetyCopy: handleRestoreFromSafetyCopy,
    onDeleteSafetyCopy: handleDeleteSafetyCopy,
    onChangeCalendarStart: async (val) => {
      const start = val === 'mon' ? 'mon' : 'sun';
      await runBusinessMutation(
        async (stores) => {
          stores.settings.put({ key: 'profile', calendarStart: start });
        },
        { successToast: 'カレンダー開始曜日を変更しました' }
      ).catch(() => {});
    },
    onToggleCoverOnResume: async (checked) => {
      await updateDeviceSettings({ coverOnResume: Boolean(checked) });
      await reloadFromDb();
      render();
    },
    onCopyPublicUrl: handleCopyPublicUrl,
  };

  if (appState.tab === 'today') {
    main.appendChild(
      renderTodayView({
        today: appState.today,
        records: appState.db.records,
        forecast: appState.forecast,
        localSaveStatus: appState.localSaveStatus,
        cloudStatus,
        actions,
      })
    );
  } else if (appState.tab === 'calendar') {
    main.appendChild(
      renderCalendarView({
        today: appState.today,
        year: appState.calYear,
        month: appState.calMonth,
        selectedDate: appState.selectedCalendarDate,
        profile: appState.db.profile,
        records: appState.db.records,
        forecast: appState.forecast,
        actions,
      })
    );
  } else if (appState.tab === 'detail') {
    main.appendChild(
      renderDetailView({
        date: appState.detailDate,
        today: appState.today,
        records: appState.db.records,
        draft: appState.detailDraft,
        actions,
      })
    );
  } else if (appState.tab === 'forecast') {
    main.appendChild(
      renderForecastView({
        today: appState.today,
        records: appState.db.records,
        forecast: appState.forecast,
        actions,
      })
    );
  } else if (appState.tab === 'settings') {
    main.appendChild(
      renderSettingsView({
        profile: appState.db.profile,
        device: appState.db.device,
        backupState: appState.db.backupState,
        safetyCopy: appState.db.safetyCopy,
        localSaveStatus: appState.localSaveStatus,
        cloudStatus,
        storageStatus: appState.storageStatus,
        copyFeedback: appState.copyFeedback,
        actions,
      })
    );
  }
}

// ============================================================
// Service Worker Registration & Update Handling (DESIGN §7)
// ============================================================
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const chip = document.getElementById('header-status-chip');
  const banner = document.getElementById('update-banner');
  const reloadBtn = document.getElementById('update-reload-btn');

  reloadBtn?.addEventListener('click', () => {
    if (appState.swWaiting) {
      appState.swWaiting.postMessage({ type: 'SKIP_WAITING' });
    }
  });

  navigator.serviceWorker
    .register('./sw.js', { scope: './' })
    .then((reg) => {
      if (!navigator.serviceWorker.controller && chip) {
        chip.textContent = 'オフライン準備中';
      }
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        if (!nw) return;
        nw.addEventListener('statechange', () => {
          if (nw.state === 'installed') {
            if (navigator.serviceWorker.controller) {
              appState.swWaiting = nw;
              if (banner) banner.hidden = false;
            } else if (chip) {
              chip.textContent = '';
            }
          }
        });
      });
    })
    .catch(() => {
      // Ignore SW registration failure on unsupported local origins
    });

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (appState.swWaiting) {
      window.location.reload();
    }
  });
}

// ============================================================
// Boot Sequence (IndexedDB first, never waits for network)
// ============================================================
async function boot() {
  try {
    await reloadFromDb();
    if (appState.db.device?.coverOnResume) {
      showPrivacyCover({ requireUnlock: true });
    }
    render();
    refreshStorageStatus();
    scheduleBackupSync().catch(() => {});
  } catch {
    appState.db = null;
    render();
  }
}

function setupGlobalEvents() {
  document.getElementById('header-back-btn')?.addEventListener('click', () => {
    navigateBackFromDetail();
  });

  document.getElementById('bottom-nav')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-tab');
    if (!btn) return;
    const nextTab = btn.dataset.tab;
    if (nextTab && nextTab !== appState.tab) {
      appState.tab = nextTab;
      if (nextTab === 'settings') refreshStorageStatus();
      render();
    }
  });

  document.getElementById('modal-root')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-root' && appState.openModalClose) {
      appState.openModalClose();
    }
  });

  window.addEventListener('online', () => {
    scheduleBackupSync().catch(() => {});
  });

  subscribeBackupStatus(() => {
    reloadFromDb()
      .then(() => render())
      .catch(() => {});
  });

  // Periodic check for Tokyo midnight rollover
  setInterval(refreshTokyoTodayIfChanged, 60_000);
}

setupGlobalEvents();
setupPrivacyCoverListeners();
registerServiceWorker();
boot();
