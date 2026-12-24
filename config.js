// Public configuration for かさね (rhythm-note-app) v1.0.1
// No personal records or secrets may be stored here.

export const CONFIG = Object.freeze({
  appId: 'rhythm-note-app',
  appName: 'かさね',
  appDescription: '自分用の小さなノート',
  version: 'v1.0.1',
  authorLabel: 'Made by YUU',
  publicUrl: 'https://yuuuh26.github.io/rhythm-note-app/',
  // Replace with actual deployed Cloudflare Worker origin before production release.
  // Also update connect-src in app/index.html CSP meta to match this exact origin.
  apiBase: 'https://rhythm-note-backup.dengana-10011212.workers.dev',
  dbName: 'rhythm-note-app',
  dbVersion: 1,
  schemaVersion: 1,
  keyEnvelopeVersion: 1,
  backupFormatVersion: 1,
  kdfName: 'PBKDF2-HMAC-SHA-256',
  kdfIterations: 600000,
  chunkBytes: 262144, // 256 KiB
  maxBackupBytes: 16 * 1024 * 1024, // 16 MiB
  maxBackupChunks: 64,
  maxExportBytes: 32 * 1024 * 1024, // 32 MiB
  maxMemoCodePoints: 2000,
  timeZone: 'Asia/Tokyo',
  debounceMs: 3000,
  maxDebounceMs: 30000,
  requestTimeoutMs: 30000,
  retryScheduleMs: Object.freeze([10_000, 30_000, 120_000, 600_000, 1_800_000]),
});

export const MOOD_CHOICES = Object.freeze([
  Object.freeze({ value: 'great', label: '絶好調', short: '絶' }),
  Object.freeze({ value: 'good', label: '調子いい', short: '良' }),
  Object.freeze({ value: 'usual', label: 'ふつう', short: '普' }),
  Object.freeze({ value: 'irritated', label: 'イライラ', short: 'イ' }),
  Object.freeze({ value: 'sleepy', label: '眠い', short: '眠' }),
  Object.freeze({ value: 'unwell', label: '体調悪い', short: '不' }),
]);

export const MOOD_MAP = Object.freeze(
  Object.fromEntries(MOOD_CHOICES.map((c) => [c.value, c]))
);

export const CYCLE_RULES = Object.freeze({
  minLength: 18,
  maxLength: 50,
  maxIntervals: 6,
  minWidth: 3,
  maxWidth: 32,
  lutealOffset: 14,
  fertileBefore: 5,
  fertileAfter: 1,
  baseWidthByCount: Object.freeze({
    1: 8,
    2: 7,
    3: 5,
    4: 5,
    5: 5,
    6: 3,
  }),
});

export const PHASE_DEFINITIONS = Object.freeze({
  period: Object.freeze({
    key: 'period',
    title: '生理中（目安）',
    text: '疲れや眠気を感じることもあります。今日はどんな調子ですか',
  }),
  ovulation: Object.freeze({
    key: 'ovulation',
    title: '排卵前後（目安）',
    text: '気分や体の感じに変化が出る人もいます。変わらないこともあります',
  }),
  premenstrual: Object.freeze({
    key: 'premenstrual',
    title: '生理前（目安）',
    text: '眠さやイライラが気になることもあります。感じ方には個人差があります',
  }),
  post_period: Object.freeze({
    key: 'post_period',
    title: '生理後〜排卵前（目安）',
    text: '気分が軽く感じられる人もいます。いつもと同じでも大丈夫です',
  }),
  other: Object.freeze({
    key: 'other',
    title: 'その他・材料不足',
    text: 'この日の調子をそのまま残せます',
  }),
});

export const PHASE_ORDER = Object.freeze([
  'period',
  'post_period',
  'ovulation',
  'premenstrual',
]);

export const DISCLAIMERS = Object.freeze({
  forecastFull:
    '実績からの目安で、個人差があります。産後などは周期が変わることがあります。表示期間外でも妊娠の可能性があります。避妊の判断には使えません',
  forecastShort: '目安です・避妊判断には使えません',
  directOvulation: '入力日からの参考範囲・個人差があります',
  pregnancyAttempt:
    '子作りの日と排卵日・受精日は一致するとは限りません。予定日と週数は参考値です',
  postPregnancy:
    '周期が振れやすい時期です。新しい記録が増えるまで幅を広く見てください',
  tendency: '一般的な目安です。個人差があります',
  recoveryGuide:
    '接続用復旧キーはクラウドに入るため、復号用パスフレーズは記録を開くために使います。両方をスマホとは別の安全な場所に控えてください。復号用パスフレーズを忘れると、新しい端末ではクラウドの記録を復元できません。こちらで再発行はできません。',
  exportPlainWarning:
    'このファイルは暗号化されていません。開くと記録を読めます。保存先と共有先に注意してください',
  storageNote: '消去や紛失に備えて別の控えも残してください',
});
