/**
 * 【管理者向け本部運営統合ダッシュボード（5. 競技記録員用スコア入力コンソール /admin/input 独立 ＆ /signage 完全連動版）】
 * /admin パスに対応するページコンポーネント。
 *
 * 競技回次（ラウンド）呼称設計:
 * - 午前1回目: 「第1ステージ（午前・一手2射）」 -> currentRound: 1
 * - 午後1回目: 「第2ステージ（午後・一手2射）」 -> currentRound: 2
 * - 午後2回目: 「第3ステージ（午後・四矢4射）」 -> currentRound: 3
 * ※5名1編成の行射枠を「立」、2つの立（10名）を「組」として完全分離。
 *
 * 役割:
 * - PC・タブレット端末に特化し、横幅制約（max-w）を解除して画面幅いっぱい（w-full）に情報を一覧表示。
 * 1. エントリー受付期間・状態管理 (EntryPeriodConfigPanel)
 * 2. 名簿取り込み / 立ちグループ編成 (CSVImportScheduleWizard)
 * 3. 表彰・成績サマリー (AwardSummaryCard)
 * 4. 本部進行管理 / 呼出通知トリガー (MatchControlPanel) ＆ 会場サイネージ（/signage）完全連動コントロール
 *    - 投影状態ライブモニター（ステージ・行射中/控え/招集中組・テロップ有無）
 *    - 進行ステージ切替（第1/第2/第3ステージ → Firestore matches.currentRound 更新）
 *    - 緊急アナウンス（テロップ）配信・定型プリセット・ワンクリック解除（matches.signageAnnouncement 更新）
 *    - /signage 別タブ起動ボタン ＆ 投影用URLコピーボタン
 * 5. 競技記録員用 スコア入力コンソール (/admin/input 独立ページへの専用遷移セクション)
 * 6. 競射判定 / 順位確定 (TieBreakerRankPanel)
 * 7. 参加者一覧 / 進行状況管理テーブル (ParticipantDataTable)
 *    - 参加選手全データCSVエクスポート機能（UTF-8 BOM付き・Excel文字化け防止）
 * 8. データベース初期化・データリセット管理 (DataResetPanel)
 *
 * フールプルーフ設計（事故前・対人間）:
 * - 午前（第1ステージ）⇔ 午後（第2・第3ステージ）をまたぐ切替時は確認ダイアログを表示し、会場表示の誤切替を防止。
 * - テロップ配信中は常時バッジ点灯で消し忘れを防止し、ワンクリックで即時クリア可能。
 * - 競技記録員用スコア入力コンソールを /admin/input に分離し、記録スタッフが本部設定やデータリセットに誤って触れる事故を防止。
 * - 参加者データが0件（空配列）の場合はCSVエクスポートボタンを非活性化（disabled）し、空ファイルの出力を遮断。
 * - CSV出力時にダブルクォート、カンマ、改行を含む文字列をRFC 4180準拠でエスケープし、UTF-8 BOM（\uFEFF）を自動付加。
 *
 * フェイルセーフ設計（事故後・対故障）:
 * - Firestore へのサイネージ制御書き込みには setDoc(..., { merge: true }) を採用し、ドキュメント未作成時でも安全に反映。
 * - CSV生成・クリップボードコピー・Firestore更新時の例外をすべて try-catch で捕捉しUI膠着を防止。
 * - Firestore未接続時やデータ不在時は DEFAULT_TOURNAMENT_CONFIG へ安全にフォールバック。
 */

'use client';

import React, { useEffect, useState, useCallback, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import {
  collection,
  onSnapshot,
  query,
  doc,
  orderBy,
  setDoc,
  serverTimestamp,
} from 'firebase/firestore';
import { db, isFirebaseConfigured, isFirestoreAvailable } from '@/lib/firebase';
import {
  Participant,
  TournamentConfig,
  ShosaType,
  StaffRoleType,
  StandOrderIndex,
  ProgressStatus,
  RankTitleType,
  StandRoundIndex,
  CheckInStatus,
  sanitizeStandOrder,
  sanitizeStandGroup,
  calculateGroupFromStand,
} from '@/types';
import { ParticipantDataTable } from '@/components/admin/ParticipantDataTable';
import { MatchControlPanel } from '@/components/admin/MatchControlPanel';
import { CSVImportScheduleWizard } from '@/components/admin/CSVImportScheduleWizard';
import { EntryPeriodConfigPanel } from '@/components/admin/EntryPeriodConfigPanel';
import { TieBreakerRankPanel } from '@/components/admin/TieBreakerRankPanel';
import { AwardSummaryCard } from '@/components/admin/AwardSummaryCard';
import { DataResetPanel } from '@/components/admin/DataResetPanel';
import { Button } from '@/components/ui/button';
import {
  UserCog,
  ArrowRight,
  ShieldAlert,
  ArrowLeft,
  Database,
  QrCode,
  Download,
  AlertCircle,
  Target,
  ExternalLink,
  Monitor,
  Copy,
  Check,
  Megaphone,
  X,
  Sun,
  Moon,
  Radio,
  Loader2,
} from 'lucide-react';
import { AdminAuthStatusBadge } from '@/components/admin/AdminAuthStatusBadge';

const DEFAULT_TOURNAMENT_CONFIG: TournamentConfig = {
  matchId: 'match_2026_mentaiko',
  title: '第5回めんたいこ杯争奪弓道大会',
  date: '2027-01-24',
  venue: '福岡市総合体育館内 弓道場',
  totalStandGroups: 4,
};

const MAX_ANNOUNCEMENT_LENGTH = 100;
const DEFAULT_SIGNAGE_URL = 'https://5th.mentaikotrophy-hq.com/signage';

const ANNOUNCEMENT_PRESETS: Array<{ label: string; text: string }> = [
  {
    label: '昼休憩案内',
    text: '現在、昼休憩中です。午後の部は 13:00 より開始します。',
  },
  {
    label: '競技一時中断',
    text: 'ただいま競技を一時中断しています。次の案内までお待ちください。',
  },
  {
    label: '順位決定戦招集',
    text: '順位決定戦（射詰・遠近競射）を行います。対象選手は招集所へお集まりください。',
  },
];

const STAGE_OPTIONS: Array<{
  round: StandRoundIndex;
  shortLabel: string;
  subLabel: string;
  period: 'morning' | 'afternoon';
}> = [
  {
    round: 1,
    shortLabel: '第1ステージ',
    subLabel: '午前・一手(2射)',
    period: 'morning',
  },
  {
    round: 2,
    shortLabel: '第2ステージ',
    subLabel: '午後・一手(2射)',
    period: 'afternoon',
  },
  {
    round: 3,
    shortLabel: '第3ステージ',
    subLabel: '午後・四矢(4射)',
    period: 'afternoon',
  },
];

interface SignageControlState {
  currentRound: StandRoundIndex;
  currentStandGroup: number;
  callingGroup: number | null;
  announcement: string;
}

const DEFAULT_SIGNAGE_STATE: SignageControlState = {
  currentRound: 1,
  currentStandGroup: 1,
  callingGroup: null,
  announcement: '',
};

function parsePositiveInt(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 1) {
    return Math.floor(val);
  }
  if (typeof val === 'string' && val.trim() !== '') {
    const parsed = Number(val);
    if (Number.isFinite(parsed) && parsed >= 1) {
      return Math.floor(parsed);
    }
  }
  return null;
}

function sanitizeShosa(val: unknown): ShosaType {
  if (val === '襷掛け') return '襷掛け';
  return '肌脱ぎ';
}

function sanitizeRankTitle(val: unknown): RankTitleType {
  if (
    val === '称号を取得している' ||
    val === '段位は四段以上' ||
    val === '段位は三段以下'
  ) {
    return val;
  }
  return '段位は三段以下';
}

function sanitizeStaffRole(val: unknown): StaffRoleType {
  const validRoles: StaffRoleType[] = [
    '進行',
    '的前',
    '招集',
    '記録',
    'カメラマン',
    '運営',
    '無し',
  ];
  if (typeof val === 'string' && validRoles.includes(val as StaffRoleType)) {
    return val as StaffRoleType;
  }
  return '無し';
}

function sanitizeProgressStatus(val: unknown): ProgressStatus {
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

function sanitizeCheckInStatus(val: unknown): CheckInStatus {
  const validStatuses: CheckInStatus[] = ['UNCHECKED', 'CHECKED_IN', 'ABSENT'];
  if (typeof val === 'string' && validStatuses.includes(val as CheckInStatus)) {
    return val as CheckInStatus;
  }
  return 'UNCHECKED';
}

/**
 * CSVセルエスケープ処理（RFC 4180準拠）
 */
function escapeCsvField(val: unknown): string {
  if (val === null || val === undefined) return '""';
  const str = String(val);
  const escaped = str.replace(/"/g, '""');
  return `"${escaped}"`;
}

export default function AdminConsolePage() {
  const router = useRouter();
  const [tournamentConfig, setTournamentConfig] = useState<TournamentConfig>(
    DEFAULT_TOURNAMENT_CONFIG,
  );
  const [signageState, setSignageState] = useState<SignageControlState>(
    DEFAULT_SIGNAGE_STATE,
  );
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [exportError, setExportError] = useState<string | null>(null);

  // サイネージ操作用UI状態
  const [announcementInput, setAnnouncementInput] = useState<string>('');
  const [isUpdatingRound, setIsUpdatingRound] = useState<boolean>(false);
  const [isUpdatingAnnouncement, setIsUpdatingAnnouncement] =
    useState<boolean>(false);
  const [signageNotice, setSignageNotice] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [isUrlCopied, setIsUrlCopied] = useState<boolean>(false);

  useEffect(() => {
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) return;

    const matchDocRef = doc(db, 'matches', tournamentConfig.matchId);
    const unsubscribe = onSnapshot(
      matchDocRef,
      (snap) => {
        if (snap.exists()) {
          const data = snap.data() as Record<string, unknown>;
          setTournamentConfig((prev: TournamentConfig) => ({
            ...prev,
            title: typeof data.title === 'string' ? data.title : prev.title,
            totalStandGroups:
              typeof data.totalStandGroups === 'number'
                ? data.totalStandGroups
                : prev.totalStandGroups,
          }));

          const rawRound = parsePositiveInt(data.currentRound);
          const safeRound: StandRoundIndex =
            rawRound === 1 || rawRound === 2 || rawRound === 3 ? rawRound : 1;

          const resolvedAnnouncement =
            typeof data.signageAnnouncement === 'string'
              ? data.signageAnnouncement.trim()
              : typeof data.announcement === 'string'
                ? data.announcement.trim()
                : '';

          setSignageState((prev) => ({
            currentRound: safeRound,
            currentStandGroup:
              parsePositiveInt(data.currentStandGroup) ??
              prev.currentStandGroup,
            callingGroup: parsePositiveInt(data.callingGroup),
            announcement: resolvedAnnouncement,
          }));
        }
      },
      (error) => {
        console.error('【エラーログ】matchesドキュメント購読失敗:', error);
      },
    );

    return () => unsubscribe();
  }, [tournamentConfig.matchId]);

  useEffect(() => {
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) return;

    const entriesQuery = query(
      collection(db, 'entries'),
      orderBy('bibNumber', 'asc'),
    );
    const unsubscribe = onSnapshot(
      entriesQuery,
      (snapshot) => {
        if (!snapshot.empty) {
          const loaded: Participant[] = [];
          snapshot.forEach((docSnap) => {
            const raw = docSnap.data();

            const rawAssignments = raw.standAssignments || {};
            const afternoonGroup = sanitizeStandGroup(
              rawAssignments[2]?.standGroup ??
                rawAssignments[3]?.standGroup ??
                null,
            );
            const afternoonOrder = sanitizeStandOrder(
              rawAssignments[2]?.standOrder ??
                rawAssignments[3]?.standOrder ??
                null,
            );

            const safeAssignments: Record<
              StandRoundIndex,
              { standGroup: number | null; standOrder: StandOrderIndex | null }
            > = {
              1: {
                standGroup: sanitizeStandGroup(
                  rawAssignments[1]?.standGroup ?? null,
                ),
                standOrder: sanitizeStandOrder(
                  rawAssignments[1]?.standOrder ?? null,
                ),
              },
              2: {
                standGroup: afternoonGroup,
                standOrder: afternoonOrder,
              },
              3: {
                standGroup: afternoonGroup,
                standOrder: afternoonOrder,
              },
            };

            loaded.push({
              id: docSnap.id,
              bibNumber:
                typeof raw.bibNumber === 'number'
                  ? raw.bibNumber
                  : Number(raw.bibNumber) || 1,
              name: typeof raw.name === 'string' ? raw.name : '選手名未設定',
              nameKana: typeof raw.nameKana === 'string' ? raw.nameKana : '',
              organization:
                typeof raw.organization === 'string' ? raw.organization : '',
              shosa: sanitizeShosa(raw.shosa),
              rankTitle: sanitizeRankTitle(raw.rankTitle),
              staffRole: sanitizeStaffRole(raw.staffRole),
              staffDutyShift: raw.staffDutyShift || '無し',
              checkInStatus: sanitizeCheckInStatus(raw.checkInStatus),
              checkInAt:
                typeof raw.checkInAt === 'number' ? raw.checkInAt : null,
              isStaffVolunteer: Boolean(raw.isStaffVolunteer),
              needsSupport: Boolean(raw.needsSupport),
              standAssignments: safeAssignments,
              progressStatus: sanitizeProgressStatus(raw.progressStatus),
              qualificationStatus: raw.qualificationStatus || 'ACTIVE',
              stand1_arrows: Array.isArray(raw.stand1_arrows)
                ? raw.stand1_arrows
                : [],
              stand2_arrows: Array.isArray(raw.stand2_arrows)
                ? raw.stand2_arrows
                : [],
              stand3_arrows: Array.isArray(raw.stand3_arrows)
                ? raw.stand3_arrows
                : [],
              isHayaHit: Boolean(raw.isHayaHit),
              isSokuchu: Boolean(raw.isSokuchu),
              totalHits:
                typeof raw.totalHits === 'number'
                  ? raw.totalHits
                  : Number(raw.totalHits) || 0,
              totalShots:
                typeof raw.totalShots === 'number'
                  ? raw.totalShots
                  : Number(raw.totalShots) || 8,
              isPerfect: Boolean(raw.isPerfect),
              enkinRank:
                typeof raw.enkinRank === 'number' ? raw.enkinRank : null,
              finalRank:
                typeof raw.finalRank === 'number' ? raw.finalRank : null,
              representativeName:
                typeof raw.representativeName === 'string'
                  ? raw.representativeName
                  : '',
              representativeEmail:
                typeof raw.representativeEmail === 'string'
                  ? raw.representativeEmail
                  : '',
              representativePhone:
                typeof raw.representativePhone === 'string'
                  ? raw.representativePhone
                  : '',
              representativeOrganization:
                typeof raw.representativeOrganization === 'string'
                  ? raw.representativeOrganization
                  : '',
              isPaid: Boolean(raw.isPaid),
              paidAt: typeof raw.paidAt === 'number' ? raw.paidAt : null,
              notes: typeof raw.notes === 'string' ? raw.notes : '',
              qrSentStatus: raw.qrSentStatus || 'UNSENT',
              qrSentAt: typeof raw.qrSentAt === 'number' ? raw.qrSentAt : null,
              qrSentError: raw.qrSentError || null,
              agreedAt:
                typeof raw.agreedAt === 'number' ? raw.agreedAt : undefined,
              updatedAt:
                typeof raw.updatedAt === 'number' ? raw.updatedAt : undefined,
              userId: typeof raw.userId === 'string' ? raw.userId : undefined,
            });
          });
          setParticipants(loaded);
        } else {
          setParticipants([]);
        }
      },
      (error) => {
        console.error('【エラーログ】entriesコレクション購読失敗:', error);
      },
    );

    return () => unsubscribe();
  }, [tournamentConfig.matchId]);

  /**
   * /signage と同一アルゴリズムで現在の「行射中」「控え待機中」「招集中」の組番号を算出
   */
  const signageLiveSummary = useMemo(() => {
    const roundKey: StandRoundIndex =
      signageState.currentRound === 1 ? 1 : 2;
    const statusByGroup = new Map<
      number,
      { hasShooting: boolean; hasInStand: boolean; hasCalled: boolean }
    >();

    participants.forEach((p) => {
      const assign = p.standAssignments[roundKey];
      if (!assign || assign.standGroup === null || assign.standOrder === null) {
        return;
      }
      const groupNum = calculateGroupFromStand(assign.standGroup);
      const current = statusByGroup.get(groupNum) || {
        hasShooting: false,
        hasInStand: false,
        hasCalled: false,
      };
      if (p.progressStatus === 'SHOOTING') current.hasShooting = true;
      if (p.progressStatus === 'IN_STAND') current.hasInStand = true;
      if (p.progressStatus === 'CALLED') current.hasCalled = true;
      statusByGroup.set(groupNum, current);
    });

    const sortedGroups = Array.from(statusByGroup.entries()).sort(
      (a, b) => a[0] - b[0],
    );

    const shootingFromStatus =
      sortedGroups.find(([, s]) => s.hasShooting)?.[0] ??
      sortedGroups.find(([, s]) => s.hasInStand)?.[0] ??
      null;
    const shootingGroupNum =
      shootingFromStatus ?? signageState.currentStandGroup;

    const standbyFromStatus =
      sortedGroups.find(
        ([g, s]) => s.hasInStand && g !== shootingGroupNum,
      )?.[0] ?? null;
    const standbyGroupNum = standbyFromStatus ?? shootingGroupNum + 1;

    const calledFromStatus =
      sortedGroups.find(
        ([g, s]) =>
          s.hasCalled && g !== shootingGroupNum && g !== standbyGroupNum,
      )?.[0] ?? null;
    const callingGroupNum =
      calledFromStatus ??
      (signageState.callingGroup &&
      signageState.callingGroup !== shootingGroupNum &&
      signageState.callingGroup !== standbyGroupNum
        ? signageState.callingGroup
        : standbyGroupNum + 1);

    return {
      shootingGroupNum,
      standbyGroupNum,
      callingGroupNum,
    };
  }, [participants, signageState]);

  /**
   * サイネージを別タブで開く
   */
  const handleOpenSignage = useCallback(() => {
    window.open('/signage', '_blank', 'noopener,noreferrer');
  }, []);

  /**
   * 投影端末向け /signage URL をクリップボードへコピー
   */
  const handleCopySignageUrl = useCallback(async () => {
    setSignageNotice(null);
    const url =
      typeof window !== 'undefined' && window.location?.origin
        ? `${window.location.origin}/signage`
        : DEFAULT_SIGNAGE_URL;

    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        const tempInput = document.createElement('input');
        tempInput.value = url;
        document.body.appendChild(tempInput);
        tempInput.select();
        document.execCommand('copy');
        document.body.removeChild(tempInput);
      }
      setIsUrlCopied(true);
      setSignageNotice({
        type: 'success',
        message: `サイネージURL（${url}）をコピーしました。`,
      });
      window.setTimeout(() => setIsUrlCopied(false), 2500);
    } catch (err) {
      console.error('【サイネージURLコピー失敗】:', err);
      setSignageNotice({
        type: 'error',
        message: `URLの自動コピーに失敗しました。手動で ${url} を共有してください。`,
      });
    }
  }, []);

  /**
   * 進行ステージ切替（matches.currentRound を更新し /signage へ即時反映）
   */
  const handleChangeRound = useCallback(
    async (nextRound: StandRoundIndex) => {
      if (isUpdatingRound || nextRound === signageState.currentRound) return;

      const currentIsMorning = signageState.currentRound === 1;
      const nextIsMorning = nextRound === 1;
      if (currentIsMorning !== nextIsMorning) {
        const nextLabel = nextIsMorning
          ? '午前の部（第1ステージ）'
          : nextRound === 2
            ? '午後の部（第2ステージ・一手）'
            : '午後の部（第3ステージ・四矢）';
        const confirmed = window.confirm(
          `会場サイネージの表示区分を「${nextLabel}」へ切り替えます。\n立順の参照元が午前／午後で切り替わります。よろしいですか？`,
        );
        if (!confirmed) return;
      }

      if (!isFirebaseConfigured || !isFirestoreAvailable(db)) {
        setSignageNotice({
          type: 'error',
          message: 'Firebase 未接続のためステージ切替を保存できません。',
        });
        return;
      }

      setIsUpdatingRound(true);
      setSignageNotice(null);

      try {
        const matchDocRef = doc(db, 'matches', tournamentConfig.matchId);
        await setDoc(
          matchDocRef,
          {
            currentRound: nextRound,
            updatedAt: serverTimestamp(),
          },
          { merge: true },
        );

        const targetOption = STAGE_OPTIONS.find((o) => o.round === nextRound);
        setSignageNotice({
          type: 'success',
          message: `会場サイネージを「${targetOption?.shortLabel ?? `第${nextRound}ステージ`}（${targetOption?.subLabel ?? ''}）」へ切り替えました。`,
        });
      } catch (err: unknown) {
        console.error('【ステージ切替エラー】:', err);
        setSignageNotice({
          type: 'error',
          message:
            err instanceof Error
              ? `ステージ切替の保存に失敗しました: ${err.message}`
              : 'ステージ切替の保存中にエラーが発生しました。',
        });
      } finally {
        setIsUpdatingRound(false);
      }
    },
    [isUpdatingRound, signageState.currentRound, tournamentConfig.matchId],
  );

  /**
   * 緊急アナウンス（テロップ）配信
   */
  const handlePublishAnnouncement = useCallback(async () => {
    if (isUpdatingAnnouncement) return;
    const trimmed = announcementInput.trim();
    if (!trimmed) {
      setSignageNotice({
        type: 'error',
        message: '配信するアナウンス本文を入力してください。',
      });
      return;
    }
    if (trimmed.length > MAX_ANNOUNCEMENT_LENGTH) {
      setSignageNotice({
        type: 'error',
        message: `アナウンスは ${MAX_ANNOUNCEMENT_LENGTH} 文字以内で入力してください。`,
      });
      return;
    }
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) {
      setSignageNotice({
        type: 'error',
        message: 'Firebase 未接続のためアナウンスを配信できません。',
      });
      return;
    }

    setIsUpdatingAnnouncement(true);
    setSignageNotice(null);

    try {
      const matchDocRef = doc(db, 'matches', tournamentConfig.matchId);
      await setDoc(
        matchDocRef,
        {
          signageAnnouncement: trimmed,
          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );

      setSignageNotice({
        type: 'success',
        message: '会場サイネージへ緊急アナウンスを配信しました。',
      });
    } catch (err: unknown) {
      console.error('【サイネージアナウンス配信エラー】:', err);
      setSignageNotice({
        type: 'error',
        message:
          err instanceof Error
            ? `アナウンス配信に失敗しました: ${err.message}`
            : 'アナウンス配信中にエラーが発生しました。',
      });
    } finally {
      setIsUpdatingAnnouncement(false);
    }
  }, [
    isUpdatingAnnouncement,
    announcementInput,
    tournamentConfig.matchId,
  ]);

  /**
   * 緊急アナウンス（テロップ）クリア
   */
  const handleClearAnnouncement = useCallback(async () => {
    if (isUpdatingAnnouncement) return;
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) {
      setSignageNotice({
        type: 'error',
        message: 'Firebase 未接続のためアナウンスを解除できません。',
      });
      return;
    }

    setIsUpdatingAnnouncement(true);
    setSignageNotice(null);

    try {
      const matchDocRef = doc(db, 'matches', tournamentConfig.matchId);
      await setDoc(
        matchDocRef,
        {
          signageAnnouncement: '',
          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );

      setAnnouncementInput('');
      setSignageNotice({
        type: 'success',
        message: '会場サイネージのアナウンス表示をクリアしました。',
      });
    } catch (err: unknown) {
      console.error('【サイネージアナウンス解除エラー】:', err);
      setSignageNotice({
        type: 'error',
        message:
          err instanceof Error
            ? `アナウンス解除に失敗しました: ${err.message}`
            : 'アナウンス解除中にエラーが発生しました。',
      });
    } finally {
      setIsUpdatingAnnouncement(false);
    }
  }, [isUpdatingAnnouncement, tournamentConfig.matchId]);

  /**
   * 【CSVエクスポートハンドラー】
   * UTF-8 BOM付きCSVファイルを生成しブラウザ経由でダウンロード。
   * 回次表記を「第1ステージ」「第2ステージ」「第3ステージ」へ更新。
   */
  const handleExportCsv = useCallback(() => {
    setExportError(null);

    if (participants.length === 0) {
      setExportError('出力対象の参加選手データが存在しません。');
      return;
    }

    try {
      const headers = [
        'ゼッケン番号',
        '選手氏名',
        'ふりがな',
        '所属',
        '所作',
        '称号段位',
        '役員役割',
        '役員シフト',
        '第1ステージ(午前一手)立番号',
        '第1ステージ(午前一手)射位',
        '第2ステージ(午後一手)立番号',
        '第2ステージ(午後一手)射位',
        '第3ステージ(午後四矢)立番号',
        '第3ステージ(午後四矢)射位',
        '受付状態',
        '受付日時',
        '参加資格',
        '進行状態',
        '合計的中数',
        '甲矢的中',
        '入金状態',
        '入金確認日',
        'QR送信状態',
        'QR送信日時',
        '申込代表者氏名',
        '申込代表者メール',
        '申込代表者電話',
        '申込代表者所属',
        '所作支援希望',
        '役員協力希望',
        '備考',
        'エントリーID',
      ];

      const rows = participants.map((p) => {
        const s1 = p.standAssignments[1];
        const s2 = p.standAssignments[2];
        const s3 = p.standAssignments[3];

        return [
          escapeCsvField(p.bibNumber),
          escapeCsvField(p.name),
          escapeCsvField(p.nameKana),
          escapeCsvField(p.organization),
          escapeCsvField(p.shosa),
          escapeCsvField(p.rankTitle),
          escapeCsvField(p.staffRole),
          escapeCsvField(p.staffDutyShift),
          escapeCsvField(s1?.standGroup ?? ''),
          escapeCsvField(s1?.standOrder ?? ''),
          escapeCsvField(s2?.standGroup ?? ''),
          escapeCsvField(s2?.standOrder ?? ''),
          escapeCsvField(s3?.standGroup ?? ''),
          escapeCsvField(s3?.standOrder ?? ''),
          escapeCsvField(
            p.checkInStatus === 'CHECKED_IN'
              ? '受付済'
              : p.checkInStatus === 'ABSENT'
                ? '棄権'
                : '未受付',
          ),
          escapeCsvField(
            p.checkInAt ? new Date(p.checkInAt).toLocaleString('ja-JP') : '',
          ),
          escapeCsvField(p.qualificationStatus),
          escapeCsvField(p.progressStatus),
          escapeCsvField(p.totalHits),
          escapeCsvField(p.isHayaHit ? '的中' : '-'),
          escapeCsvField(p.isPaid ? '入金済' : '未納'),
          escapeCsvField(
            p.paidAt ? new Date(p.paidAt).toLocaleDateString('ja-JP') : '',
          ),
          escapeCsvField(
            p.qrSentStatus === 'SENT'
              ? '送信済'
              : p.qrSentStatus === 'FAILED'
                ? '送信失敗'
                : '未送信',
          ),
          escapeCsvField(
            p.qrSentAt ? new Date(p.qrSentAt).toLocaleString('ja-JP') : '',
          ),
          escapeCsvField(p.representativeName),
          escapeCsvField(p.representativeEmail),
          escapeCsvField(p.representativePhone),
          escapeCsvField(p.representativeOrganization),
          escapeCsvField(p.needsSupport ? '希望する' : '無し'),
          escapeCsvField(p.isStaffVolunteer ? '協力可能' : '無し'),
          escapeCsvField(p.notes),
          escapeCsvField(p.id),
        ].join(',');
      });

      const csvContent = '\uFEFF' + [headers.join(','), ...rows].join('\r\n');
      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);

      const now = new Date();
      const dateStr = now.toISOString().slice(0, 10).replace(/-/g, '');
      const timeStr = now.toTimeString().slice(0, 8).replace(/:/g, '');
      const filename = `participants_${tournamentConfig.matchId}_${dateStr}_${timeStr}.csv`;

      const downloadLink = document.createElement('a');
      downloadLink.href = url;
      downloadLink.setAttribute('download', filename);
      document.body.appendChild(downloadLink);
      downloadLink.click();
      document.body.removeChild(downloadLink);

      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err: unknown) {
      console.error('【CSVエクスポート例外】:', err);
      setExportError(
        err instanceof Error
          ? `CSV出力に失敗しました: ${err.message}`
          : 'CSV出力処理中に予期せぬエラーが発生しました。',
      );
    }
  }, [participants, tournamentConfig.matchId]);

  const checkedInCount = participants.filter(
    (p) => p.checkInStatus === 'CHECKED_IN',
  ).length;

  const activeStageMeta =
    STAGE_OPTIONS.find((s) => s.round === signageState.currentRound) ??
    STAGE_OPTIONS[0];

  return (
    <div className="w-full min-h-screen bg-[#F8FAFC] text-slate-900 p-4 sm:p-6 lg:p-8 space-y-6">
      <header className="w-full bg-white border border-slate-200/80 rounded-2xl p-6 shadow-sm flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-bold bg-slate-900 text-white px-3 py-1 rounded-full flex items-center gap-1 shadow-2xs">
              <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />{' '}
              本部運営管理コンソール
            </span>
            <span className="text-xs font-semibold text-slate-600 bg-slate-100 px-2.5 py-0.5 rounded-md">
              全8射的中制（個人戦・全3ステージ制）
            </span>
            <AdminAuthStatusBadge />
          </div>
          <h1 className="text-xl md:text-2xl font-black text-slate-900 pt-1">
            {tournamentConfig.title}
          </h1>
          <p className="text-xs text-slate-500 font-medium">
            第1ステージ(午前・一手2射) / 第2ステージ(午後・一手2射) /
            第3ステージ(午後・四矢4射) 計8射・優勝決定射詰 / 2位以降遠近競射
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => router.push('/')}
            className="text-xs h-9 bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-bold"
          >
            <ArrowLeft className="w-3.5 h-3.5 mr-1" />
            選手用ポータル
          </Button>

          <Button
            type="button"
            onClick={handleOpenSignage}
            className="bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs h-9 px-3.5 rounded-xl shadow-xs"
            title="会場大型モニター用サイネージ（/signage）を別タブで開きます"
          >
            <Monitor className="w-3.5 h-3.5 mr-1 text-amber-300" />
            会場サイネージ
            <ExternalLink className="w-3 h-3 ml-1" />
          </Button>

          <Button
            type="button"
            onClick={() => router.push('/admin/input')}
            className="bg-amber-500 hover:bg-amber-600 text-slate-950 font-black text-xs h-9 px-3.5 rounded-xl shadow-xs"
          >
            <Target className="w-3.5 h-3.5 mr-1 text-slate-950" />
            スコア入力 (/admin/input)
            <ArrowRight className="w-3 h-3 ml-1" />
          </Button>

          <Button
            type="button"
            onClick={() => router.push('/admin/check')}
            className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs h-9 px-3.5 rounded-xl shadow-xs"
          >
            <QrCode className="w-3.5 h-3.5 mr-1 text-white" />
            入金・立順・QR管理
            <ArrowRight className="w-3 h-3 ml-1" />
          </Button>

          <Button
            type="button"
            onClick={() => router.push('/admin/participants')}
            className="bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs h-9 px-3.5 rounded-xl shadow-xs"
          >
            <UserCog className="w-3.5 h-3.5 mr-1 text-amber-400" />
            選手・役員編成
            <ArrowRight className="w-3 h-3 ml-1" />
          </Button>
        </div>
      </header>

      {/* CSV出力エラー通知バナー */}
      {exportError && (
        <div className="w-full p-4 bg-red-50 border border-red-200 rounded-xl text-red-800 text-xs font-bold flex items-center gap-2 shadow-2xs">
          <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
          <span>{exportError}</span>
        </div>
      )}

      <section className="w-full flex flex-col gap-2 bg-white p-6 border border-slate-200/80 rounded-2xl shadow-sm">
        <h2 className="text-xs font-bold text-slate-800 uppercase tracking-wider">
          1. エントリー受付期間・状態管理
        </h2>
        <EntryPeriodConfigPanel matchId={tournamentConfig.matchId} />
      </section>

      <section className="w-full flex flex-col gap-2 bg-white p-6 border border-slate-200/80 rounded-2xl shadow-sm">
        <h2 className="text-xs font-bold text-slate-800 uppercase tracking-wider">
          2. 名簿取り込み / 立ちグループ編成 (CSV/Wizard)
        </h2>
        <CSVImportScheduleWizard />
      </section>

      <section className="w-full flex flex-col gap-2 bg-white p-6 border border-slate-200/80 rounded-2xl shadow-sm">
        <h2 className="text-xs font-bold text-slate-800 uppercase tracking-wider">
          3. 表彰・成績サマリー
        </h2>
        <AwardSummaryCard participants={participants} />
      </section>

      {/* 4. 本部進行管理 / 呼出通知トリガー ＆ 会場サイネージ完全連動パネル */}
      <section className="w-full flex flex-col gap-4 bg-white p-6 border border-slate-200/80 rounded-2xl shadow-sm">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <h2 className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
            <Radio className="w-4 h-4 text-indigo-600" />
            4. 本部進行管理 / 呼出通知トリガー (FCM ＆ 会場サイネージ連動)
          </h2>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleCopySignageUrl}
              className="text-[11px] h-8 border-slate-300 text-slate-700 bg-white hover:bg-slate-50 font-bold"
            >
              {isUrlCopied ? (
                <>
                  <Check className="w-3.5 h-3.5 mr-1 text-emerald-600" />
                  コピー済
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5 mr-1 text-slate-500" />
                  投影URLコピー
                </>
              )}
            </Button>

            <Button
              type="button"
              size="sm"
              onClick={handleOpenSignage}
              className="text-[11px] h-8 bg-indigo-600 hover:bg-indigo-700 text-white font-bold"
            >
              <Monitor className="w-3.5 h-3.5 mr-1 text-amber-300" />
              サイネージを別タブで開く
              <ExternalLink className="w-3 h-3 ml-1" />
            </Button>
          </div>
        </div>

        {/* 会場サイネージ連携コントロールボックス */}
        <div className="w-full bg-slate-900 text-white rounded-xl p-4 sm:p-5 space-y-4 border border-slate-800">
          {/* 投影状態ライブモニター（サマリー帯） */}
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-800">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="inline-flex items-center gap-1 bg-amber-400 text-slate-950 font-black px-2.5 py-0.5 rounded-full">
                <Monitor className="w-3 h-3" />
                サイネージ投影中
              </span>
              <span className="inline-flex items-center gap-1 bg-slate-800 border border-slate-700 text-slate-100 font-bold px-2.5 py-0.5 rounded-md">
                {activeStageMeta.period === 'morning' ? (
                  <Sun className="w-3.5 h-3.5 text-amber-400" />
                ) : (
                  <Moon className="w-3.5 h-3.5 text-sky-400" />
                )}
                {activeStageMeta.shortLabel}（{activeStageMeta.subLabel}）
              </span>
              <span className="font-mono text-emerald-300 bg-emerald-950/70 border border-emerald-800 px-2 py-0.5 rounded-md font-bold">
                行射中: 第{signageLiveSummary.shootingGroupNum}組
              </span>
              <span className="font-mono text-sky-300 bg-sky-950/70 border border-sky-800 px-2 py-0.5 rounded-md font-bold">
                控え: 第{signageLiveSummary.standbyGroupNum}組
              </span>
              <span className="font-mono text-amber-300 bg-amber-950/70 border border-amber-800 px-2 py-0.5 rounded-md font-bold">
                招集中: 第{signageLiveSummary.callingGroupNum}組
              </span>
            </div>

            {signageState.announcement ? (
              <span className="inline-flex items-center gap-1.5 text-[11px] font-black bg-amber-400/20 text-amber-300 border border-amber-400/60 px-2.5 py-1 rounded-full animate-pulse">
                <Megaphone className="w-3.5 h-3.5" />
                テロップ配信中
              </span>
            ) : (
              <span className="text-[11px] font-semibold text-slate-400">
                テロップ: なし
              </span>
            )}
          </div>

          {/* 1. 進行ステージ切替（午前・午後 currentRound 切替） */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-bold text-slate-200">
                進行ステージ切替（サイネージの午前・午後表示を即時切替）
              </p>
              {isUpdatingRound && (
                <span className="inline-flex items-center gap-1 text-[11px] text-amber-300 font-bold">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  反映中...
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {STAGE_OPTIONS.map((opt) => {
                const isActive = signageState.currentRound === opt.round;
                return (
                  <button
                    key={opt.round}
                    type="button"
                    disabled={isUpdatingRound}
                    onClick={() => void handleChangeRound(opt.round)}
                    className={`px-3.5 py-2.5 rounded-lg border text-left transition-all flex items-center justify-between gap-2 disabled:opacity-50 ${
                      isActive
                        ? opt.period === 'morning'
                          ? 'bg-amber-400 border-amber-300 text-slate-950 shadow-sm'
                          : 'bg-sky-400 border-sky-300 text-slate-950 shadow-sm'
                        : 'bg-slate-950/70 border-slate-700 text-slate-300 hover:bg-slate-800 hover:text-white'
                    }`}
                  >
                    <div>
                      <div className="text-xs font-black flex items-center gap-1.5">
                        {opt.period === 'morning' ? (
                          <Sun className="w-3.5 h-3.5 shrink-0" />
                        ) : (
                          <Moon className="w-3.5 h-3.5 shrink-0" />
                        )}
                        <span>{opt.shortLabel}</span>
                      </div>
                      <div
                        className={`text-[11px] font-semibold mt-0.5 ${
                          isActive ? 'text-slate-900' : 'text-slate-400'
                        }`}
                      >
                        {opt.subLabel}
                      </div>
                    </div>
                    {isActive && (
                      <span className="text-[10px] font-black bg-slate-950 text-white px-2 py-0.5 rounded-full shrink-0">
                        投影中
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 2. 緊急アナウンス（テロップ）配信・解除 */}
          <div className="space-y-2.5 pt-3 border-t border-slate-800">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-bold text-slate-200 flex items-center gap-1.5">
                <Megaphone className="w-3.5 h-3.5 text-amber-400" />
                サイネージ緊急アナウンス（テロップ配信）
              </p>
              <span className="text-[11px] font-mono text-slate-400">
                {announcementInput.length} / {MAX_ANNOUNCEMENT_LENGTH} 文字
              </span>
            </div>

            {signageState.announcement && (
              <div className="bg-amber-500/15 border border-amber-400/60 rounded-lg px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <div className="text-amber-200 font-bold break-words">
                  <span className="text-[10px] font-black bg-amber-400 text-slate-950 px-1.5 py-0.5 rounded mr-2">
                    現在表示中
                  </span>
                  {signageState.announcement}
                </div>
                <Button
                  type="button"
                  size="sm"
                  disabled={isUpdatingAnnouncement}
                  onClick={() => void handleClearAnnouncement()}
                  className="h-7 px-2.5 text-[11px] bg-red-600 hover:bg-red-700 text-white font-bold shrink-0"
                >
                  <X className="w-3.5 h-3.5 mr-1" />
                  表示をクリア
                </Button>
              </div>
            )}

            {/* 定型プリセット */}
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-slate-400 font-semibold mr-1">
                定型文:
              </span>
              {ANNOUNCEMENT_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  disabled={isUpdatingAnnouncement}
                  onClick={() => {
                    setAnnouncementInput(preset.text);
                    setSignageNotice(null);
                  }}
                  className="text-[11px] font-bold bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 px-2.5 py-1 rounded-md transition-colors disabled:opacity-50"
                >
                  {preset.label}
                </button>
              ))}
            </div>

            {/* 自由入力＋配信・解除ボタン */}
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                maxLength={MAX_ANNOUNCEMENT_LENGTH}
                value={announcementInput}
                disabled={isUpdatingAnnouncement}
                onChange={(e) => {
                  setAnnouncementInput(e.target.value);
                  if (signageNotice) setSignageNotice(null);
                }}
                placeholder="例: 現在、昼休憩中です。午後の部は 13:00 より開始します。"
                className="flex-1 bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-amber-400 disabled:opacity-50"
              />
              <div className="flex items-center gap-2 shrink-0">
                <Button
                  type="button"
                  disabled={
                    isUpdatingAnnouncement ||
                    announcementInput.trim().length === 0
                  }
                  onClick={() => void handlePublishAnnouncement()}
                  className="h-9 px-4 bg-amber-400 hover:bg-amber-500 text-slate-950 font-black text-xs disabled:opacity-40"
                >
                  {isUpdatingAnnouncement ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" />
                  ) : (
                    <Megaphone className="w-3.5 h-3.5 mr-1" />
                  )}
                  サイネージへ配信
                </Button>

                <Button
                  type="button"
                  variant="outline"
                  disabled={
                    isUpdatingAnnouncement ||
                    (!signageState.announcement &&
                      announcementInput.trim().length === 0)
                  }
                  onClick={() => void handleClearAnnouncement()}
                  className="h-9 px-3 bg-slate-800 hover:bg-slate-700 border-slate-600 text-slate-100 font-bold text-xs disabled:opacity-40"
                >
                  <X className="w-3.5 h-3.5 mr-1" />
                  解除
                </Button>
              </div>
            </div>
          </div>

          {/* 操作フィードバック */}
          {signageNotice && (
            <div
              className={`rounded-lg px-3 py-2 text-xs font-bold flex items-center gap-1.5 ${
                signageNotice.type === 'success'
                  ? 'bg-emerald-950/80 border border-emerald-700 text-emerald-300'
                  : 'bg-red-950/80 border border-red-700 text-red-300'
              }`}
            >
              {signageNotice.type === 'success' ? (
                <Check className="w-4 h-4 shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0" />
              )}
              <span>{signageNotice.message}</span>
            </div>
          )}
        </div>

        {/* 既存の本部進行管理 / FCM呼出通知パネル */}
        <MatchControlPanel matchId={tournamentConfig.matchId} />
      </section>

      {/* 5. 競技記録員用 スコア入力コンソール（/admin/input 独立ページへの専用誘導セクション） */}
      <section className="w-full flex flex-col gap-3 bg-white p-6 border-2 border-amber-400/90 rounded-2xl shadow-sm">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <Target className="w-4 h-4 text-amber-500" />
              <h2 className="text-xs font-bold text-slate-800 uppercase tracking-wider">
                5. 競技記録員用 スコア入力コンソール (ステージ別成績入力)
              </h2>
              <span className="text-[10px] font-black bg-slate-900 text-amber-400 px-2.5 py-0.5 rounded-full">
                専用URL: /admin/input
              </span>
              <span className="text-[11px] font-mono font-bold text-emerald-800 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-md">
                現在受付済: {checkedInCount} 名
              </span>
            </div>
            <p className="text-xs text-slate-600 font-medium leading-relaxed">
              記録スタッフの誤操作防止とタブレット操作性向上のため、スコア入力コンソールは専用ページ（
              <code className="font-mono font-bold text-slate-900 bg-slate-100 px-1.5 py-0.5 rounded">
                /admin/input
              </code>
              ）として独立しています。第1ステージ(午前・一手) /
              第2ステージ(午後・一手) /
              第3ステージ(午後・四矢)の成績入力は以下のボタンから開いてください。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <Button
              type="button"
              onClick={() => router.push('/admin/input')}
              className="w-full sm:w-auto h-11 px-5 bg-amber-500 hover:bg-amber-600 text-slate-950 font-black text-xs sm:text-sm rounded-xl shadow-xs flex items-center justify-center gap-2"
            >
              <Target className="w-4 h-4 shrink-0" />
              <span>競技記録員用 スコア入力コンソールを開く</span>
              <ArrowRight className="w-4 h-4 shrink-0" />
            </Button>

            <Button
              type="button"
              variant="outline"
              onClick={() => window.open('/admin/input', '_blank')}
              className="w-full sm:w-auto h-11 px-4 bg-white hover:bg-slate-50 border-slate-300 text-slate-800 font-bold text-xs rounded-xl flex items-center justify-center gap-1.5"
              title="別タブ（競技記録員用 スコア入力コンソール | ５め杯）で開きます"
            >
              <ExternalLink className="w-3.5 h-3.5 text-slate-600" />
              <span>別タブで開く</span>
            </Button>
          </div>
        </div>
      </section>

      <section className="w-full flex flex-col gap-2 bg-white p-6 border border-slate-200/80 rounded-2xl shadow-sm">
        <h2 className="text-xs font-bold text-slate-800 uppercase tracking-wider">
          6. 競射判定 / 順位確定 (射詰・遠近)
        </h2>
        <TieBreakerRankPanel matchId={tournamentConfig.matchId} />
      </section>

      <section className="w-full flex flex-col gap-2 bg-white p-6 border border-slate-200/80 rounded-2xl shadow-sm">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-2">
          <h2 className="text-xs font-bold text-slate-800 uppercase tracking-wider">
            7. 参加者一覧 / 進行状況管理テーブル
          </h2>
          <div className="flex items-center gap-2">
            {/* 参加選手全データCSV出力ボタン */}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={participants.length === 0}
              onClick={handleExportCsv}
              className="text-[11px] h-7 border-slate-300 text-slate-700 bg-white hover:bg-slate-50 font-bold shadow-2xs disabled:opacity-40"
              title={
                participants.length === 0
                  ? '出力対象の選手データがありません'
                  : `登録済み全選手（${participants.length}名）のデータをCSV出力`
              }
            >
              <Download className="w-3 h-3 mr-1 text-slate-600" />
              選手CSV出力 ({participants.length}件)
            </Button>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => router.push('/admin/check')}
              className="text-[11px] h-7 border-emerald-300 text-emerald-800 bg-emerald-50 hover:bg-emerald-100 font-bold"
            >
              <QrCode className="w-3 h-3 mr-1 text-emerald-600" />
              入金確認・立順・QR発行専用ページへ
            </Button>
          </div>
        </div>
        <ParticipantDataTable participants={participants} />
      </section>

      <section className="w-full flex flex-col gap-2 bg-white p-6 border border-red-200 rounded-2xl shadow-sm">
        <h2 className="text-xs font-bold text-red-600 uppercase tracking-wider flex items-center gap-1.5">
          <Database className="w-3.5 h-3.5 text-red-600" />
          8. データベース初期化・データリセット管理
        </h2>
        <DataResetPanel />
      </section>
    </div>
  );
}
