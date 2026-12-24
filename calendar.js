// Pure date, cycle prediction, pregnancy week, and phase classification logic.
// Strictly browser-independent: takes `today` and records as arguments.
// All calendar dates use Asia/Tokyo Gregorian calendar in YYYY-MM-DD format.

import { CYCLE_RULES, MOOD_MAP, PHASE_DEFINITIONS, PHASE_ORDER } from './config.js';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

/**
 * Validate YYYY-MM-DD Gregorian calendar date (rejects e.g. 2026-02-29).
 */
export function isValidDateString(value) {
  if (typeof value !== 'string') return false;
  const m = DATE_RE.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() + 1 === mo &&
    dt.getUTCDate() === d
  );
}

/**
 * Convert YYYY-MM-DD to exact integer day number (days since 1970-01-01).
 */
export function dateToDayNumber(dateStr) {
  if (!isValidDateString(dateStr)) {
    throw new Error(`Invalid date string: ${dateStr}`);
  }
  const y = Number(dateStr.slice(0, 4));
  const m = Number(dateStr.slice(5, 7));
  const d = Number(dateStr.slice(8, 10));
  return Math.floor(Date.UTC(y, m - 1, d) / MS_PER_DAY);
}

/**
 * Convert integer day number back to YYYY-MM-DD.
 */
export function dayNumberToDate(dayNum) {
  if (!Number.isInteger(dayNum)) {
    throw new Error(`Invalid day number: ${dayNum}`);
  }
  const dt = new Date(dayNum * MS_PER_DAY);
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Add integer days k to YYYY-MM-DD.
 */
export function addDays(dateStr, k) {
  if (!Number.isInteger(k)) {
    throw new Error(`Days offset must be integer: ${k}`);
  }
  return dayNumberToDate(dateToDayNumber(dateStr) + k);
}

/**
 * Hypothetical delivery dates if intercourse on attemptDate leads to conception.
 * Approximate conception: day 0–5; estimated due date: conception + 266 days.
 * Term delivery: 37w0d–41w6d (245–279 days after conception).
 * Sources: NHS pregnancy due date calculator; Royal Berkshire NHS "Baby due dates";
 * ACOG term pregnancy definitions. Not a pregnancy or fertility assessment.
 */
export function estimateBirthFromAttempt(attemptDate) {
  if (!isValidDateString(attemptDate)) return null;
  const dates = {
    due: { start: addDays(attemptDate, 266), end: addDays(attemptDate, 271) },
    birth: { start: addDays(attemptDate, 245), end: addDays(attemptDate, 284) },
  };
  return Object.values(dates).every(r => isValidDateString(r.start) && isValidDateString(r.end))
    ? dates : null;
}

/**
 * Calendar day difference: later - earlier (same day = 0, next day = 1).
 */
export function diffDays(laterDateStr, earlierDateStr) {
  return dateToDayNumber(laterDateStr) - dateToDayNumber(earlierDateStr);
}

/**
 * Convert UTC timestamp / Date / ISO string to Asia/Tokyo YYYY-MM-DD.
 * Independent of host OS timezone.
 */
export function getTokyoDateString(nowInput = new Date()) {
  const dt = nowInput instanceof Date ? nowInput : new Date(nowInput);
  if (Number.isNaN(dt.getTime())) {
    throw new Error(`Invalid date/time input: ${nowInput}`);
  }
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = fmt.formatToParts(dt);
  const y = parts.find((p) => p.type === 'year').value;
  const m = parts.find((p) => p.type === 'month').value;
  const d = parts.find((p) => p.type === 'day').value;
  return `${y}-${m}-${d}`;
}

/**
 * Format UTC ISO string in Asia/Tokyo as YYYY/MM/DD HH:MM.
 */
export function formatTokyoDateTime(isoUtc) {
  if (!isoUtc) return '';
  const dt = new Date(isoUtc);
  if (Number.isNaN(dt.getTime())) return '';
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(dt);
  const get = (t) => parts.find((p) => p.type === t)?.value ?? '';
  const hh = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}/${get('month')}/${get('day')} ${hh}:${get('minute')}`;
}

/**
 * Format YYYY-MM-DD as Japanese display string (e.g. 2026/6/22 or 7/21).
 */
export function formatDisplayDate(dateStr, includeYear = true) {
  if (!isValidDateString(dateStr)) return '';
  const y = Number(dateStr.slice(0, 4));
  const m = Number(dateStr.slice(5, 7));
  const d = Number(dateStr.slice(8, 10));
  return includeYear ? `${y}/${m}/${d}` : `${m}/${d}`;
}

/**
 * Reverse-calculate start date from "today is day N" (N in 1..99).
 */
export function reverseCalculateStartFromDayNumber(targetDateStr, dayNumber) {
  if (!isValidDateString(targetDateStr)) {
    throw new Error(`Invalid target date: ${targetDateStr}`);
  }
  if (!Number.isInteger(dayNumber) || dayNumber < 1 || dayNumber > 99) {
    throw new Error('日数は1〜99の整数で入力してください');
  }
  return addDays(targetDateStr, -(dayNumber - 1));
}

/**
 * Period duration inclusive (E - S + 1).
 */
export function getPeriodDurationDays(startDate, endDate) {
  if (!isValidDateString(startDate) || !isValidDateString(endDate)) return null;
  const diff = diffDays(endDate, startDate);
  if (diff < 0) return null;
  return diff + 1;
}

/**
 * Round half up for positive numbers (0.5 -> 1).
 */
export function roundHalfUp(value) {
  return Math.floor(value + 0.5);
}

/**
 * Count Unicode code points (for memo max 2000 characters).
 */
export function countCodePoints(str) {
  if (typeof str !== 'string') return 0;
  let count = 0;
  for (const _ of str) {
    count += 1;
  }
  return count;
}

/**
 * Get the latest ended pregnancy cutoff date (strictly after this date starts are counted).
 */
export function getLastEndedPregnancyDate(pregnancies = []) {
  let latest = null;
  for (const p of pregnancies) {
    if (p && p.status === 'ended' && isValidDateString(p.endedDate)) {
      if (!latest || p.endedDate > latest) {
        latest = p.endedDate;
      }
    }
  }
  return latest;
}

/**
 * Get currently active pregnancy (at most 1).
 */
export function getActivePregnancy(pregnancies = []) {
  return pregnancies.find((p) => p && p.status === 'active') || null;
}

/**
 * Compute gestational weeks & days for a target date given 0w0d base date B.
 */
export function calculateGestationalAge(targetDateStr, base0w0d) {
  if (!isValidDateString(targetDateStr) || !isValidDateString(base0w0d)) {
    return null;
  }
  const totalDays = diffDays(targetDateStr, base0w0d);
  if (totalDays < 0) {
    return {
      totalDays,
      weeks: null,
      days: null,
      label: '基準日前',
      isBeforeBase: true,
    };
  }
  const weeks = Math.floor(totalDays / 7);
  const days = totalDays % 7;
  return {
    totalDays,
    weeks,
    days,
    label: `${weeks}週${days}日`,
    isBeforeBase: false,
  };
}

/**
 * Calculate pregnancy mode details according to DESIGN §3.5.
 */
export function calculatePregnancySummary(today, pregnancy, records = {}) {
  if (!pregnancy || pregnancy.status !== 'active') return null;

  const periods = Array.isArray(records.periods) ? records.periods : [];
  const period = pregnancy.periodId
    ? periods.find((p) => p.id === pregnancy.periodId) || null
    : null;
  const lmpStart =
    period && period.startConfirmed && isValidDateString(period.startDate)
      ? period.startDate
      : null;

  const ovulationDate = isValidDateString(pregnancy.ovulationDate)
    ? pregnancy.ovulationDate
    : null;

  const attemptDates = Array.isArray(pregnancy.attemptDates)
    ? [...new Set(pregnancy.attemptDates.filter(isValidDateString))].sort()
    : [];

  const selectedAttempt =
    pregnancy.selectedAttempt && attemptDates.includes(pregnancy.selectedAttempt)
      ? pregnancy.selectedAttempt
      : null;

  // Check chronological contradictions (§3.5)
  const contradictions = [];
  if (lmpStart && ovulationDate && ovulationDate < lmpStart) {
    contradictions.push('排卵日が最終生理開始日より前になっています');
  }
  for (const c of attemptDates) {
    if (lmpStart && c < lmpStart) {
      contradictions.push(`子作り日（${formatDisplayDate(c)}）が最終生理開始日より前です`);
    }
  }
  if (isValidDateString(pregnancy.knownDate)) {
    if (lmpStart && lmpStart > pregnancy.knownDate) {
      contradictions.push('最終生理開始日が分かった日より後になっています');
    }
    if (ovulationDate && ovulationDate > pregnancy.knownDate) {
      contradictions.push('排卵日が分かった日より後になっています');
    }
  }

  // Candidate due dates
  const candidates = {
    ovulation: ovulationDate
      ? {
          basis: 'ovulation',
          label: '直接入力の排卵日',
          sourceDate: ovulationDate,
          dueDate: addDays(ovulationDate, 266),
          base0w0d: addDays(ovulationDate, -14),
        }
      : null,
    lmp: lmpStart
      ? {
          basis: 'lmp',
          label: '最終生理開始日',
          sourceDate: lmpStart,
          dueDate: addDays(lmpStart, 280),
          base0w0d: lmpStart,
        }
      : null,
    attempts: attemptDates.map((c) => ({
      basis: 'attempt',
      label: '子作り日',
      sourceDate: c,
      dueDate: addDays(c, 266),
      base0w0d: addDays(c, -14),
      diffFromOvulationDays: ovulationDate ? diffDays(c, ovulationDate) : null,
    })),
    attemptDueRange:
      attemptDates.length > 0
        ? {
            start: addDays(attemptDates[0], 266),
            end: addDays(attemptDates[attemptDates.length - 1], 266),
          }
        : null,
  };

  // Priority: 1. ovulation, 2. lmp, 3. attempt (single or selectedAttempt)
  let primary = null;
  let status = 'ready';
  let statusLabel = '';
  let adoptionReason = '';

  if (candidates.ovulation) {
    primary = candidates.ovulation;
    adoptionReason = '今回の直接入力の排卵日を優先して計算しています';
  } else if (candidates.lmp) {
    primary = candidates.lmp;
    adoptionReason = '最終生理開始日を基準に計算しています';
  } else if (candidates.attempts.length === 1) {
    primary = candidates.attempts[0];
    adoptionReason = '子作り日を仮の基準として計算しています';
  } else if (candidates.attempts.length > 1) {
    if (selectedAttempt) {
      primary = candidates.attempts.find((a) => a.sourceDate === selectedAttempt) || null;
      adoptionReason = '選択した子作り日を仮の基準として計算しています';
    } else {
      status = 'select_attempt';
      statusLabel = '基準日を選択';
      adoptionReason = '複数の子作り日があります。基準にする日を選ぶと週数を表示します';
    }
  } else {
    status = 'no_basis';
    statusLabel = '基準日未入力';
    adoptionReason = '基準になる記録が未選択です';
  }

  const gestationalAge =
    primary && isValidDateString(today)
      ? calculateGestationalAge(today, primary.base0w0d)
      : null;

  const dueDateGestationalAge = primary
    ? calculateGestationalAge(primary.dueDate, primary.base0w0d)
    : null;

  return {
    pregnancyId: pregnancy.id,
    knownDate: pregnancy.knownDate,
    status,
    statusLabel,
    adoptionReason,
    primary,
    base0w0d: primary ? primary.base0w0d : null,
    dueDate: primary ? primary.dueDate : null,
    gestationalAge,
    dueDateGestationalAge,
    candidates,
    contradictions,
    lmpStart,
    ovulationDate,
    attemptDates,
    selectedAttempt,
  };
}

/**
 * Find direct ovulation belonging to cycle [startDate, nextStartDate).
 * If nextStartDate is null, finds latest direct ovulation >= startDate.
 */
function findDirectOvulationInRange(ovulations, startDate, nextStartDate) {
  const matching = ovulations
    .filter((o) => {
      if (!o || !isValidDateString(o.date)) return false;
      if (startDate && o.date < startDate) return false;
      if (nextStartDate && o.date >= nextStartDate) return false;
      return true;
    })
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return matching.length > 0 ? matching[matching.length - 1] : null;
}

/**
 * Pure forecast computation according to DESIGN §3.1 - §3.5.
 *
 * @param {string} today - Tokyo YYYY-MM-DD
 * @param {{periods?: Array, daily?: Array, attempts?: Array, ovulations?: Array, pregnancies?: Array}} records
 */
export function calculateForecast(today, records = {}) {
  if (!isValidDateString(today)) {
    throw new Error(`Invalid today date: ${today}`);
  }

  const periods = Array.isArray(records.periods) ? records.periods : [];
  const ovulations = Array.isArray(records.ovulations) ? records.ovulations : [];
  const pregnancies = Array.isArray(records.pregnancies) ? records.pregnancies : [];

  const activePregnancy = getActivePregnancy(pregnancies);
  if (activePregnancy) {
    return {
      mode: 'pregnancy',
      today,
      pregnancy: calculatePregnancySummary(today, activePregnancy, records),
      status: 'pregnancy_mode',
      postPregnancyResumption: false,
      cutoffDate: null,
      anchorPeriod: null,
      anchorStart: null,
      recentIntervals: [],
      adoptedIntervals: [],
      excludedIntervals: [],
      adoptedCount: 0,
      consideredCount: 0,
      meanLength: null,
      averageLength: null,
      baseWidth: null,
      varianceD: null,
      width: null,
      highVariance: false,
      confidenceText: '',
      predictedNextStart: null,
      predictedNextStartRange: null,
      calculatedOvulation: null,
      calculatedOvulationRange: null,
      ovulationSource: null,
      ovulationDate: null,
      ovulationRange: null,
      ovulationUnassigned: false,
      ovulationAfterPredictedP: false,
      fertileCore: null,
      fertileBand: null,
      fertileDisplayBand: null,
      overlapsPreviousCycle: false,
      isOverdue: false,
      statusMessage: '',
    };
  }

  const cutoffDate = getLastEndedPregnancyDate(pregnancies);

  // Filter periods strictly after last ended pregnancy date (if any)
  const relevantPeriods = periods.filter((p) => {
    if (!p) return false;
    if (!cutoffDate) return true;
    if (isValidDateString(p.startDate)) {
      return p.startDate > cutoffDate;
    }
    if (isValidDateString(p.endDate)) {
      return p.endDate > cutoffDate;
    }
    return false;
  });

  const relevantOvulations = ovulations.filter((o) => {
    if (!o || !isValidDateString(o.date)) return false;
    if (!cutoffDate) return true;
    return o.date > cutoffDate;
  });

  // Periods with a startDate, sorted ascending by startDate
  const withStart = relevantPeriods
    .filter((p) => isValidDateString(p.startDate))
    .slice()
    .sort((a, b) => (a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0));

  // End-only periods (no startDate)
  const endOnly = relevantPeriods
    .filter((p) => !p.startDate && isValidDateString(p.endDate))
    .slice()
    .sort((a, b) => (a.endDate < b.endDate ? -1 : a.endDate > b.endDate ? 1 : 0));

  // Build adjacent intervals across all started periods, then take most recent 6 ONLY
  const allAdjacent = [];
  for (let i = 0; i < withStart.length - 1; i += 1) {
    allAdjacent.push([withStart[i], withStart[i + 1]]);
  }
  const recentPairs = allAdjacent.slice(-CYCLE_RULES.maxIntervals);

  const recentIntervals = [];
  const adoptedIntervals = [];
  const excludedIntervals = [];

  for (const [prev, next] of recentPairs) {
    const length = diffDays(next.startDate, prev.startDate);
    const reasons = [];

    if (!prev.startConfirmed || !next.startConfirmed) {
      reasons.push({ code: 'unconfirmed', label: '仮の開始日を含むため除外' });
    }

    const hasIntermediateEndOnly = endOnly.some(
      (eo) => eo.endDate >= prev.startDate && eo.endDate < next.startDate
    );
    if (hasIntermediateEndOnly) {
      reasons.push({ code: 'unresolved_boundary', label: '開始不明の記録を挟むため除外' });
    }

    if (length < CYCLE_RULES.minLength) {
      reasons.push({ code: 'too_short', label: `${CYCLE_RULES.minLength}日未満のため除外` });
    } else if (length > CYCLE_RULES.maxLength) {
      reasons.push({ code: 'too_long', label: `${CYCLE_RULES.maxLength}日超のため除外` });
    }

    const directOv =
      prev.startConfirmed && next.startConfirmed
        ? findDirectOvulationInRange(relevantOvulations, prev.startDate, next.startDate)
        : null;
    const lutealReferenceDays = directOv ? diffDays(next.startDate, directOv.date) : null;

    const item = {
      fromPeriodId: prev.id,
      toPeriodId: next.id,
      startDate: prev.startDate,
      nextStartDate: next.startDate,
      endDate: prev.endConfirmed && isValidDateString(prev.endDate) ? prev.endDate : null,
      length,
      adopted: reasons.length === 0,
      reasons,
      directOvulationDate: directOv ? directOv.date : null,
      lutealReferenceDays,
    };

    recentIntervals.push(item);
    if (item.adopted) {
      adoptedIntervals.push(item);
    } else {
      excludedIntervals.push(item);
    }
  }

  const adoptedCount = adoptedIntervals.length;
  const consideredCount = recentIntervals.length;
  const postPregnancyResumption = Boolean(cutoffDate) && adoptedCount < CYCLE_RULES.maxIntervals;

  let meanLength = null;
  let averageLength = null;
  let baseWidth = null;
  let varianceD = null;
  let width = null;
  let highVariance = false;
  let confidenceText = '';

  if (adoptedCount >= 1) {
    const sum = adoptedIntervals.reduce((acc, it) => acc + it.length, 0);
    meanLength = sum / adoptedCount;
    averageLength = roundHalfUp(meanLength);
    const minL = Math.min(...adoptedIntervals.map((it) => it.length));
    const maxL = Math.max(...adoptedIntervals.map((it) => it.length));
    varianceD = Math.max(averageLength - minL, maxL - averageLength);
    baseWidth = CYCLE_RULES.baseWidthByCount[adoptedCount] ?? 3;
    width = Math.min(
      CYCLE_RULES.maxWidth,
      Math.max(CYCLE_RULES.minWidth, Math.max(baseWidth, varianceD))
    );
    highVariance = varianceD > baseWidth;

    if (highVariance) {
      confidenceText = 'ばらつきが大きく、幅広い目安です';
    } else if (adoptedCount === 1) {
      confidenceText = '参考程度・1周期だけ';
    } else if (adoptedCount === 2) {
      confidenceText = 'まだ記録が少なめ';
    } else if (adoptedCount <= 5) {
      confidenceText = '目安・記録が増えてきました';
    } else {
      confidenceText = '6周期からの目安';
    }
  }

  // Determine anchor S (latest confirmed start) and hold conditions (§3.2.5)
  const confirmedStarts = withStart.filter((p) => p.startConfirmed);
  const anchorPeriod =
    confirmedStarts.length > 0 ? confirmedStarts[confirmedStarts.length - 1] : null;
  const anchorStart = anchorPeriod ? anchorPeriod.startDate : null;

  const hasNewerUnconfirmedStart = withStart.some(
    (p) => !p.startConfirmed && (!anchorStart || p.startDate >= anchorStart)
  );
  const hasUnresolvedEndOnlyAfterAnchor = endOnly.some(
    (p) => !anchorStart || p.endDate >= anchorStart
  );

  // Direct ovulation for current cycle (or unassigned if no anchor / held)
  let currentDirectOvulation = null;
  let ovulationUnassigned = false;
  if (anchorStart && !hasNewerUnconfirmedStart && !hasUnresolvedEndOnlyAfterAnchor) {
    const ov = findDirectOvulationInRange(relevantOvulations, anchorStart, null);
    if (ov) {
      currentDirectOvulation = ov.date;
    }
  } else if (relevantOvulations.length > 0) {
    // Check if there is an ovulation after anchorStart (or any ovulation if no anchor)
    const ov = findDirectOvulationInRange(relevantOvulations, anchorStart, null);
    if (ov) {
      currentDirectOvulation = ov.date;
      ovulationUnassigned = true;
    }
  }

  let status = 'ready';
  let statusMessage = '';

  if (hasNewerUnconfirmedStart || hasUnresolvedEndOnlyAfterAnchor) {
    status = 'pending_confirmation';
    statusMessage = '開始日を確認してください';
  } else if (!anchorStart) {
    status = 'no_anchor';
    statusMessage = 'まだ計算できません（開始日を記録してください）';
  } else if (adoptedCount === 0) {
    status = consideredCount === 0 ? 'waiting_next_start' : 'all_excluded';
    statusMessage =
      consideredCount === 0
        ? 'まだ計算できません（次の開始日を待っています）'
        : 'まだ計算できません（直近の区間がすべて除外されました）';
  }

  let predictedNextStart = null;
  let predictedNextStartRange = null;
  let calculatedOvulation = null;
  let calculatedOvulationRange = null;
  let ovulationSource = null;
  let ovulationDate = null;
  let ovulationRange = null;
  let ovulationAfterPredictedP = false;
  let fertileCore = null;
  let fertileBand = null;
  let fertileDisplayBand = null;
  let overlapsPreviousCycle = false;
  let isOverdue = false;

  if (status === 'ready') {
    predictedNextStart = addDays(anchorStart, averageLength);
    predictedNextStartRange = {
      start: addDays(predictedNextStart, -width),
      end: addDays(predictedNextStart, width),
    };
    calculatedOvulation = addDays(predictedNextStart, -CYCLE_RULES.lutealOffset);
    calculatedOvulationRange = {
      start: addDays(calculatedOvulation, -width),
      end: addDays(calculatedOvulation, width),
    };
    isOverdue = today > predictedNextStartRange.end;

    if (currentDirectOvulation) {
      ovulationSource = 'direct';
      ovulationDate = currentDirectOvulation;
      ovulationRange = null; // Never overlay ±w on direct user input (§3.4)
      fertileCore = {
        start: addDays(currentDirectOvulation, -CYCLE_RULES.fertileBefore),
        end: addDays(currentDirectOvulation, CYCLE_RULES.fertileAfter),
      };
      fertileBand = null;
      fertileDisplayBand = {
        start: fertileCore.start < anchorStart ? anchorStart : fertileCore.start,
        end: fertileCore.end,
      };
      if (fertileCore.start < anchorStart) {
        overlapsPreviousCycle = true;
      }
      if (currentDirectOvulation >= predictedNextStart) {
        ovulationAfterPredictedP = true;
      }
    } else {
      ovulationSource = 'calculated';
      ovulationDate = calculatedOvulation;
      ovulationRange = calculatedOvulationRange;
      fertileCore = {
        start: addDays(calculatedOvulation, -CYCLE_RULES.fertileBefore),
        end: addDays(calculatedOvulation, CYCLE_RULES.fertileAfter),
      };
      fertileBand = {
        start: addDays(calculatedOvulation, -CYCLE_RULES.fertileBefore - width),
        end: addDays(calculatedOvulation, CYCLE_RULES.fertileAfter + width),
      };
      if (
        fertileBand.start < anchorStart ||
        predictedNextStartRange.start < anchorStart ||
        calculatedOvulationRange.start < anchorStart
      ) {
        overlapsPreviousCycle = true;
      }
      fertileDisplayBand = {
        start: fertileBand.start < anchorStart ? anchorStart : fertileBand.start,
        end: fertileBand.end,
      };
    }
  } else if (currentDirectOvulation) {
    // Even with n=0 or unassigned, direct ovulation shows F = [O実-5, O実+1] (§3.4, Case C0)
    ovulationSource = 'direct';
    ovulationDate = currentDirectOvulation;
    ovulationRange = null;
    fertileCore = {
      start: addDays(currentDirectOvulation, -CYCLE_RULES.fertileBefore),
      end: addDays(currentDirectOvulation, CYCLE_RULES.fertileAfter),
    };
    fertileBand = null;
    fertileDisplayBand = anchorStart
      ? {
          start: fertileCore.start < anchorStart ? anchorStart : fertileCore.start,
          end: fertileCore.end,
        }
      : { ...fertileCore };
  }

  return {
    mode: 'normal',
    today,
    pregnancy: null,
    status,
    statusMessage,
    postPregnancyResumption,
    cutoffDate,
    anchorPeriod,
    anchorStart,
    recentIntervals,
    adoptedIntervals,
    excludedIntervals,
    adoptedCount,
    consideredCount,
    meanLength,
    averageLength,
    baseWidth,
    varianceD,
    width,
    highVariance,
    confidenceText,
    predictedNextStart,
    predictedNextStartRange,
    calculatedOvulation,
    calculatedOvulationRange,
    ovulationSource,
    ovulationDate,
    ovulationRange,
    ovulationUnassigned,
    ovulationAfterPredictedP,
    fertileCore,
    fertileBand,
    fertileDisplayBand,
    overlapsPreviousCycle,
    isOverdue,
  };
}

/**
 * Classify a single calendar date into its cycle phase according to DESIGN §4.2.
 */
export function classifyDatePhase(targetDate, today, records = {}, forecastInput = null) {
  if (!isValidDateString(targetDate)) {
    throw new Error(`Invalid target date: ${targetDate}`);
  }
  const forecast = forecastInput || calculateForecast(today, records);

  // Pregnancy mode suppresses phase tendency text (§4.2)
  if (forecast.mode === 'pregnancy') {
    return {
      phase: 'pregnancy',
      title: null,
      text: null,
      undetermined: false,
      unconfirmedPeriod: false,
    };
  }

  const periods = Array.isArray(records.periods) ? records.periods : [];
  const ovulations = Array.isArray(records.ovulations) ? records.ovulations : [];

  // Check if date falls on an unconfirmed period or end-only period
  for (const p of periods) {
    if (!p) continue;
    if (p.startDate && !p.startConfirmed) {
      const end = p.endDate || p.startDate;
      if (targetDate >= p.startDate && targetDate <= end) {
        return {
          phase: 'other',
          title: PHASE_DEFINITIONS.other.title,
          text: PHASE_DEFINITIONS.other.text,
          undetermined: true,
          unconfirmedPeriod: true,
        };
      }
    }
    if (!p.startDate && p.endDate && targetDate === p.endDate) {
      return {
        phase: 'other',
        title: PHASE_DEFINITIONS.other.title,
        text: PHASE_DEFINITIONS.other.text,
        undetermined: true,
        unconfirmedPeriod: true,
      };
    }
  }

  const started = periods
    .filter((p) => p && isValidDateString(p.startDate))
    .slice()
    .sort((a, b) => (a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0));

  const endOnly = periods.filter((p) => p && !p.startDate && isValidDateString(p.endDate));

  // Locate the cycle containing targetDate
  let cyclePeriod = null;
  let nextPeriod = null;
  for (let i = 0; i < started.length; i += 1) {
    const cur = started[i];
    const nxt = started[i + 1] || null;
    if (targetDate >= cur.startDate && (!nxt || targetDate < nxt.startDate)) {
      cyclePeriod = cur;
      nextPeriod = nxt;
      break;
    }
  }

  if (!cyclePeriod || !cyclePeriod.startConfirmed) {
    return {
      phase: 'other',
      title: PHASE_DEFINITIONS.other.title,
      text: PHASE_DEFINITIONS.other.text,
      undetermined: true,
      unconfirmedPeriod: false,
    };
  }

  // If this cycle is before cutoffDate, still classify using past actual cycle if completed
  const S = cyclePeriod.startDate;
  const E =
    cyclePeriod.endConfirmed && isValidDateString(cyclePeriod.endDate)
      ? cyclePeriod.endDate
      : null;

  let P_ref = null;
  let O_ref = null;

  if (nextPeriod) {
    // Past cycle: must have confirmed next start and no intermediate end-only record
    const hasInterEndOnly = endOnly.some(
      (eo) => eo.endDate >= S && eo.endDate < nextPeriod.startDate
    );
    if (!nextPeriod.startConfirmed || hasInterEndOnly) {
      // Only confirmed period days can still be period; otherwise undetermined
      if ((E && targetDate >= S && targetDate <= E) || (!E && targetDate === S)) {
        return {
          phase: 'period',
          title: PHASE_DEFINITIONS.period.title,
          text: PHASE_DEFINITIONS.period.text,
          undetermined: false,
          unconfirmedPeriod: false,
        };
      }
      return {
        phase: 'other',
        title: PHASE_DEFINITIONS.other.title,
        text: PHASE_DEFINITIONS.other.text,
        undetermined: true,
        unconfirmedPeriod: false,
      };
    }
    P_ref = nextPeriod.startDate;
    const directOv = findDirectOvulationInRange(ovulations, S, P_ref);
    O_ref = directOv ? directOv.date : addDays(P_ref, -CYCLE_RULES.lutealOffset);
  } else {
    // Current open cycle
    if (forecast.status === 'pending_confirmation') {
      return {
        phase: 'other',
        title: PHASE_DEFINITIONS.other.title,
        text: PHASE_DEFINITIONS.other.text,
        undetermined: true,
        unconfirmedPeriod: false,
      };
    }
    if (
      forecast.status === 'ready' &&
      forecast.predictedNextStartRange &&
      targetDate > forecast.predictedNextStartRange.end
    ) {
      // Past overdue window -> row 5 (§4.2)
      return {
        phase: 'other',
        title: PHASE_DEFINITIONS.other.title,
        text: PHASE_DEFINITIONS.other.text,
        undetermined: true,
        unconfirmedPeriod: false,
      };
    }
    P_ref = forecast.predictedNextStart;
    O_ref = forecast.ovulationDate;
  }

  // Priority 1: Period (S..E if E confirmed, else S only)
  if ((E && targetDate >= S && targetDate <= E) || (!E && targetDate === S)) {
    return {
      phase: 'period',
      title: PHASE_DEFINITIONS.period.title,
      text: PHASE_DEFINITIONS.period.text,
      undetermined: false,
      unconfirmedPeriod: false,
    };
  }

  // Priority 2: Around ovulation (O - 2 .. O + 2)
  if (O_ref && targetDate >= addDays(O_ref, -2) && targetDate <= addDays(O_ref, 2)) {
    return {
      phase: 'ovulation',
      title: PHASE_DEFINITIONS.ovulation.title,
      text: PHASE_DEFINITIONS.ovulation.text,
      undetermined: false,
      unconfirmedPeriod: false,
    };
  }

  // Priority 3: Premenstrual (P - 7 .. P - 1)
  if (P_ref && targetDate >= addDays(P_ref, -7) && targetDate <= addDays(P_ref, -1)) {
    return {
      phase: 'premenstrual',
      title: PHASE_DEFINITIONS.premenstrual.title,
      text: PHASE_DEFINITIONS.premenstrual.text,
      undetermined: false,
      unconfirmedPeriod: false,
    };
  }

  // Priority 4: Post-period to pre-ovulation (E + 1 .. O - 3)
  if (E && O_ref && targetDate >= addDays(E, 1) && targetDate <= addDays(O_ref, -3)) {
    return {
      phase: 'post_period',
      title: PHASE_DEFINITIONS.post_period.title,
      text: PHASE_DEFINITIONS.post_period.text,
      undetermined: false,
      unconfirmedPeriod: false,
    };
  }

  // Priority 5: Other / insufficient basis
  return {
    phase: 'other',
    title: PHASE_DEFINITIONS.other.title,
    text: PHASE_DEFINITIONS.other.text,
    undetermined: !P_ref && !O_ref,
    unconfirmedPeriod: false,
  };
}

/**
 * Aggregate actual daily mood choices per phase across adopted completed cycles (§4.3).
 */
export function aggregateMoodsByPhase(today, records = {}, forecastInput = null) {
  const forecast = forecastInput || calculateForecast(today, records);
  const daily = Array.isArray(records.daily) ? records.daily : [];
  const dailyMap = new Map();
  for (const d of daily) {
    if (d && isValidDateString(d.date) && d.choice && MOOD_MAP[d.choice]) {
      dailyMap.set(d.date, d);
    }
  }

  const buckets = {};
  for (const key of PHASE_ORDER) {
    buckets[key] = {
      phase: key,
      title: PHASE_DEFINITIONS[key].title,
      text: PHASE_DEFINITIONS[key].text,
      totalDays: 0,
      counts: {},
      dates: [],
    };
  }

  if (forecast.mode === 'pregnancy') {
    return buckets;
  }

  for (const interval of forecast.adoptedIntervals) {
    const startNum = dateToDayNumber(interval.startDate);
    const endNum = dateToDayNumber(interval.nextStartDate); // exclusive
    for (let dn = startNum; dn < endNum; dn += 1) {
      const dateStr = dayNumberToDate(dn);
      const rec = dailyMap.get(dateStr);
      if (!rec) continue;
      const cls = classifyDatePhase(dateStr, today, records, forecast);
      if (buckets[cls.phase]) {
        const b = buckets[cls.phase];
        b.totalDays += 1;
        b.counts[rec.choice] = (b.counts[rec.choice] || 0) + 1;
        b.dates.push({ date: dateStr, choice: rec.choice });
      }
    }
  }

  return buckets;
}

/**
 * Build a month grid (array of YYYY-MM-DD cells) for calendar rendering.
 * @param {number} year
 * @param {number} month - 1..12
 * @param {'sun'|'mon'} weekStart
 */
export function buildMonthGrid(year, month, weekStart = 'sun') {
  const firstStr = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`;
  const firstDate = new Date(Date.UTC(year, month - 1, 1));
  const firstDow = firstDate.getUTCDay(); // 0=Sun..6=Sat
  const offset = weekStart === 'mon' ? (firstDow + 6) % 7 : firstDow;

  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const totalCells = Math.ceil((offset + daysInMonth) / 7) * 7;
  const startNum = dateToDayNumber(firstStr) - offset;

  const cells = [];
  for (let i = 0; i < totalCells; i += 1) {
    const dateStr = dayNumberToDate(startNum + i);
    const cellMonth = Number(dateStr.slice(5, 7));
    cells.push({
      date: dateStr,
      day: Number(dateStr.slice(8, 10)),
      inMonth: cellMonth === month,
    });
  }
  return cells;
}

/**
 * Check what visual indicators apply to a specific date on the calendar.
 */
export function getCalendarDayMarkers(dateStr, records = {}, forecast = null) {
  const periods = Array.isArray(records.periods) ? records.periods : [];
  const daily = Array.isArray(records.daily) ? records.daily : [];
  const attempts = Array.isArray(records.attempts) ? records.attempts : [];
  const ovulations = Array.isArray(records.ovulations) ? records.ovulations : [];

  let periodConfirmed = false;
  let periodTentative = false;
  for (const p of periods) {
    if (!p) continue;
    if (p.startDate && p.endDate) {
      if (dateStr >= p.startDate && dateStr <= p.endDate) {
        if (p.startConfirmed && p.endConfirmed) {
          periodConfirmed = true;
        } else {
          periodTentative = true;
        }
      }
    } else if (p.startDate && dateStr === p.startDate) {
      if (p.startConfirmed) periodConfirmed = true;
      else periodTentative = true;
    } else if (!p.startDate && p.endDate && dateStr === p.endDate) {
      periodTentative = true;
    }
  }

  const dailyRec = daily.find((d) => d && d.date === dateStr) || null;
  const hasAttempt = attempts.some((a) => a && a.date === dateStr);
  const hasDirectOvulation = ovulations.some((o) => o && o.date === dateStr);

  let predictedPeriodCenter = false;
  let predictedPeriodBand = false;
  let predictedOvulationCenter = false;
  let predictedOvulationBand = false;
  let fertileCore = false;
  let fertileOuter = false;

  if (forecast && forecast.mode === 'normal') {
    const anchorStart = forecast.anchorStart;
    if (forecast.predictedNextStart && forecast.predictedNextStartRange) {
      const bandStart =
        anchorStart && forecast.predictedNextStartRange.start < anchorStart
          ? anchorStart
          : forecast.predictedNextStartRange.start;
      if (dateStr === forecast.predictedNextStart) {
        predictedPeriodCenter = true;
      }
      if (dateStr >= bandStart && dateStr <= forecast.predictedNextStartRange.end) {
        predictedPeriodBand = true;
      }
    }

    if (forecast.ovulationSource === 'calculated' && forecast.ovulationDate) {
      if (dateStr === forecast.ovulationDate) {
        predictedOvulationCenter = true;
      }
      if (forecast.ovulationRange) {
        const ovStart =
          anchorStart && forecast.ovulationRange.start < anchorStart
            ? anchorStart
            : forecast.ovulationRange.start;
        if (dateStr >= ovStart && dateStr <= forecast.ovulationRange.end) {
          predictedOvulationBand = true;
        }
      }
    }

    if (forecast.fertileCore) {
      const coreStart =
        anchorStart && forecast.fertileCore.start < anchorStart
          ? anchorStart
          : forecast.fertileCore.start;
      if (dateStr >= coreStart && dateStr <= forecast.fertileCore.end) {
        fertileCore = true;
      }
    }

    if (forecast.fertileDisplayBand && !fertileCore) {
      if (
        dateStr >= forecast.fertileDisplayBand.start &&
        dateStr <= forecast.fertileDisplayBand.end
      ) {
        fertileOuter = true;
      }
    }
  }

  return {
    periodConfirmed,
    periodTentative,
    hasAttempt,
    hasDirectOvulation,
    predictedPeriodCenter,
    predictedPeriodBand,
    predictedOvulationCenter,
    predictedOvulationBand,
    fertileCore,
    fertileOuter,
    mood: dailyRec?.choice || null,
    moodShort: dailyRec?.choice && MOOD_MAP[dailyRec.choice] ? MOOD_MAP[dailyRec.choice].short : '',
    hasMemo: Boolean(dailyRec?.memo && dailyRec.memo.length > 0),
  };
}
