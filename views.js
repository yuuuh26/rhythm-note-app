// Pure DOM rendering views for かさね (rhythm-note-app).
// Never accesses IndexedDB or network directly.
// All dynamic values are rendered strictly via textContent (no innerHTML with user data).

import { CONFIG, DISCLAIMERS, MOOD_CHOICES, MOOD_MAP, PHASE_ORDER } from './config.js';
import {
  aggregateMoodsByPhase,
  buildMonthGrid,
  classifyDatePhase,
  countCodePoints,
  formatDisplayDate,
  formatTokyoDateTime,
  getCalendarDayMarkers,
  getPeriodDurationDays,
  estimateBirthFromAttempt,
} from './calendar.js';

/**
 * Safe DOM element builder.
 */
export function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') {
        node.className = v;
      } else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
        }
      } else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'hidden') {
        node[k] = Boolean(v);
      } else if (k === 'value') {
        node.value = String(v);
      } else {
        node.setAttribute(k, String(v));
      }
    }
  }
  const append = (item) => {
    if (item === null || item === undefined || item === false) return;
    if (Array.isArray(item)) {
      item.forEach(append);
    } else if (item instanceof Node) {
      node.appendChild(item);
    } else {
      node.appendChild(document.createTextNode(String(item)));
    }
  };
  children.forEach(append);
  return node;
}

function formatRangeText(range, includeYear = false) {
  if (!range) return '';
  return `${formatDisplayDate(range.start, includeYear)}〜${formatDisplayDate(range.end, includeYear)}`;
}

// Derived display only: never written to records or the backup payload.
export function renderAttemptBirthEstimate(date) {
  const estimate = estimateBirthFromAttempt(date);
  if (!estimate) return null;
  return el(
    'div',
    { class: 'notice-box attempt-birth-estimate', 'aria-live': 'polite' },
    el('div', { class: 'card-title' }, 'もしこの日に妊娠につながったら'),
    el('div', { class: 'kv-row' },
      el('span', { class: 'kv-label' }, '出産予定日の目安'),
      el('span', { class: 'kv-value' }, formatRangeText(estimate.due, true))
    ),
    el('div', { class: 'kv-row' },
      el('span', { class: 'kv-label' }, '出産時期の目安（正期産）'),
      el('span', { class: 'kv-value' }, formatRangeText(estimate.birth, true))
    ),
    el('div', { class: 'small-note' }, '受精まで最大5日程度のずれと妊娠37週0日〜41週6日を考慮。妊娠の成立を示すものではなく、範囲外の出産もあります。正式な予定日は産婦人科で確認してください。')
  );
}

function findDailyRecord(records, dateStr) {
  return (records.daily || []).find((d) => d.date === dateStr) || null;
}

function findPeriodForDate(records, dateStr) {
  return (records.periods || []).find((p) => {
    if (p.startDate && p.endDate) return dateStr >= p.startDate && dateStr <= p.endDate;
    if (p.startDate) return p.startDate === dateStr;
    if (p.endDate) return p.endDate === dateStr;
    return false;
  }) || null;
}

function renderComparisonCard({ targetDate, today, records, forecast, onOpenDetail }) {
  const phase = classifyDatePhase(targetDate, today, records, forecast);
  const dailyRec = findDailyRecord(records, targetDate);
  const moodInfo = dailyRec?.choice ? MOOD_MAP[dailyRec.choice] : null;
  const isPregnancy = forecast.mode === 'pregnancy';

  const recordPane = el(
    'div',
    {
      class: 'compare-pane',
      role: 'button',
      tabindex: '0',
      onClick: () => onOpenDetail(targetDate),
      onKeydown: (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpenDetail(targetDate);
        }
      },
    },
    el('div', { class: 'compare-pane-title' }, 'この日の記録'),
    moodInfo
      ? el('div', null, `調子：${moodInfo.label}`)
      : !dailyRec?.memo
      ? el('div', { class: 'muted' }, '記録なし')
      : null,
    dailyRec?.memo
      ? el('div', { class: 'memo-preview' }, dailyRec.memo)
      : null,
    targetDate <= today
      ? el('div', { class: 'small-note' }, 'タップで全文・詳細を開く')
      : null
  );

  if (isPregnancy) {
    return el(
      'section',
      { class: 'card' },
      el('h2', { class: 'card-title' }, `${formatDisplayDate(targetDate)} の記録`),
      recordPane
    );
  }

  const tendencyPane = el(
    'div',
    { class: 'compare-pane' },
    el('div', { class: 'compare-pane-title' }, 'この時期の目安'),
    el(
      'div',
      null,
      phase.unconfirmedPeriod
        ? '未確認の期間'
        : phase.undetermined
        ? '時期は未判定'
        : phase.title
    ),
    el('div', { class: 'small-note' }, phase.text),
    el('div', { class: 'small-note' }, DISCLAIMERS.tendency)
  );

  return el(
    'section',
    { class: 'card' },
    el('h2', { class: 'card-title' }, `${formatDisplayDate(targetDate)} の目安と記録`),
    el('div', { class: 'compare-grid' }, tendencyPane, recordPane)
  );
}

/**
 * 1. Today Quick Input Screen (DESIGN §2.1, §2.2, §4.1, §4.3)
 */
export function renderTodayView({
  today,
  records,
  forecast,
  localSaveStatus,
  cloudStatus,
  actions,
}) {
  const frag = document.createDocumentFragment();
  const dailyRec = findDailyRecord(records, today);
  const hasAttemptToday = (records.attempts || []).some((a) => a.date === today);
  const hasOvulationToday = (records.ovulations || []).some((o) => o.date === today);
  const hasStartToday = (records.periods || []).some((p) => p.startDate === today);
  const unconfirmedPeriods = (records.periods || []).filter(
    (p) => (p.startDate && !p.startConfirmed) || (!p.startDate && p.endDate)
  );
  const isPregnancy = forecast.mode === 'pregnancy';

  // Card 1: Today header + Mood 6 choices + Memo
  const moodButtons = MOOD_CHOICES.map((c) => {
    const selected = dailyRec?.choice === c.value;
    return el(
      'button',
      {
        type: 'button',
        class: `mood-btn${selected ? ' is-selected' : ''}`,
        'aria-pressed': selected ? 'true' : 'false',
        onClick: () => actions.onToggleMood(today, c.value),
      },
      selected ? el('span', { class: 'mood-check', 'aria-hidden': 'true' }, '✓') : null,
      c.label
    );
  });

  const headerCard = el(
    'section',
    { class: 'card' },
    el(
      'div',
      { class: 'today-date-row' },
      el('div', { class: 'today-date-big' }, `${formatDisplayDate(today)}（今日）`),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-soft btn-small',
          onClick: () => actions.onOpenDetail(today),
        },
        '詳細・編集'
      )
    ),
    el('div', { class: 'muted' }, '今日の調子（1タップで保存）'),
    el('div', { class: 'mood-grid' }, moodButtons),
    el(
      'div',
      { class: 'btn-row' },
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-soft',
          onClick: () => actions.onOpenMemoSheet(today),
        },
        dailyRec?.memo ? 'メモを編集' : 'メモを書く'
      )
    )
  );
  frag.appendChild(headerCard);

  // Unconfirmed alert if tentative or end-only records exist
  if (!isPregnancy && unconfirmedPeriods.length > 0) {
    const firstUnconf = unconfirmedPeriods[0];
    const target = firstUnconf.startDate || firstUnconf.endDate;
    frag.appendChild(
      el(
        'div',
        { class: 'notice-box' },
        el(
          'div',
          null,
          `未確認の生理記録が ${unconfirmedPeriods.length} 件あります（${formatDisplayDate(target)}）。`
        ),
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-small btn-soft',
            onClick: () => actions.onOpenDetail(target),
          },
          '確認・確定する'
        )
      )
    );
  }

  // Card 2: Quick actions (period / fragments / attempt / ovulation)
  const quickButtons = [];
  if (!isPregnancy) {
    quickButtons.push(
      el(
        'button',
        {
          type: 'button',
          class: `quick-action-btn${hasStartToday ? ' is-recorded' : ''}`,
          onClick: () => actions.onQuickPeriodStart(today),
        },
        hasStartToday ? '生理開始（記録済）' : '生理開始'
      ),
      el(
        'button',
        {
          type: 'button',
          class: 'quick-action-btn',
          onClick: () => actions.onQuickDayNumber(today, 2),
        },
        '今日は2日目'
      ),
      el(
        'button',
        {
          type: 'button',
          class: 'quick-action-btn',
          onClick: () => actions.onQuickDayNumber(today, 3),
        },
        '今日は3日目'
      ),
      el(
        'button',
        {
          type: 'button',
          class: 'quick-action-btn',
          onClick: () => actions.onQuickCustomDayNumber(today),
        },
        '今日は○日目'
      ),
      el(
        'button',
        {
          type: 'button',
          class: 'quick-action-btn',
          onClick: () => actions.onQuickEndedToday(today),
        },
        '今日終わった'
      ),
      el(
        'button',
        {
          type: 'button',
          class: `quick-action-btn${hasOvulationToday ? ' is-recorded' : ''}`,
          onClick: () => actions.onQuickOvulation(today),
        },
        hasOvulationToday ? '排卵日（記録済）' : '排卵日を記録'
      )
    );
  }
  quickButtons.push(
    el(
      'button',
      {
        type: 'button',
        class: `quick-action-btn${hasAttemptToday ? ' is-recorded' : ''}`,
        onClick: () => actions.onQuickAttempt(today),
      },
      hasAttemptToday ? '子作り（記録済）' : '子作りを記録'
    )
  );

  frag.appendChild(
    el(
      'section',
      { class: 'card' },
      el('h2', { class: 'card-title' }, 'クイック記録'),
      el('div', { class: 'quick-actions-grid' }, quickButtons),
      hasAttemptToday ? renderAttemptBirthEstimate(today) : null
    )
  );

  // Card 3: Comparison (Today's tendency & record)
  frag.appendChild(
    renderComparisonCard({
      targetDate: today,
      today,
      records,
      forecast,
      onOpenDetail: actions.onOpenDetail,
    })
  );

  // Card 4: Next estimate summary (or pregnancy summary)
  const summaryCard = el('section', { class: 'card' });
  if (isPregnancy) {
    const p = forecast.pregnancy;
    summaryCard.appendChild(
      el(
        'div',
        { class: 'card-header' },
        el('h2', { class: 'card-title' }, '見通し（妊娠モード）'),
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-soft btn-small',
            onClick: () => actions.onSwitchTab('forecast'),
          },
          '詳しく見る'
        )
      )
    );
    summaryCard.appendChild(
      el(
        'div',
        { class: 'big-metric' },
        p.gestationalAge ? p.gestationalAge.label : p.statusLabel
      )
    );
    if (p.dueDate) {
      summaryCard.appendChild(
        el('div', { class: 'muted' }, `出産予定日の目安：${formatDisplayDate(p.dueDate)}`)
      );
    }
    summaryCard.appendChild(el('div', { class: 'small-note' }, DISCLAIMERS.pregnancyAttempt));
  } else {
    summaryCard.appendChild(
      el(
        'div',
        { class: 'card-header' },
        el('h2', { class: 'card-title' }, '次の目安'),
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-soft btn-small',
            onClick: () => actions.onSwitchTab('forecast'),
          },
          '見通しへ'
        )
      )
    );

    if (forecast.status === 'ready') {
      summaryCard.appendChild(
        el(
          'div',
          { class: 'kv-row' },
          el('span', { class: 'kv-label' }, '次回生理の目安'),
          el(
            'span',
            { class: 'kv-value' },
            `${formatDisplayDate(forecast.predictedNextStart)}（${formatRangeText(
              forecast.predictedNextStartRange
            )}）`
          )
        )
      );
      if (forecast.ovulationDate) {
        summaryCard.appendChild(
          el(
            'div',
            { class: 'kv-row' },
            el(
              'span',
              { class: 'kv-label' },
              forecast.ovulationSource === 'direct' ? '排卵日（入力日を使用）' : '排卵の目安'
            ),
            el(
              'span',
              { class: 'kv-value' },
              forecast.ovulationRange
                ? `${formatDisplayDate(forecast.ovulationDate)}（${formatRangeText(
                    forecast.ovulationRange
                  )}）`
                : formatDisplayDate(forecast.ovulationDate)
            )
          )
        );
      }
      if (forecast.fertileCore) {
        summaryCard.appendChild(
          el(
            'div',
            { class: 'kv-row' },
            el('span', { class: 'kv-label' }, '妊娠の可能性が高い期間'),
            el(
              'span',
              { class: 'kv-value' },
              forecast.fertileBand
                ? `${formatRangeText(forecast.fertileCore)}（幅込み ${formatRangeText(
                    forecast.fertileBand
                  )}）`
                : formatRangeText(forecast.fertileCore)
            )
          )
        );
      }
      if (forecast.isOverdue) {
        summaryCard.appendChild(
          el('div', { class: 'notice-box' }, '目安の期間を過ぎました。記録を確認できます')
        );
      }
      summaryCard.appendChild(el('div', { class: 'small-note' }, forecast.confidenceText));
    } else {
      summaryCard.appendChild(el('div', { class: 'muted' }, forecast.statusMessage));
      if (forecast.ovulationSource === 'direct' && forecast.fertileCore) {
        summaryCard.appendChild(
          el(
            'div',
            { class: 'kv-row' },
            el('span', { class: 'kv-label' }, '排卵日（入力日を使用）'),
            el('span', { class: 'kv-value' }, formatDisplayDate(forecast.ovulationDate))
          )
        );
        summaryCard.appendChild(
          el(
            'div',
            { class: 'kv-row' },
            el('span', { class: 'kv-label' }, '入力日からの参考範囲'),
            el('span', { class: 'kv-value' }, formatRangeText(forecast.fertileCore))
          )
        );
      }
    }
    summaryCard.appendChild(el('div', { class: 'small-note' }, DISCLAIMERS.forecastShort));
  }
  frag.appendChild(summaryCard);

  // Compact local + cloud status strip (independent badges, tap -> settings)
  frag.appendChild(
    el(
      'div',
      {
        class: 'status-strip',
        role: 'button',
        tabindex: '0',
        onClick: () => actions.onSwitchTab('settings'),
      },
      el(
        'span',
        { class: `status-badge ${localSaveStatus.tone}` },
        localSaveStatus.label
      ),
      el('span', { class: `status-badge ${cloudStatus.tone}` }, cloudStatus.label)
    )
  );

  return frag;
}

/**
 * 2. Calendar Screen (DESIGN §2.1, §4.3)
 */
export function renderCalendarView({
  today,
  year,
  month,
  selectedDate,
  profile,
  records,
  forecast,
  actions,
}) {
  const frag = document.createDocumentFragment();
  const weekStart = profile?.calendarStart === 'mon' ? 'mon' : 'sun';
  const weekdayLabels =
    weekStart === 'mon'
      ? ['月', '火', '水', '木', '金', '土', '日']
      : ['日', '月', '火', '水', '木', '金', '土'];
  const cells = buildMonthGrid(year, month, weekStart);

  const calCard = el(
    'section',
    { class: 'card' },
    el(
      'div',
      { class: 'cal-toolbar' },
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-soft btn-small',
          onClick: () => actions.onChangeMonth(-1),
        },
        '前月'
      ),
      el('div', { class: 'cal-month-label' }, `${year}年${month}月`),
      el(
        'div',
        { class: 'btn-row' },
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-soft btn-small',
            onClick: () => actions.onJumpToday(),
          },
          '今日'
        ),
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-soft btn-small',
            onClick: () => actions.onChangeMonth(1),
          },
          '翌月'
        )
      )
    ),
    el(
      'div',
      { class: 'cal-weekdays' },
      weekdayLabels.map((w) => el('div', { class: 'cal-weekday' }, w))
    ),
    el(
      'div',
      { class: 'cal-grid' },
      cells.map((cell) => {
        const m = getCalendarDayMarkers(cell.date, records, forecast);
        const cls = [
          'cal-cell',
          !cell.inMonth ? 'is-outside' : '',
          cell.date === today ? 'is-today' : '',
          cell.date === selectedDate ? 'is-selected' : '',
        ]
          .filter(Boolean)
          .join(' ');

        const ariaParts = [formatDisplayDate(cell.date)];
        if (m.periodConfirmed) ariaParts.push('生理実績');
        if (m.periodTentative) ariaParts.push('仮の生理記録');
        if (m.hasDirectOvulation) ariaParts.push('排卵日記録');
        if (m.hasAttempt) ariaParts.push('子作り記録');
        if (m.predictedPeriodBand) ariaParts.push('次回生理目安');
        if (m.predictedOvulationCenter) ariaParts.push('排卵目安');
        if (m.fertileCore || m.fertileOuter) ariaParts.push('妊娠可能性期間目安');
        if (m.mood && MOOD_MAP[m.mood]) ariaParts.push(`調子${MOOD_MAP[m.mood].label}`);
        if (m.hasMemo) ariaParts.push('メモあり');

        // Tier 1: Actuals
        const tier1 = el(
          'div',
          { class: 'cal-tier' },
          m.periodConfirmed
            ? el('span', { class: 'mark-period-solid' })
            : m.periodTentative
            ? el('span', { class: 'mark-period-tentative' })
            : null,
          m.hasDirectOvulation ? el('span', { class: 'mark-ov-direct' }) : null,
          m.hasAttempt ? el('span', { class: 'mark-attempt' }) : null
        );

        // Tier 2: Predictions (normal mode only)
        const tier2 = el(
          'div',
          { class: 'cal-tier' },
          m.predictedPeriodBand
            ? el('span', {
                class: `mark-pred-period${m.predictedPeriodCenter ? ' mark-pred-center' : ''}`,
              })
            : m.fertileCore
            ? el('span', { class: 'mark-fertile-core' })
            : m.fertileOuter
            ? el('span', { class: 'mark-fertile-outer' })
            : null,
          m.predictedOvulationCenter ? el('span', { class: 'mark-ov-pred' }) : null
        );

        // Tier 3: Mood 1-char + memo dot
        const tier3 = el(
          'div',
          { class: 'cal-tier' },
          m.moodShort ? el('span', { class: 'cal-mood-tag' }, m.moodShort) : null,
          m.hasMemo ? el('span', { class: 'cal-memo-dot' }) : null
        );

        return el(
          'button',
          {
            type: 'button',
            class: cls,
            'aria-label': ariaParts.join(' '),
            onClick: () => actions.onSelectCalendarDate(cell.date),
          },
          el('span', { class: 'cal-day-num' }, cell.day),
          tier1,
          tier2,
          tier3
        );
      })
    ),
    // Legend
    el(
      'div',
      { class: 'legend-list', 'aria-label': '凡例' },
      el('span', { class: 'legend-item' }, el('span', { class: 'legend-swatch' }, el('span', { class: 'mark-period-solid' })), '生理'),
      el('span', { class: 'legend-item' }, el('span', { class: 'legend-swatch' }, el('span', { class: 'mark-period-tentative' })), '仮記録'),
      el('span', { class: 'legend-item' }, el('span', { class: 'legend-swatch' }, el('span', { class: 'mark-ov-direct' })), '排卵入力'),
      el('span', { class: 'legend-item' }, el('span', { class: 'legend-swatch' }, el('span', { class: 'mark-attempt' })), '子作り'),
      forecast.mode === 'normal'
        ? [
            el('span', { class: 'legend-item' }, el('span', { class: 'legend-swatch' }, el('span', { class: 'mark-pred-period' })), '次回目安'),
            el('span', { class: 'legend-item' }, el('span', { class: 'legend-swatch' }, el('span', { class: 'mark-ov-pred' })), '排卵目安'),
            el('span', { class: 'legend-item' }, el('span', { class: 'legend-swatch' }, el('span', { class: 'mark-fertile-core' })), '可能性期間'),
            el('span', { class: 'legend-item' }, el('span', { class: 'legend-swatch' }, el('span', { class: 'mark-fertile-outer' })), '幅込み'),
          ]
        : null
    ),
    forecast.mode === 'normal'
      ? el('div', { class: 'small-note' }, DISCLAIMERS.forecastShort)
      : null
  );
  frag.appendChild(calCard);

  // Selected day summary + detail button
  if (selectedDate) {
    frag.appendChild(
      renderComparisonCard({
        targetDate: selectedDate,
        today,
        records,
        forecast,
        onOpenDetail: (d) => {
          if (d <= today) actions.onOpenDetail(d);
        },
      })
    );

    const period = findPeriodForDate(records, selectedDate);
    const hasAttempt = (records.attempts || []).some((a) => a.date === selectedDate);
    const hasOv = (records.ovulations || []).some((o) => o.date === selectedDate);
    const markersSummary = [];
    if (period) {
      const sText = period.startDate
        ? `${formatDisplayDate(period.startDate)}${period.startConfirmed ? '' : '（仮）'}`
        : '開始未入力';
      const eText = period.endDate
        ? `${formatDisplayDate(period.endDate)}${period.endConfirmed ? '' : '（仮）'}`
        : '終了未入力';
      markersSummary.push(`生理：${sText} 〜 ${eText}`);
    }
    if (hasOv) markersSummary.push('排卵日：直接入力あり');
    if (hasAttempt) markersSummary.push('子作り：記録あり');

    frag.appendChild(
      el(
        'section',
        { class: 'card' },
        markersSummary.length > 0
          ? el('div', { class: 'small-note' }, markersSummary.join(' ／ '))
          : el('div', { class: 'small-note' }, 'この日の生理・排卵・子作りの記録はありません'),
        hasAttempt ? renderAttemptBirthEstimate(selectedDate) : null,
        selectedDate <= today
          ? el(
              'button',
              {
                type: 'button',
                class: 'btn btn-primary',
                onClick: () => actions.onOpenDetail(selectedDate),
              },
              `${formatDisplayDate(selectedDate)} の詳細・編集`
            )
          : el(
              'div',
              { class: 'small-note' },
              '未来の日付は見通しのみ表示します（実記録は今日以前のみ入力できます）'
            )
      )
    );
  }

  return frag;
}

/**
 * 3. Record Detail & Edit Screen (DESIGN §2.1, §5.2)
 */
export function renderDetailView({
  date,
  today,
  records,
  draft,
  actions,
}) {
  const frag = document.createDocumentFragment();
  const period = findPeriodForDate(records, date);
  const endOnlyPeriods = (records.periods || []).filter(
    (p) => !p.startDate && p.endDate && (!period || p.id !== period.id)
  );
  const remaining = CONFIG.maxMemoCodePoints - countCodePoints(draft.memo);

  // Daily mood & memo form card
  const moodButtons = MOOD_CHOICES.map((c) => {
    const selected = draft.choice === c.value;
    return el(
      'button',
      {
        type: 'button',
        class: `mood-btn${selected ? ' is-selected' : ''}`,
        'aria-pressed': selected ? 'true' : 'false',
        onClick: () => actions.onDraftChange({ choice: selected ? null : c.value }),
      },
      selected ? el('span', { class: 'mood-check' }, '✓') : null,
      c.label
    );
  });

  frag.appendChild(
    el(
      'section',
      { class: 'card' },
      el('h2', { class: 'card-title' }, `${formatDisplayDate(date)} の調子・メモ`),
      el('div', { class: 'mood-grid' }, moodButtons),
      el(
        'div',
        { class: 'field' },
        el('label', { for: 'detail-memo' }, `自由メモ（残り ${remaining} 文字）`),
        el('textarea', {
          id: 'detail-memo',
          class: 'textarea',
          value: draft.memo,
          placeholder: '気になったことや体調を自由に書けます',
          onInput: (e) => actions.onDraftChange({ memo: e.target.value }),
        }),
        remaining < 0
          ? el('div', { class: 'danger-box' }, `最大 ${CONFIG.maxMemoCodePoints} 文字を超えています`)
          : null
      ),
      el(
        'div',
        { class: 'toggle-row' },
        el('span', null, '子作りを記録'),
        el('input', {
          type: 'checkbox',
          checked: draft.hasAttempt,
          onChange: (e) => actions.onDraftChange({ hasAttempt: e.target.checked }),
        })
      ),
      draft.hasAttempt ? renderAttemptBirthEstimate(date) : null,
      el(
        'div',
        { class: 'toggle-row' },
        el('span', null, '排卵日を直接記録'),
        el('input', {
          type: 'checkbox',
          checked: draft.hasOvulation,
          onChange: (e) => actions.onDraftChange({ hasOvulation: e.target.checked }),
        })
      ),
      el(
        'div',
        { class: 'btn-row' },
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-primary',
            disabled: remaining < 0,
            onClick: () => actions.onSaveDetailDraft(),
          },
          '保存'
        )
      )
    )
  );

  // Period section
  const periodCard = el('section', { class: 'card' }, el('h2', { class: 'card-title' }, '生理の記録'));
  if (period) {
    const dur =
      period.startDate && period.endDate
        ? getPeriodDurationDays(period.startDate, period.endDate)
        : null;
    periodCard.appendChild(
      el(
        'div',
        { class: 'kv-row' },
        el('span', { class: 'kv-label' }, '開始日'),
        el(
          'span',
          { class: 'kv-value' },
          period.startDate
            ? `${formatDisplayDate(period.startDate)}（${
                period.startConfirmed ? '確定' : '仮・未確認'
              }）`
            : '未入力'
        )
      )
    );
    periodCard.appendChild(
      el(
        'div',
        { class: 'kv-row' },
        el('span', { class: 'kv-label' }, '終了日'),
        el(
          'span',
          { class: 'kv-value' },
          period.endDate
            ? `${formatDisplayDate(period.endDate)}（${
                period.endConfirmed ? '確定' : '仮・未確認'
              }）`
            : '未入力'
        )
      )
    );
    if (dur !== null) {
      periodCard.appendChild(
        el(
          'div',
          { class: 'kv-row' },
          el('span', { class: 'kv-label' }, '期間日数'),
          el('span', { class: 'kv-value' }, `${dur}日間`)
        )
      );
    }

    const periodBtns = [];
    if (period.startDate && !period.startConfirmed) {
      periodBtns.push(
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-primary btn-small',
            onClick: () => actions.onConfirmPeriodStart(period.id),
          },
          'この開始日で確定'
        )
      );
    }
    periodBtns.push(
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-soft btn-small',
          onClick: () => actions.onEditPeriodDates(period),
        },
        '日付を変更'
      ),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-danger btn-small',
          onClick: () => actions.onDeletePeriod(period),
        },
        'この生理記録を削除'
      )
    );
    periodCard.appendChild(el('div', { class: 'btn-row' }, periodBtns));
  } else {
    periodCard.appendChild(
      el('div', { class: 'muted' }, 'この日に該当する生理記録はありません。')
    );
    periodCard.appendChild(
      el(
        'div',
        { class: 'btn-row' },
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-soft btn-small',
            onClick: () => actions.onQuickPeriodStart(date),
          },
          'この日を生理開始にする'
        )
      )
    );
  }

  if (endOnlyPeriods.length > 0 && period && period.startDate && !period.endDate) {
    periodCard.appendChild(
      el(
        'div',
        { class: 'small-note' },
        '開始未入力の終了記録と結合できます：'
      )
    );
    periodCard.appendChild(
      el(
        'div',
        { class: 'btn-row' },
        endOnlyPeriods.map((eo) =>
          el(
            'button',
            {
              type: 'button',
              class: 'btn btn-soft btn-small',
              onClick: () => actions.onMergeEndOnlyPeriod(period.id, eo.id),
            },
            `終了 ${formatDisplayDate(eo.endDate)} と結合`
          )
        )
      )
    );
  }

  frag.appendChild(periodCard);
  return frag;
}

/**
 * 4. Forecast Screen (Normal & Pregnancy Modes, DESIGN §2.1, §3, §4.3)
 */
export function renderForecastView({ today, records, forecast, actions }) {
  const frag = document.createDocumentFragment();

  if (forecast.mode === 'pregnancy') {
    const p = forecast.pregnancy;
    const card = el(
      'section',
      { class: 'card' },
      el('h2', { class: 'card-title' }, '妊娠モードの見通し'),
      el(
        'div',
        { class: 'kv-row' },
        el('span', { class: 'kv-label' }, '分かった日'),
        el('span', { class: 'kv-value' }, formatDisplayDate(p.knownDate))
      ),
      el(
        'div',
        { class: 'kv-row' },
        el('span', { class: 'kv-label' }, '今日の週数'),
        el(
          'span',
          { class: 'big-metric' },
          p.gestationalAge ? p.gestationalAge.label : p.statusLabel
        )
      ),
      p.dueDate
        ? el(
            'div',
            { class: 'kv-row' },
            el('span', { class: 'kv-label' }, '出産予定日の目安（40週0日）'),
            el('span', { class: 'kv-value' }, formatDisplayDate(p.dueDate))
          )
        : null,
      el('div', { class: 'small-note' }, p.adoptionReason)
    );

    if (p.contradictions.length > 0) {
      card.appendChild(
        el(
          'div',
          { class: 'notice-box' },
          p.contradictions.map((c) => el('div', null, `・${c}`))
        )
      );
    }

    // Candidate list
    const candList = el('ul', { class: 'data-list' });
    if (p.candidates.ovulation) {
      candList.appendChild(
        el(
          'li',
          { class: 'data-list-item' },
          el('strong', null, `排卵日（${formatDisplayDate(p.candidates.ovulation.sourceDate)}）基準`),
          el('div', null, `予定日目安：${formatDisplayDate(p.candidates.ovulation.dueDate)}（+266日）`)
        )
      );
    }
    if (p.candidates.lmp) {
      candList.appendChild(
        el(
          'li',
          { class: 'data-list-item' },
          el('strong', null, `最終生理開始日（${formatDisplayDate(p.candidates.lmp.sourceDate)}）基準`),
          el('div', null, `予定日目安：${formatDisplayDate(p.candidates.lmp.dueDate)}（+280日）`)
        )
      );
    }
    if (p.candidates.attempts.length > 0) {
      const range = p.candidates.attemptDueRange;
      candList.appendChild(
        el(
          'li',
          { class: 'data-list-item' },
          el(
            'strong',
            null,
            `子作り日候補（予定日範囲：${formatDisplayDate(range.start)}〜${formatDisplayDate(range.end)}）`
          ),
          p.candidates.attempts.map((a) => {
            const diffText =
              a.diffFromOvulationDays !== null
                ? `（排卵日との差 ${a.diffFromOvulationDays >= 0 ? '+' : ''}${a.diffFromOvulationDays}日）`
                : '';
            return el(
              'div',
              null,
              `${formatDisplayDate(a.sourceDate)} → ${formatDisplayDate(a.dueDate)}${diffText}`
            );
          })
        )
      );
    }
    if (candList.childNodes.length > 0) {
      card.appendChild(candList);
    }

    card.appendChild(el('div', { class: 'small-note' }, DISCLAIMERS.pregnancyAttempt));
    card.appendChild(
      el(
        'div',
        { class: 'btn-row' },
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-soft',
            onClick: () => actions.onOpenPregnancySetup(true),
          },
          '基準を編集'
        ),
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-danger',
            onClick: () => actions.onEndPregnancyMode(),
          },
          '妊娠モードを終了'
        )
      )
    );
    frag.appendChild(card);
    return frag;
  }

  // Normal mode forecast
  const mainCard = el('section', { class: 'card' }, el('h2', { class: 'card-title' }, 'この周期の見通し'));

  if (forecast.postPregnancyResumption) {
    mainCard.appendChild(el('div', { class: 'notice-box' }, DISCLAIMERS.postPregnancy));
  }

  if (forecast.status === 'ready') {
    mainCard.appendChild(
      el(
        'div',
        { class: 'kv-row' },
        el('span', { class: 'kv-label' }, '次回生理の予測開始日'),
        el('span', { class: 'big-metric' }, formatDisplayDate(forecast.predictedNextStart))
      ),
      el(
        'div',
        { class: 'kv-row' },
        el('span', { class: 'kv-label' }, `幅（±${forecast.width}日）`),
        el('span', { class: 'kv-value' }, formatRangeText(forecast.predictedNextStartRange, true))
      ),
      el('div', { class: 'ok-box' }, forecast.confidenceText)
    );

    if (forecast.isOverdue) {
      mainCard.appendChild(
        el('div', { class: 'notice-box' }, '目安の期間を過ぎました。記録を確認できます')
      );
    }
    if (forecast.ovulationAfterPredictedP) {
      mainCard.appendChild(
        el('div', { class: 'notice-box' }, '入力日と周期の目安が重なっています。記録を確認してください')
      );
    }
    if (forecast.overlapsPreviousCycle) {
      mainCard.appendChild(
        el('div', { class: 'small-note' }, '※計算上の幅は前の周期と重なります（カレンダーは今回の開始日から表示）')
      );
    }
  } else {
    mainCard.appendChild(el('div', { class: 'notice-box' }, forecast.statusMessage));
  }

  // Ovulation & fertile window (also shown for direct ovulation even when n=0, Case C0)
  if (forecast.ovulationDate) {
    mainCard.appendChild(
      el('hr', { class: 'divider' }),
      el(
        'div',
        { class: 'kv-row' },
        el(
          'span',
          { class: 'kv-label' },
          forecast.ovulationSource === 'direct' ? '排卵日（入力日を使用）' : '排卵予測日'
        ),
        el('span', { class: 'kv-value' }, formatDisplayDate(forecast.ovulationDate))
      ),
      forecast.ovulationRange
        ? el(
            'div',
            { class: 'kv-row' },
            el('span', { class: 'kv-label' }, `排卵日の幅（±${forecast.width}日）`),
            el('span', { class: 'kv-value' }, formatRangeText(forecast.ovulationRange, true))
          )
        : el(
            'div',
            { class: 'small-note' },
            forecast.ovulationUnassigned
              ? `${DISCLAIMERS.directOvulation}（周期への帰属未定）`
              : DISCLAIMERS.directOvulation
          ),
      forecast.fertileCore
        ? el(
            'div',
            { class: 'kv-row' },
            el('span', { class: 'kv-label' }, '妊娠の可能性が高い期間（中心7日間）'),
            el('span', { class: 'kv-value' }, formatRangeText(forecast.fertileCore, true))
          )
        : null,
      forecast.fertileBand
        ? el(
            'div',
            { class: 'kv-row' },
            el('span', { class: 'kv-label' }, '幅を含めた範囲'),
            el('span', { class: 'kv-value' }, formatRangeText(forecast.fertileBand, true))
          )
        : null
    );
  }

  mainCard.appendChild(el('div', { class: 'small-note' }, DISCLAIMERS.forecastFull));
  frag.appendChild(mainCard);

  // Basis & intervals breakdown
  const basisCard = el('section', { class: 'card' }, el('h2', { class: 'card-title' }, '計算の根拠'));
  if (forecast.adoptedCount > 0) {
    basisCard.appendChild(
      el(
        'div',
        null,
        `採用 ${forecast.adoptedCount}/${forecast.consideredCount} 件・平均 ${forecast.meanLength.toFixed(
          1
        )}日 → ${forecast.averageLength}日で計算（ばらつき d=${forecast.varianceD}日・幅 ±${
          forecast.width
        }日）`
      )
    );
  } else {
    basisCard.appendChild(
      el(
        'div',
        { class: 'muted' },
        `採用 0/${forecast.consideredCount} 件（確定した18〜50日の周期実績が1件以上必要です）`
      )
    );
  }

  if (forecast.recentIntervals.length > 0) {
    const list = el('ul', { class: 'data-list' });
    for (const iv of forecast.recentIntervals) {
      const reasonText = iv.adopted
        ? '採用'
        : `除外：${iv.reasons.map((r) => r.label).join('・')}`;
      const lutealText =
        iv.lutealReferenceDays !== null ? ` ／ 黄体期参考 ${iv.lutealReferenceDays}日` : '';
      list.appendChild(
        el(
          'li',
          { class: 'data-list-item' },
          el(
            'div',
            { class: 'kv-row' },
            el(
              'button',
              {
                type: 'button',
                class: 'btn btn-soft btn-small',
                onClick: () => actions.onOpenDetail(iv.startDate),
              },
              `${formatDisplayDate(iv.startDate)} → ${formatDisplayDate(iv.nextStartDate)}`
            ),
            el('span', { class: 'kv-value' }, `${iv.length}日`)
          ),
          el('div', { class: 'small-note' }, `${reasonText}${lutealText}`)
        )
      );
    }
    basisCard.appendChild(list);
  }
  frag.appendChild(basisCard);

  // Phase tendencies + actual mood aggregation (§4.3)
  const buckets = aggregateMoodsByPhase(today, records, forecast);
  const phaseCard = el(
    'section',
    { class: 'card' },
    el('h2', { class: 'card-title' }, '時期別の目安とこれまでの記録'),
    el('div', { class: 'small-note' }, DISCLAIMERS.tendency)
  );
  const phaseList = el('ul', { class: 'data-list' });
  for (const key of PHASE_ORDER) {
    const b = buckets[key];
    let summaryText = 'まだ記録なし';
    if (b.totalDays > 0) {
      const breakdown = Object.entries(b.counts)
        .sort((a, z) => z[1] - a[1])
        .map(([choice, cnt]) => `${MOOD_MAP[choice]?.label || choice}${cnt}日`)
        .join('・');
      summaryText = `記録${b.totalDays}日中、${breakdown}`;
    }
    phaseList.appendChild(
      el(
        'li',
        { class: 'data-list-item' },
        el('strong', null, b.title),
        el('div', { class: 'small-note' }, `一般的な傾向：${b.text}`),
        el(
          'div',
          { class: 'kv-row' },
          el('span', { class: 'kv-label' }, 'あなたの記録（採用済みの完了周期）'),
          b.totalDays > 0
            ? el(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-soft btn-small',
                  onClick: () => actions.onShowPhaseDates(b),
                },
                summaryText
              )
            : el('span', { class: 'muted' }, summaryText)
        )
      )
    );
  }
  phaseCard.appendChild(phaseList);
  frag.appendChild(phaseCard);

  // Pregnancy mode entry
  frag.appendChild(
    el(
      'section',
      { class: 'card' },
      el('h2', { class: 'card-title' }, '妊娠が分かったとき'),
      el(
        'div',
        { class: 'small-note' },
        '通常の生理予測を停止し、選択した記録から出産予定日の目安と週数を表示します。'
      ),
      el(
        'button',
        {
          type: 'button',
          class: 'btn btn-soft',
          onClick: () => actions.onOpenPregnancySetup(false),
        },
        '妊娠が分かった'
      )
    )
  );

  return frag;
}

/**
 * 5. Settings & Backup Status Screen (DESIGN §6.7)
 * Section order: この端末 / クラウド / 履歴と端末管理 / ファイルと退避 / 表示 / アプリ情報
 */
export function renderSettingsView({
  profile,
  device,
  backupState,
  safetyCopy,
  localSaveStatus,
  cloudStatus,
  storageStatus,
  copyFeedback,
  actions,
}) {
  const frag = document.createDocumentFragment();

  // 1. この端末
  frag.appendChild(
    el(
      'section',
      { class: 'card' },
      el('h2', { class: 'card-title' }, 'この端末'),
      el(
        'div',
        { class: 'kv-row' },
        el('span', { class: 'kv-label' }, '端末保存の状態'),
        el('span', { class: `status-badge ${localSaveStatus.tone}` }, localSaveStatus.label)
      ),
      el(
        'div',
        { class: 'kv-row' },
        el('span', { class: 'kv-label' }, '永続ストレージ'),
        el('span', { class: 'kv-value' }, storageStatus.label)
      ),
      storageStatus.canRequest
        ? el(
            'button',
            {
              type: 'button',
              class: 'btn btn-soft btn-small',
              onClick: () => actions.onRequestPersistentStorage(),
            },
            '永続ストレージの許可をリクエスト'
          )
        : null,
      el('div', { class: 'small-note' }, DISCLAIMERS.storageNote)
    )
  );

  // 2. クラウド
  const lastSuccessText = backupState.lastSuccessAt
    ? formatTokyoDateTime(backupState.lastSuccessAt)
    : 'まだありません';

  frag.appendChild(
    el(
      'section',
      { class: 'card' },
      el('h2', { class: 'card-title' }, 'クラウド'),
      el(
        'div',
        { class: 'kv-row' },
        el('span', { class: 'kv-label' }, 'クラウドの状態'),
        el('span', { class: `status-badge ${cloudStatus.tone}` }, cloudStatus.label)
      ),
      cloudStatus.subLabel ? el('div', { class: 'small-note' }, cloudStatus.subLabel) : null,
      el(
        'div',
        { class: 'kv-row' },
        el('span', { class: 'kv-label' }, '前回のクラウド保存成功'),
        el('span', { class: 'kv-value' }, lastSuccessText)
      ),
      el(
        'div',
        { class: 'toggle-row' },
        el('span', null, '自動バックアップ'),
        el('input', {
          type: 'checkbox',
          checked: Boolean(device.autoBackup),
          disabled: backupState.connection !== 'connected' || !device.keyId,
          onChange: (e) => actions.onToggleAutoBackup(e.target.checked),
        })
      ),
      el(
        'div',
        { class: 'btn-row' },
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-primary',
            disabled: !cloudStatus.canManualSync,
            onClick: () => actions.onManualBackupNow(),
          },
          '今すぐクラウド保存'
        ),
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-soft',
            onClick: () => actions.onOpenCloudConnectSheet(),
          },
          backupState.connection === 'disconnected' ? '接続・復旧' : '再接続・鍵の確認'
        )
      ),
      !cloudStatus.canManualSync && cloudStatus.manualDisabledReason
        ? el('div', { class: 'small-note' }, `手動保存は無効：${cloudStatus.manualDisabledReason}`)
        : null
    )
  );

  // 3. 履歴と端末管理
  const isConnected = backupState.connection === 'connected';
  frag.appendChild(
    el(
      'section',
      { class: 'card' },
      el('h2', { class: 'card-title' }, '履歴と端末管理'),
      el(
        'div',
        { class: 'btn-row' },
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-soft',
            disabled: !isConnected,
            onClick: () => actions.onOpenHistorySheet(),
          },
          '履歴から復元'
        ),
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-soft',
            disabled: !isConnected,
            onClick: () => actions.onOpenSessionsSheet(),
          },
          '端末管理'
        )
      ),
      !isConnected
        ? el('div', { class: 'small-note' }, '接続・復旧後に履歴一覧と端末管理を利用できます。')
        : null
    )
  );

  // 4. ファイルと退避
  const fileInput = el('input', {
    type: 'file',
    accept: 'application/json,.json',
    class: 'visually-hidden',
    id: 'import-file-input',
    onChange: (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file) actions.onImportFileSelected(file);
    },
  });

  frag.appendChild(
    el(
      'section',
      { class: 'card' },
      el('h2', { class: 'card-title' }, 'ファイルと退避'),
      fileInput,
      el(
        'div',
        { class: 'btn-row' },
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-soft',
            onClick: () => actions.onExportFile(),
          },
          'ファイル書き出し'
        ),
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-soft',
            onClick: () => fileInput.click(),
          },
          'ファイル読み込み'
        )
      ),
      safetyCopy
        ? el(
            'div',
            { class: 'btn-row' },
            el(
              'button',
              {
                type: 'button',
                class: 'btn btn-soft',
                onClick: () => actions.onRestoreFromSafetyCopy(),
              },
              `置換前に戻す（${formatTokyoDateTime(safetyCopy.savedAt)}）`
            ),
            el(
              'button',
              {
                type: 'button',
                class: 'btn btn-danger btn-small',
                onClick: () => actions.onDeleteSafetyCopy(),
              },
              '退避を削除'
            )
          )
        : el('div', { class: 'small-note' }, '置換前の退避データはありません。'),
      el(
        'div',
        { class: 'small-note' },
        '※退避データは端末内のみに保存されるため、端末データ消去には耐えません。'
      )
    )
  );

  // 5. 表示
  frag.appendChild(
    el(
      'section',
      { class: 'card' },
      el('h2', { class: 'card-title' }, '表示'),
      el(
        'div',
        { class: 'toggle-row' },
        el('span', null, 'カレンダー開始曜日'),
        el(
          'select',
          {
            class: 'select select-auto',
            value: profile.calendarStart || 'sun',
            onChange: (e) => actions.onChangeCalendarStart(e.target.value),
          },
          el('option', { value: 'sun', selected: (profile.calendarStart || 'sun') === 'sun' }, '日曜始まり'),
          el('option', { value: 'mon', selected: profile.calendarStart === 'mon' }, '月曜始まり')
        )
      ),
      el(
        'div',
        { class: 'toggle-row' },
        el(
          'div',
          null,
          el('div', null, '軽い画面ロック（復帰時に「開く」）'),
          el(
            'div',
            { class: 'small-note' },
            '背景移行時の無地カバーは常時有効です。オンにすると起動・復帰時に1タップ解除を求めます。'
          )
        ),
        el('input', {
          type: 'checkbox',
          checked: Boolean(device.coverOnResume),
          onChange: (e) => actions.onToggleCoverOnResume(e.target.checked),
        })
      )
    )
  );

  // 6. アプリ情報 (Made by YUU, version, full URL + copy button + コピーしました)
  frag.appendChild(
    el(
      'section',
      { class: 'card' },
      el('h2', { class: 'card-title' }, 'アプリ情報'),
      el(
        'div',
        { class: 'kv-row' },
        el('span', { class: 'kv-label' }, CONFIG.authorLabel),
        el('span', { class: 'kv-value' }, CONFIG.version)
      ),
      el('div', { class: 'small-note' }, '公開URL'),
      el('div', { id: 'public-url-text', class: 'url-box' }, CONFIG.publicUrl),
      el(
        'div',
        { class: 'btn-row' },
        el(
          'button',
          {
            type: 'button',
            class: 'btn btn-soft btn-small',
            onClick: () => actions.onCopyPublicUrl(),
          },
          'コピー'
        ),
        copyFeedback ? el('span', { class: 'status-badge ok' }, copyFeedback) : null
      )
    )
  );

  return frag;
}
