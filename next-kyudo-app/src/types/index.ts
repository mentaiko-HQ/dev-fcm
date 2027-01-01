/**
 * 【弓道大会運営システム ドメイン型・定数・サニタイズ関数定義】
 *
 * 競技構造仕様:
 * - 1立 = 選手5名（射位: 1大前, 2二的, 3中, 4落前, 5落）
 * - 1組 = 2立 = 選手10名（第1立・第2立 → 第1組、第3立・第4立 → 第2組...）
 * - 人数制限: 完全無制限（登録選手数に応じて立数・組数を動的算出）
 *
 * 役員シフト区分仕様（パターンA：ステージ区切り ＋ 構成案A：シフト別役割割当）:
 * - morning（午前）: 第1ステージ（午前・一手2射）
 * - afternoonFirst（午後前半）: 第2ステージ（午後・一手2射）
 * - afternoonSecond（午後後半）: 第3ステージ（午後・四矢4射）＋ 順位決定戦（射詰・遠近競射）
 * - 既存フィールド（staffRole / staffDutyShift）は後方互換として保存時に自動同期する。
 *
 * フールプルーフ設計:
 * - 射位インデックス（1〜5）、立インデックス（1〜3）をUnion型で制約。
 * - 競技形態、射数形式、競射形式をリテラルユニオン型で厳格に定義。
 * - 立番号・組番号・ステータス・役員役割・シフト別役割に対するサニタイズ関数により不正値を安全値へ強制補正。
 * - 旧仕様の型参照との互換性を担保する型エイリアスを提供。
 *
 * フェイルセーフ設計:
 * - STAND_CONFIGS, TOTAL_TOURNAMENT_SHOTS 等の競技ルールを不変定数としてエクスポート。
 * - standGroup, standOrder が null の場合でも画面クラッシュを回避する null 許容構造。
 * - staffShiftRoles が未保存の旧データでも resolveStaffShiftRoles() により既存設定を安全復元。
 */

// ==========================================
// 試合形式・競技設定型定義
// ==========================================

// 競技形態区分（個人戦 / 団体戦 / 個人・団体複合）
export type MatchType = 'INDIVIDUAL' | 'TEAM' | 'HYBRID';

// 行射射数フォーマット（一手: 2射 / 四矢: 4射）
export type ArrowCountFormat = '一手' | '四矢';

// 同中発生時の競射形式（射詰 / 遠近 / 競射なし）
export type TieBreakerFormat = '射詰' | '遠近' | 'なし';

// 的中結果区分（O: 的中 〇, X: はずれ ✕）
export type HitResult = 'O' | 'X';

// 所作区分（肌脱ぎ・襷掛け）
export type ShosaType = '肌脱ぎ' | '襷掛け';

// 称号・段位区分
export type RankTitleType =
  | '称号を取得している'
  | '段位は四段以上'
  | '段位は三段以下';

// 当日役員役割区分
export type StaffRoleType =
  | '見取'
  | '進行'
  | '的前'
  | '招集'
  | '記録'
  | 'カメラマン'
  | '運営'
  | '無し';

// '無し' を除く実働役員役割区分
export type ActiveStaffRoleType = Exclude<StaffRoleType, '無し'>;

// 役員役割の表示・優先順一覧（見取を先頭に固定）
export const STAFF_ROLE_ORDER: readonly StaffRoleType[] = [
  '見取',
  '進行',
  '的前',
  '招集',
  '記録',
  'カメラマン',
  '運営',
  '無し',
] as const;

// 充足マトリクス集計対象の実働7役割
export const ACTIVE_STAFF_ROLES: readonly ActiveStaffRoleType[] = [
  '見取',
  '進行',
  '的前',
  '招集',
  '記録',
  'カメラマン',
  '運営',
] as const;

// 当日役員シフト区分（'午後のみ' は旧データ再割当完了まで一時維持）
export type StaffDutyShiftType =
  | '午前'
  | '午後前半'
  | '午後後半'
  | '終日'
  | '無し'
  | '午後のみ';

// 構成案A：シフト枠キー定義
export type StaffShiftSlotKey =
  | 'morning'
  | 'afternoonFirst'
  | 'afternoonSecond';

// 構成案A：選手1名あたりのシフト別役割マップ
export interface StaffShiftRoles {
  morning: StaffRoleType; // 午前（第1ステージ）
  afternoonFirst: StaffRoleType; // 午後前半（第2ステージ）
  afternoonSecond: StaffRoleType; // 午後後半（第3ステージ＋順位決定戦）
}

// シフト枠のメタ定義
export interface StaffShiftSlotMeta {
  key: StaffShiftSlotKey;
  label: '午前' | '午後前半' | '午後後半';
  shortLabel: string;
  description: string;
}

export const STAFF_SHIFT_SLOTS: readonly StaffShiftSlotMeta[] = [
  {
    key: 'morning',
    label: '午前',
    shortLabel: '午前（第1S）',
    description: '第1ステージ（午前・一手2射）',
  },
  {
    key: 'afternoonFirst',
    label: '午後前半',
    shortLabel: '午後前半（第2S）',
    description: '第2ステージ（午後・一手2射）',
  },
  {
    key: 'afternoonSecond',
    label: '午後後半',
    shortLabel: '午後後半（第3S＋競射）',
    description: '第3ステージ（午後・四矢4射）＋順位決定戦',
  },
] as const;

// シフト別役割の初期値（全枠無し）
export const DEFAULT_STAFF_SHIFT_ROLES: StaffShiftRoles = {
  morning: '無し',
  afternoonFirst: '無し',
  afternoonSecond: '無し',
};

// 役割×シフト別の目標人数マップ型
export type StaffShiftTargetMap = Record<
  ActiveStaffRoleType,
  Record<StaffShiftSlotKey, number>
>;

// 充足マトリクス用の標準目標人数（抜け番カバー込みの推奨値）
export const DEFAULT_STAFF_SHIFT_TARGETS: StaffShiftTargetMap = {
  見取: { morning: 3, afternoonFirst: 3, afternoonSecond: 3 },
  進行: { morning: 2, afternoonFirst: 2, afternoonSecond: 2 },
  的前: { morning: 3, afternoonFirst: 3, afternoonSecond: 4 },
  招集: { morning: 3, afternoonFirst: 3, afternoonSecond: 3 },
  記録: { morning: 3, afternoonFirst: 3, afternoonSecond: 3 },
  カメラマン: { morning: 1, afternoonFirst: 1, afternoonSecond: 2 },
  運営: { morning: 3, afternoonFirst: 2, afternoonSecond: 3 },
};

// 新規割当用の有効シフト一覧（旧 '午後のみ' を除外）
export const ACTIVE_STAFF_DUTY_SHIFTS: readonly Exclude<
  StaffDutyShiftType,
  '午後のみ'
>[] = ['無し', '午前', '午後前半', '午後後半', '終日'] as const;

// 各シフト区分の担当範囲ラベル（パターンA：ステージ区切り）
export const STAFF_DUTY_SHIFT_DESCRIPTIONS: Record<StaffDutyShiftType, string> =
  {
    午前: '第1ステージ（午前・一手）',
    午後前半: '第2ステージ（午後・一手）',
    午後後半: '第3ステージ（午後・四矢）＋順位決定戦',
    終日: '全ステージ＋順位決定戦',
    無し: '担当なし',
    午後のみ: '旧区分（午後前半／午後後半へ要再割当）',
  };

// 立ち順・射位（1: 大前, 2: 二的, 3: 中, 4: 落前, 5: 落）
export type StandOrderIndex = 1 | 2 | 3 | 4 | 5;

// ラウンド（ステージ）番号（1: 第1ステージ, 2: 第2ステージ, 3: 第3ステージ）
export type StandRoundIndex = 1 | 2 | 3;

// 進行ステータス
export type ProgressStatus =
  | 'WAITING' // 待機中
  | 'CALLED' // 招集済（2立前呼出通知送信済）
  | 'IN_STAND' // 入場・射場待機
  | 'SHOOTING' // 行射中
  | 'FINISHED' // 立終了
  | 'COMPLETED'; // 全競技終了

// 当日入場チェックインステータス
export type CheckInStatus = 'UNCHECKED' | 'CHECKED_IN' | 'ABSENT';

// 参加資格ステータス
export type QualificationStatus = 'ACTIVE' | 'WITHDRAWN' | 'DISQUALIFIED';

// 正式案内・QRカード送信ステータス
export type QrDeliveryStatus = 'UNSENT' | 'SENT' | 'FAILED';

// 矢の的中判定（true: 的中 〇, false: はずれ ✕, null: 未入力）
export type ArrowHit = boolean | null;

// ==========================================
// 後方互換用型エイリアス
// ==========================================

export type StandOrderType = StandOrderIndex;
export type ArrowCountType = ArrowCountFormat;
export type CompetitionCategory = '個人' | '団体';
export type ArrowRule = ArrowCountFormat;
export type TieBreakerMethod = TieBreakerFormat;
export type TieBreakerRule = TieBreakerFormat;
export type MatchStatus = string;

// 立順割当情報（standGroup は立番号を保持）
export interface StandAssignment {
  standGroup: number | null; // 立番号（第1立, 第2立...）
  standOrder: StandOrderIndex | null; // 射位（1〜5番）
}

// 立（ステージ）別競技設定定義
export interface StandConfig {
  round: StandRoundIndex;
  name: string;
  arrowsCount: number;
  format: '一手' | '四矢';
  timeSlot: '午前' | '午後';
}

// ==========================================
// 競技ルール定数定義
// ==========================================

// 大会総射数（第1S: 一手2射 + 第2S: 一手2射 + 第3S: 四矢4射 = 計8射）
export const TOTAL_TOURNAMENT_SHOTS = 8;

// 1立あたりの最大射位数（大前〜落: 5名）
export const PLAYERS_PER_STAND = 5;

// 1組あたりの立数（2立 = 1組）
export const STANDS_PER_GROUP = 2;

// 1組あたりの最大定員（10名）
export const PLAYERS_PER_GROUP = PLAYERS_PER_STAND * STANDS_PER_GROUP;

// 各立の構成設定マップ（ステージ制）
export const STAND_CONFIGS: Record<StandRoundIndex, StandConfig> = {
  1: {
    round: 1,
    name: '第1ステージ (午前・一手)',
    arrowsCount: 2,
    format: '一手',
    timeSlot: '午前',
  },
  2: {
    round: 2,
    name: '第2ステージ (午後・一手)',
    arrowsCount: 2,
    format: '一手',
    timeSlot: '午後',
  },
  3: {
    round: 3,
    name: '第3ステージ (午後・四矢)',
    arrowsCount: 4,
    format: '四矢',
    timeSlot: '午後',
  },
};

// ==========================================
// 主要データモデル定義
// ==========================================

// 大会設定データモデル（ウィザード設定・エントリー制御・方針2基本設定拡張版）
export interface TournamentConfig {
  matchId: string; // 大会識別子
  title: string; // 大会名称
  date: string; // 開催日 (YYYY-MM-DD)
  venue: string; // 競技会場
  organizerName?: string; // 主催者・フッター表記
  entryFeePerPerson?: number; // 1名あたり参加費（円）
  paypayId?: string; // 送金先PayPay ID
  contactEmail?: string; // 事務局連絡先メールアドレス
  emailSenderName?: string; // 自動送信メール差出人表示名
  signageUrl?: string; // サイネージ投影URL（空欄時は現在ドメイン/signage）
  totalStandGroups?: number; // 設定上の総組数（動的算出により省略可）
  totalStands?: number; // 設定上の総立数
  totalArrows?: number; // 総射数
  tieBreakerFormat?: TieBreakerFormat | string; // 競射形式 (射詰など)
  status?: string; // 進行ステータス
  currentStandGroup?: number; // 現在進行中の組
  currentStandNumber?: number; // 現在進行中の立
  currentRound?: StandRoundIndex; // 現在進行中のステージ
  maxStandGroup?: number; // 最大組数
  entryStartDate?: string; // エントリー受付開始日時 (ISO文字列)
  entryEndDate?: string; // エントリー受付終了日時 (ISO文字列)
  isEntryEnabled?: boolean; // エントリー受付有効フラグ
  targetCount?: number; // 射場規模 (的数)
  matchType?: MatchType; // 競技形態 (個人/団体/複合)
  playersPerTeam?: number; // 1チームあたりの人数
  preliminaryArrowCount?: ArrowCountFormat; // 予選1立あたりの射数
  preliminaryStands?: number; // 予選総立数
  finalArrowCount?: ArrowCountFormat; // 決勝1立あたりの射数
  finalStands?: number; // 決勝総立数
  maxStandNumber?: number; // 最大立数
  updatedAt?: unknown; // 最終更新日時
}

export type Match = TournamentConfig;

// 大会要項設定データモデル（/guidelines 制御用）
export interface TournamentGuidelines {
  matchId: string;
  title: string;
  dateText: string;
  venueText: string;
  organizerText: string;
  competitionRulesText: string;
  eligibilityText: string;
  entryFeeText: string;
  notesText: string;
  entryStartDate: string;
  entryEndDate: string;
  isEntryEnabled: boolean;
  totalStands: number;
  totalArrows: number;
  tieBreakerFormat: TieBreakerFormat | string;
  status: string;
  currentStandGroup: number;
  maxStandGroup: number;
  updatedAt?: unknown;
}

// ==========================================
// エントリーフォーム用データモデル
// ==========================================

// エントリー時の個別選手情報
export interface EntryPlayerItem {
  name: string;
  nameKana: string;
  shosa: ShosaType;
  rankTitle: RankTitleType;
  needsSupport: boolean;
  isStaffVolunteer: boolean;
}

// エントリーフォーム全体のデータ構造
export interface RepresentativeEntryFormData {
  representativeName: string;
  representativeEmail: string;
  representativePhone: string;
  representativeOrganization: string;
  players: EntryPlayerItem[];
  notes: string;
}

// 参加選手データモデル
export interface Participant {
  id: string; // Firestore ドキュメントID
  bibNumber: number; // ゼッケン番号
  name: string; // 選手氏名
  nameKana: string; // ふりがな
  organization: string; // 所属支部・団体
  shosa: ShosaType; // 所作
  rankTitle: RankTitleType; // 称号・段位
  staffRole: StaffRoleType; // 役員役割（代表値・後方互換用）
  staffDutyShift: StaffDutyShiftType; // 役員シフト（代表値・後方互換用）
  staffShiftRoles?: StaffShiftRoles; // 構成案A：シフト別役割割当マップ
  checkInStatus: CheckInStatus; // 当日受付状態
  checkInAt: number | null; // 受付日時（UNIXミリ秒）
  checkInMethod?: 'QR_SCAN' | 'MANUAL' | null; // 受付手段
  isStaffVolunteer: boolean; // 役員協力可否
  needsSupport: boolean; // 所作サポート希望
  standAssignments: Record<StandRoundIndex, StandAssignment>; // 各ラウンドの立ち順割当
  progressStatus: ProgressStatus; // 進行状況
  qualificationStatus: QualificationStatus; // 参加資格
  stand1_arrows: ArrowHit[]; // 第1ステージ（一手2射）的中記録
  stand2_arrows: ArrowHit[]; // 第2ステージ（一手2射）的中記録
  stand3_arrows: ArrowHit[]; // 第3ステージ（四矢4射）的中記録
  isHayaHit: boolean; // 一立目甲矢的中賞（第1Sの1本目）フラグ
  isSokuchu: boolean; // 一手束中賞（第1Sまたは第2Sでの2中）フラグ
  totalHits: number; // 合計的中数（最大8）
  totalShots: number; // 合計行射数（通常8）
  isPerfect: boolean; // 四矢皆中賞（第3Sで4中）フラグ
  enkinRank: number | null; // 遠近競射確定順位
  finalRank: number | null; // 最終確定順位
  representativeName: string; // 申込代表者氏名
  representativeEmail: string; // 申込代表者メールアドレス
  representativePhone: string; // 申込代表者電話番号
  representativeOrganization: string; // 申込代表者所属
  isPaid: boolean; // 参加費納付済フラグ
  paidAt: number | null; // 納付承認日時（UNIXミリ秒）
  notes: string; // 備考
  qrSentStatus: QrDeliveryStatus; // 正式QRカード配信状態
  qrSentAt: number | null; // QR送信日時
  qrSentError: string | null; // QR送信エラー詳細
  agreedAt?: number; // 規約同意日時
  updatedAt?: number; // 最終更新日時
  userId?: string; // 紐付け端末UID
}

// チーム情報データモデル（団体戦・進行管理用）
export interface Team {
  id: string;
  name: string;
  organization: string;
  standOrder: number;
  standGroup?: number;
  createdAt?: number;
  updatedAt?: number;
}

// ユーザー端末・FCM通知管理データモデル
export interface AppUser {
  userId: string; // Firebase Auth UID または 端末固有ID
  participantId?: string; // 紐付け選手ID
  bibNumber?: number; // ゼッケン番号
  playerName?: string; // 選手氏名
  teamId?: string; // 所属チームID
  teamName?: string; // 所属チーム名
  standGroup?: number; // 所属立番号
  fcmToken: string | null; // FCMプッシュ通知デバイストークン
  updatedAt: number; // 更新日時
}

// ==========================================
// スコア記録・集計関連データモデル
// ==========================================

export interface ScoreHistoryItem {
  round: StandRoundIndex;
  shotNumber: number;
  hit: boolean;
  timestamp: number;
}

export interface ScoreRecord {
  participantId: string;
  round: StandRoundIndex;
  arrows: ArrowHit[];
  totalHits: number;
  updatedAt: number;
}

export interface TieBreakerRecord {
  participantId: string;
  type: 'IZUME' | 'ENKIN';
  hits: boolean[];
  rank: number | null;
}

export interface PlayerScore {
  participantId: string;
  stand1_hits: number;
  stand2_hits: number;
  stand3_hits: number;
  totalHits: number;
}

export interface StandMatchScore {
  standGroup: number;
  round: StandRoundIndex;
  scores: Record<string, ArrowHit[]>;
}

export interface MatchProgress {
  currentStandGroup: number;
  currentRound: StandRoundIndex;
  status: ProgressStatus;
}

// 競射（タイブレーク）データモデル
export interface TieBreakerState {
  type: 'IZUME' | 'ENKIN'; // 射詰（優勝決定）または 遠近（順位決定）
  targetRank: number; // 対象順位
  candidateParticipantIds: string[]; // 対象選手IDリスト
  roundHistory: Record<string, boolean[]>; // 射詰時の選手別的中推移
  enkinDistanceOrder?: string[]; // 遠近競射時の的中位置順リスト
  isResolved: boolean; // 決着フラグ
}

// 招集・呼出FCMプッシュ通知送信履歴ログデータモデル
export interface CallNotificationLog {
  id: string; // ログID
  matchId: string; // 大会ID
  round: StandRoundIndex; // 対象ステージ
  standGroup: number; // 対象組番号
  title: string; // 通知件名
  body: string; // 通知本文
  targetPlayerCount: number; // 組内総選手数
  tokensFoundCount: number; // FCMトークン保有者数
  sentSuccessCount: number; // 送信成功数
  sentFailureCount: number; // 送信失敗数
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED'; // 送信結果ステータス
  triggerType: 'AUTO_PROGRESS' | 'MANUAL_EXECUTE'; // トリガー種別
  errorDetail?: string | null; // エラー詳細
  createdAt: number; // 作成日時 (UNIXミリ秒)
}

// ==========================================
// 立・組 構造計算ヘルパー関数群
// ==========================================

export function calculateGroupFromStand(standNumber: number): number {
  if (standNumber <= 0) return 1;
  return Math.ceil(standNumber / STANDS_PER_GROUP);
}

export function calculateStandsFromGroup(
  groupNumber: number,
): [number, number] {
  const safeGroup = Math.max(1, groupNumber);
  const endStand = safeGroup * STANDS_PER_GROUP;
  const startStand = endStand - 1;
  return [startStand, endStand];
}

export function calculateTotalStands(playerCount: number): number {
  if (playerCount <= 0) return 1;
  return Math.ceil(playerCount / PLAYERS_PER_STAND);
}

export function calculateTotalGroups(playerCount: number): number {
  if (playerCount <= 0) return 1;
  return Math.ceil(playerCount / PLAYERS_PER_GROUP);
}

// ==========================================
// 型ガード・サニタイズ関数群（フールプルーフ）
// ==========================================

export function isHitResult(val: unknown): val is HitResult {
  return val === 'O' || val === 'X';
}

export function isStandRoundIndex(val: unknown): val is StandRoundIndex {
  return val === 1 || val === 2 || val === 3;
}

export function sanitizeStandRoundIndex(val: unknown): StandRoundIndex {
  if (val === 1 || val === 2 || val === 3) return val;
  return 1;
}

export function sanitizeStandGroup(val: unknown): number | null {
  if (typeof val === 'number' && !isNaN(val) && val > 0) {
    return Math.floor(val);
  }
  if (typeof val === 'string') {
    const parsed = parseInt(val, 10);
    if (!isNaN(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return null;
}

export function sanitizeStandOrder(val: unknown): StandOrderIndex | null {
  const num =
    typeof val === 'number'
      ? val
      : typeof val === 'string'
        ? parseInt(val, 10)
        : null;
  if (num === 1 || num === 2 || num === 3 || num === 4 || num === 5) {
    return num as StandOrderIndex;
  }
  return null;
}

export function isShosaType(val: unknown): val is ShosaType {
  return val === '肌脱ぎ' || val === '襷掛け';
}

export function sanitizeShosaType(val: unknown): ShosaType {
  if (val === '襷掛け') return '襷掛け';
  return '肌脱ぎ';
}

export function isRankTitleType(val: unknown): val is RankTitleType {
  return (
    val === '称号を取得している' ||
    val === '段位は四段以上' ||
    val === '段位は三段以下'
  );
}

export function sanitizeRankTitleType(val: unknown): RankTitleType {
  if (val === '称号を取得している' || val === '段位は四段以上') {
    return val;
  }
  return '段位は三段以下';
}

export function sanitizeStaffRole(val: unknown): StaffRoleType {
  if (typeof val !== 'string') return '無し';
  const normalized = val.trim().replace(/\s+/g, '');
  if (
    normalized === '見取' ||
    normalized === '見取り' ||
    normalized === '看的' ||
    normalized === 'みとり'
  ) {
    return '見取';
  }
  const validRoles: StaffRoleType[] = [
    '見取',
    '進行',
    '的前',
    '招集',
    '記録',
    'カメラマン',
    '運営',
    '無し',
  ];
  if (validRoles.includes(normalized as StaffRoleType)) {
    return normalized as StaffRoleType;
  }
  return '無し';
}

export function isStaffDutyShiftType(val: unknown): val is StaffDutyShiftType {
  return (
    val === '午前' ||
    val === '午後前半' ||
    val === '午後後半' ||
    val === '終日' ||
    val === '無し' ||
    val === '午後のみ'
  );
}

export function isLegacyStaffDutyShift(val: unknown): boolean {
  return val === '午後のみ';
}

/**
 * 役員シフト文字列のサニタイズ（表記揺れ吸収＋方針1後方互換）
 * - 旧 '午前のみ' / 'AM' → '午前' へ正規化
 * - '午後前半' / '午後(前半)' / '午後1' / 'PM1' → '午後前半'
 * - '午後後半' / '午後(後半)' / '午後2' / 'PM2' → '午後後半'
 * - 旧 '午後のみ' / '午後' / 'PM' → '午後のみ'（要再割当として一時維持）
 * - '終日' / '全日' / 'ALL' → '終日'
 */
export function sanitizeStaffDutyShift(val: unknown): StaffDutyShiftType {
  if (typeof val !== 'string') return '無し';
  const normalized = val.trim().replace(/\s+/g, '');
  if (!normalized || normalized === '無し' || normalized === 'なし') {
    return '無し';
  }
  const upper = normalized.toUpperCase();

  if (
    normalized === '午前' ||
    normalized === '午前のみ' ||
    upper === 'AM' ||
    normalized === '第1ステージ'
  ) {
    return '午前';
  }

  if (
    normalized === '午後前半' ||
    normalized === '午後(前半)' ||
    normalized === '午後（前半）' ||
    normalized === '午後1' ||
    normalized === '午後１' ||
    upper === 'PM1' ||
    normalized === '第2ステージ'
  ) {
    return '午後前半';
  }

  if (
    normalized === '午後後半' ||
    normalized === '午後(後半)' ||
    normalized === '午後（後半）' ||
    normalized === '午後2' ||
    normalized === '午後２' ||
    upper === 'PM2' ||
    normalized === '第3ステージ'
  ) {
    return '午後後半';
  }

  if (normalized === '午後のみ' || normalized === '午後' || upper === 'PM') {
    return '午後のみ';
  }

  if (normalized === '終日' || normalized === '全日' || upper === 'ALL') {
    return '終日';
  }

  return '無し';
}

/**
 * 構成案A：staffShiftRoles オブジェクトのサニタイズ
 */
export function sanitizeStaffShiftRoles(val: unknown): StaffShiftRoles {
  if (!val || typeof val !== 'object') {
    return { ...DEFAULT_STAFF_SHIFT_ROLES };
  }
  const raw = val as Record<string, unknown>;
  return {
    morning: sanitizeStaffRole(raw.morning),
    afternoonFirst: sanitizeStaffRole(raw.afternoonFirst),
    afternoonSecond: sanitizeStaffRole(raw.afternoonSecond),
  };
}

/**
 * 構成案A：読み込み時の後方互換解決
 * - Firestore に staffShiftRoles が存在する場合はそれを正規化して採用
 * - 未保存の旧レコードの場合は staffRole / staffDutyShift から初期展開
 * - 旧 '午後のみ' は自動展開せず全枠 '無し' とし、要再割当警告で手動振り分けを促す
 */
export function resolveStaffShiftRoles(
  rawShiftRoles: unknown,
  legacyRole: unknown,
  legacyShift: unknown,
): StaffShiftRoles {
  if (rawShiftRoles && typeof rawShiftRoles === 'object') {
    const obj = rawShiftRoles as Record<string, unknown>;
    if (
      'morning' in obj ||
      'afternoonFirst' in obj ||
      'afternoonSecond' in obj
    ) {
      return sanitizeStaffShiftRoles(obj);
    }
  }

  const role = sanitizeStaffRole(legacyRole);
  const shift = sanitizeStaffDutyShift(legacyShift);

  if (role === '無し') {
    return { ...DEFAULT_STAFF_SHIFT_ROLES };
  }

  switch (shift) {
    case '午前':
      return { morning: role, afternoonFirst: '無し', afternoonSecond: '無し' };
    case '午後前半':
      return { morning: '無し', afternoonFirst: role, afternoonSecond: '無し' };
    case '午後後半':
      return { morning: '無し', afternoonFirst: '無し', afternoonSecond: role };
    case '終日':
      return { morning: role, afternoonFirst: role, afternoonSecond: role };
    case '午後のみ':
    case '無し':
    default:
      return { ...DEFAULT_STAFF_SHIFT_ROLES };
  }
}

/**
 * 構成案A：保存時の後方互換リバース同期
 * staffShiftRoles から既存フィールド（staffRole / staffDutyShift）の代表値を算出する
 */
export function deriveLegacyStaffFields(shiftRoles: StaffShiftRoles): {
  staffRole: StaffRoleType;
  staffDutyShift: StaffDutyShiftType;
} {
  const safe = sanitizeStaffShiftRoles(shiftRoles);
  const assignedEntries: Array<{
    slot: StaffShiftSlotKey;
    role: StaffRoleType;
  }> = [];

  if (safe.morning !== '無し') {
    assignedEntries.push({ slot: 'morning', role: safe.morning });
  }
  if (safe.afternoonFirst !== '無し') {
    assignedEntries.push({ slot: 'afternoonFirst', role: safe.afternoonFirst });
  }
  if (safe.afternoonSecond !== '無し') {
    assignedEntries.push({
      slot: 'afternoonSecond',
      role: safe.afternoonSecond,
    });
  }

  if (assignedEntries.length === 0) {
    return { staffRole: '無し', staffDutyShift: '無し' };
  }

  if (assignedEntries.length === 1) {
    const single = assignedEntries[0];
    const shiftLabel: StaffDutyShiftType =
      single.slot === 'morning'
        ? '午前'
        : single.slot === 'afternoonFirst'
          ? '午後前半'
          : '午後後半';
    return { staffRole: single.role, staffDutyShift: shiftLabel };
  }

  return {
    staffRole: assignedEntries[0].role,
    staffDutyShift: '終日',
  };
}

/**
 * 構成案A：staffShiftRoles の一致比較（Dirty判定用）
 */
export function isStaffShiftRolesEqual(
  a: StaffShiftRoles | undefined,
  b: StaffShiftRoles | undefined,
): boolean {
  const safeA = sanitizeStaffShiftRoles(a);
  const safeB = sanitizeStaffShiftRoles(b);
  return (
    safeA.morning === safeB.morning &&
    safeA.afternoonFirst === safeB.afternoonFirst &&
    safeA.afternoonSecond === safeB.afternoonSecond
  );
}

export function isCheckInStatus(val: unknown): val is CheckInStatus {
  return val === 'CHECKED_IN' || val === 'ABSENT' || val === 'UNCHECKED';
}

export function sanitizeCheckInStatus(val: unknown): CheckInStatus {
  if (val === 'CHECKED_IN' || val === 'ABSENT' || val === 'UNCHECKED') {
    return val as CheckInStatus;
  }
  return 'UNCHECKED';
}

export function isProgressStatus(val: unknown): val is ProgressStatus {
  return (
    val === 'WAITING' ||
    val === 'CALLED' ||
    val === 'IN_STAND' ||
    val === 'SHOOTING' ||
    val === 'FINISHED' ||
    val === 'COMPLETED'
  );
}

export function sanitizeProgressStatus(val: unknown): ProgressStatus {
  const validStatuses: ProgressStatus[] = [
    'WAITING',
    'CALLED',
    'IN_STAND',
    'SHOOTING',
    'FINISHED',
    'COMPLETED',
  ];
  if (
    typeof val === 'string' &&
    validStatuses.includes(val as ProgressStatus)
  ) {
    return val as ProgressStatus;
  }
  return 'WAITING';
}

export function isQualificationStatus(
  val: unknown,
): val is QualificationStatus {
  return val === 'ACTIVE' || val === 'WITHDRAWN' || val === 'DISQUALIFIED';
}

export function sanitizeQualificationStatus(val: unknown): QualificationStatus {
  if (val === 'ACTIVE' || val === 'WITHDRAWN' || val === 'DISQUALIFIED') {
    return val as QualificationStatus;
  }
  return 'ACTIVE';
}
