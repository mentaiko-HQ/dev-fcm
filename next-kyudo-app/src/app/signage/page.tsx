/**
 * 【会場大型モニター・プロジェクター投影用 リアルタイム進行＆成績速報サイネージ（MatchControlPanel完全整合・交互表示/招集優先割り込み対応版）】
 * /signage パスに対応するページコンポーネント。
 *
 * 役割:
 * 1. Firestore の matches（進行設定・招集状態・遠隔サイネージ設定）および entries（全エントリー選手・的中成績）をリアルタイム購読。
 * 2. MatchControlPanel の順送り招集ロジック（N＝招集中、N-1/N-2＝控え待機中［最大2組］、N-3＝行射中、N-4以下＝行射終了）に完全一致表示。
 * 3. 一定時間ごとに「進行・招集画面」と「表彰・成績サマリー画面（上位1〜3位ハイライト＋4〜10位一覧＋皆中者サマリー）」を自動交互表示。
 * 4. 成績画面の表示中に本部から新規招集が発報された場合、即座に呼び出し画面へ強制切替し一定時間優先固定。
 * 5. 立番号から calculateGroupFromStand() で組番号（2立＝1組）を自動算出し、本部コンソール・QRカードと完全整合。
 * 6. 本部からの緊急アナウンス（signageAnnouncement）、全画面表示、Wake Lock による画面消灯抑止に対応。
 *
 * フールプルーフ設計:
 * - 終盤進行送り中（activeCallGroup が実組数を超えた場合）や出場対象0名の空組通過中は、
 *   「招集中」カードへ存在しない組番号や空組を表示せず、待機／招集完了メッセージへ自動切替。
 * - 「控え待機中」「行射中」「後続の予定組」および成績ランキングは有効出場選手（棄権・辞退以外）のみを対象とする。
 * - 個人情報（メール・電話番号・担当者名・入金情報）は画面へ一切描画しない。
 * - activeCallGroup が null（未招集・全招集解除時）または activeCallRound !== currentRound の場合は、
 *   3カードをすべてクリア表示し、下段に第1組からの予定組を表示。
 * - 立順未設定（null）の選手や不正値を sanitizeStandGroup / sanitizeStandOrder で安全に除外。
 *
 * フェイルセーフ設計:
 * - Firestore 未接続・通信断・ドキュメント不在時でもクラッシュせず、接続ステータス警告を表示して自動復帰を待機。
 * - 遠隔サイネージ設定フィールド（signageMode 等）が未定義・不正値でもデフォルト値へ安全にフォールバック。
 * - Wake Lock API や Fullscreen API 非対応ブラウザでも例外を捕捉し通常表示を継続。
 */

'use client';

import React, { useEffect, useState, useMemo, useCallback, useRef } from 'react';
import {
  collection,
  doc,
  onSnapshot,
  orderBy,
  query,
} from 'firebase/firestore';
import { db, isFirebaseConfigured, isFirestoreAvailable } from '@/lib/firebase';
import {
  StandRoundIndex,
  StandOrderIndex,
  sanitizeStandGroup,
  sanitizeStandOrder,
  calculateGroupFromStand,
  calculateTotalStands,
} from '@/types';
import {
  Monitor,
  Maximize2,
  Minimize2,
  BellRing,
  Users,
  Clock,
  Wifi,
  WifiOff,
  Sun,
  Moon,
  AlertTriangle,
  Target,
  Trophy,
  Award,
  Sparkles,
  Lock,
  ArrowLeftRight,
} from 'lucide-react';

type SignageCheckInStatus = 'UNCHECKED' | 'CHECKED_IN' | 'ABSENT';
type SignageDisplayMode = 'AUTO' | 'CALL_ONLY' | 'RESULTS_ONLY';
type SignageSlideType = 'CALL' | 'RESULTS';

interface SignageParticipant {
  id: string;
  bibNumber: number;
  name: string;
  organization: string;
  checkInStatus: SignageCheckInStatus;
  qualificationStatus: string;
  standAssignments: Record<
    StandRoundIndex,
    { standGroup: number | null; standOrder: StandOrderIndex | null }
  >;
  stand1_arrows: unknown[];
  stand2_arrows: unknown[];
  stand3_arrows: unknown[];
  totalHits: number;
  totalShots: number;
  isPerfect: boolean;
  isSokuchu: boolean;
  isHayaHit: boolean;
  enkinRank: number | null;
  finalRank: number | null;
}

interface SignageMatchState {
  matchId: string;
  title: string;
  currentRound: StandRoundIndex;
  activeCallRound: StandRoundIndex | null;
  activeCallGroup: number | null;
  lastCalledAt: number | null;
  hasShootingField: boolean;
  shootingStandGroup: number | null;
  hasStandbyField: boolean;
  standbyStandGroups: number[];
  status: string;
  announcement: string;
  signageMode: SignageDisplayMode;
  signageCallDurationSec: number;
  signageResultsDurationSec: number;
  signageCallPrioritySec: number;
}

interface StandSlotGroup {
  standNumber: number;
  players: Array<{
    order: StandOrderIndex;
    participant: SignageParticipant;
  }>;
}

interface GroupBlock {
  groupNumber: number;
  stands: StandSlotGroup[];
  totalPlayers: number;
  activePlayerCount: number;
}

const MATCH_ID = 'match_2026_mentaiko';
const DEFAULT_CALL_DURATION_SEC = 15;
const DEFAULT_RESULTS_DURATION_SEC = 12;
const DEFAULT_CALL_PRIORITY_SEC = 30;
const ROTATION_TICK_MS = 200;
const MAX_RANKING_ROWS = 10;

const ORDER_LABELS: Record<StandOrderIndex, string> = {
  1: '大前',
  2: '二的',
  3: '中',
  4: '落前',
  5: '落',
};

const DEFAULT_MATCH_STATE: SignageMatchState = {
  matchId: MATCH_ID,
  title: '第5回めんたいこ杯争奪弓道大会',
  currentRound: 1,
  activeCallRound: null,
  activeCallGroup: null,
  lastCalledAt: null,
  hasShootingField: false,
  shootingStandGroup: null,
  hasStandbyField: false,
  standbyStandGroups: [],
  status: '進行中',
  announcement: '',
  signageMode: 'AUTO',
  signageCallDurationSec: DEFAULT_CALL_DURATION_SEC,
  signageResultsDurationSec: DEFAULT_RESULTS_DURATION_SEC,
  signageCallPrioritySec: DEFAULT_CALL_PRIORITY_SEC,
};

function sanitizeCheckInStatus(val: unknown): SignageCheckInStatus {
  if (val === 'CHECKED_IN' || val === 'ABSENT') return val;
  return 'UNCHECKED';
}

function sanitizeSignageMode(val: unknown): SignageDisplayMode {
  if (val === 'CALL_ONLY' || val === 'RESULTS_ONLY' || val === 'AUTO') {
    return val;
  }
  return 'AUTO';
}

function clampDurationSeconds(val: unknown, fallback: number): number {
  const num =
    typeof val === 'number'
      ? val
      : typeof val === 'string' && val.trim() !== ''
        ? Number(val)
        : Number.NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(5, Math.min(300, Math.floor(num)));
}

function isParticipantActive(p: SignageParticipant): boolean {
  return (
    p.checkInStatus !== 'ABSENT' && p.qualificationStatus !== 'WITHDRAWN'
  );
}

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

function parseNonNegativeNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
    return val;
  }
  if (typeof val === 'string' && val.trim() !== '') {
    const parsed = Number(val);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return null;
}

function parsePositiveIntArray(val: unknown): number[] {
  if (!Array.isArray(val)) return [];
  const parsed = val
    .map((item) => parsePositiveInt(item))
    .filter((num): num is number => num !== null);
  return Array.from(new Set(parsed)).sort((a, b) => a - b);
}

function isArrowHit(val: unknown): boolean {
  return (
    val === true ||
    val === 1 ||
    val === '1' ||
    val === 'O' ||
    val === 'o' ||
    val === '○' ||
    val === '◯' ||
    val === 'HIT'
  );
}

function isArrowMiss(val: unknown): boolean {
  return (
    val === false ||
    val === 0 ||
    val === '0' ||
    val === 'X' ||
    val === 'x' ||
    val === '×' ||
    val === 'MISS'
  );
}

function isArrowRecorded(val: unknown): boolean {
  return isArrowHit(val) || isArrowMiss(val);
}

function countHitsInArrows(arrows: unknown[]): number {
  return arrows.reduce<number>(
    (acc, cur) => (isArrowHit(cur) ? acc + 1 : acc),
    0,
  );
}

function formatArrows(arrows: unknown[], expectedLength: number): string {
  const symbols: string[] = [];
  for (let i = 0; i < expectedLength; i += 1) {
    const val = arrows[i];
    if (isArrowHit(val)) {
      symbols.push('○');
    } else if (isArrowMiss(val)) {
      symbols.push('×');
    } else {
      symbols.push('・');
    }
  }
  return symbols.join('');
}

function formatClockTime(date: Date): string {
  return new Intl.DateTimeFormat('ja-JP', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

function getStageHeading(round: StandRoundIndex): string {
  switch (round) {
    case 1:
      return '第1ステージ（午前・一手 2射）';
    case 2:
      return '第2ステージ（午後・一手 2射）';
    case 3:
      return '第3ステージ（午後・四矢 4射）';
    default:
      return '第1ステージ（午前・一手 2射）';
  }
}

export default function SignagePage() {
  const isDbReady = isFirebaseConfigured && isFirestoreAvailable(db);

  const [matchState, setMatchState] =
    useState<SignageMatchState>(DEFAULT_MATCH_STATE);
  const [participants, setParticipants] = useState<SignageParticipant[]>([]);
  const [isConnected, setIsConnected] = useState<boolean>(() => isDbReady);
  const [errorMessage, setErrorMessage] = useState<string>(() =>
    !isDbReady ? 'Firebase データベース設定が未構成です。' : '',
  );
  const [clockText, setClockText] = useState<string>('--:--:--');
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);

  // 交互表示・招集割り込み制御用ステート
  const [activeSlide, setActiveSlide] = useState<SignageSlideType>('CALL');
  const [progressPercent, setProgressPercent] = useState<number>(0);
  const [priorityRemainingSec, setPriorityRemainingSec] = useState<number>(0);

  const slideStartedAtRef = useRef<number>(0);
  const priorityUntilRef = useRef<number>(0);
  const prevCallSignalRef = useRef<string | null>(null);

  // 現在時刻のリアルタイム更新（SSRハイドレーション不一致防止のためクライアントEffect内で更新）
  useEffect(() => {
    const updateClock = () => setClockText(formatClockTime(new Date()));
    const initTimer = window.setTimeout(updateClock, 0);
    const intervalId = window.setInterval(updateClock, 1000);
    return () => {
      window.clearTimeout(initTimer);
      window.clearInterval(intervalId);
    };
  }, []);

  // 全画面状態の監視
  useEffect(() => {
    const handleFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFsChange);
    };
  }, []);

  // Screen Wake Lock API による投影中の画面スリープ抑止（非対応環境は無害にスキップ）
  useEffect(() => {
    let sentinel: WakeLockSentinel | null = null;
    let isActive = true;

    const requestWakeLock = async () => {
      try {
        if (!isActive || typeof navigator === 'undefined') return;
        if ('wakeLock' in navigator && navigator.wakeLock) {
          const acquired = await navigator.wakeLock.request('screen');
          if (!isActive) {
            void acquired.release().catch(() => {});
            return;
          }
          sentinel = acquired;
        }
      } catch {
        // 権限未許可や非対応ブラウザでは何もしない
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void requestWakeLock();
      }
    };

    void requestWakeLock();
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      isActive = false;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (sentinel && !sentinel.released) {
        void sentinel.release().catch(() => {});
      }
    };
  }, []);

  // matches ドキュメントのリアルタイム購読（MatchControlPanel と同一フィールド体系＋遠隔サイネージ設定）
  useEffect(() => {
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) return;

    const matchDocRef = doc(db, 'matches', MATCH_ID);
    const unsubscribe = onSnapshot(
      matchDocRef,
      (snap) => {
        setIsConnected(true);
        setErrorMessage('');

        if (!snap.exists()) return;
        const data = snap.data() as Record<string, unknown>;

        const rawRound = parsePositiveInt(data.currentRound);
        const safeRound: StandRoundIndex =
          rawRound === 1 || rawRound === 2 || rawRound === 3 ? rawRound : 1;

        const safeActiveCallGroup = parsePositiveInt(data.activeCallGroup);
        const rawActiveCallRound = parsePositiveInt(data.activeCallRound);
        const safeActiveCallRound: StandRoundIndex | null =
          safeActiveCallGroup !== null &&
          (rawActiveCallRound === 1 ||
            rawActiveCallRound === 2 ||
            rawActiveCallRound === 3)
            ? rawActiveCallRound
            : safeActiveCallGroup !== null
              ? safeRound
              : null;

        const safeLastCalledAt = parseNonNegativeNumber(data.lastCalledAt);

        const hasShootingField = Object.prototype.hasOwnProperty.call(
          data,
          'shootingStandGroup',
        );
        const safeShootingGroup = parsePositiveInt(data.shootingStandGroup);

        const hasStandbyField = Array.isArray(data.standbyStandGroups);
        const safeStandbyGroups = parsePositiveIntArray(
          data.standbyStandGroups,
        );

        setMatchState((prev) => ({
          ...prev,
          title:
            typeof data.title === 'string' && data.title.trim() !== ''
              ? data.title
              : prev.title,
          currentRound: safeRound,
          activeCallRound: safeActiveCallRound,
          activeCallGroup: safeActiveCallGroup,
          lastCalledAt: safeLastCalledAt,
          hasShootingField,
          shootingStandGroup: safeShootingGroup,
          hasStandbyField,
          standbyStandGroups: safeStandbyGroups,
          status:
            typeof data.status === 'string' && data.status.trim() !== ''
              ? data.status
              : prev.status,
          announcement:
            typeof data.signageAnnouncement === 'string'
              ? data.signageAnnouncement.trim()
              : typeof data.announcement === 'string'
                ? data.announcement.trim()
                : '',
          signageMode: sanitizeSignageMode(data.signageMode),
          signageCallDurationSec: clampDurationSeconds(
            data.signageCallDurationSec,
            DEFAULT_CALL_DURATION_SEC,
          ),
          signageResultsDurationSec: clampDurationSeconds(
            data.signageResultsDurationSec,
            DEFAULT_RESULTS_DURATION_SEC,
          ),
          signageCallPrioritySec: clampDurationSeconds(
            data.signageCallPrioritySec,
            DEFAULT_CALL_PRIORITY_SEC,
          ),
        }));
      },
      (err) => {
        console.error('【サイネージ matches 購読エラー】:', err);
        setIsConnected(false);
        setErrorMessage(
          '進行設定のリアルタイム受信に失敗しました。再接続待機中...',
        );
      },
    );

    return () => unsubscribe();
  }, []);

  // entries コレクションのリアルタイム購読（立順＋成績サマリー用フィールド）
  useEffect(() => {
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) return;

    const entriesQuery = query(
      collection(db, 'entries'),
      orderBy('bibNumber', 'asc'),
    );
    const unsubscribe = onSnapshot(
      entriesQuery,
      (snapshot) => {
        setIsConnected(true);
        const loaded: SignageParticipant[] = [];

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

          const stand1Arrows = Array.isArray(raw.stand1_arrows)
            ? raw.stand1_arrows
            : [];
          const stand2Arrows = Array.isArray(raw.stand2_arrows)
            ? raw.stand2_arrows
            : [];
          const stand3Arrows = Array.isArray(raw.stand3_arrows)
            ? raw.stand3_arrows
            : [];

          const computedHits =
            countHitsInArrows(stand1Arrows) +
            countHitsInArrows(stand2Arrows) +
            countHitsInArrows(stand3Arrows);

          const parsedTotalHits = parseNonNegativeNumber(raw.totalHits);
          const parsedTotalShots = parsePositiveInt(raw.totalShots);

          loaded.push({
            id: docSnap.id,
            bibNumber:
              typeof raw.bibNumber === 'number'
                ? raw.bibNumber
                : Number(raw.bibNumber) || 1,
            name: typeof raw.name === 'string' ? raw.name : '選手名未設定',
            organization:
              typeof raw.organization === 'string' ? raw.organization : '',
            checkInStatus: sanitizeCheckInStatus(raw.checkInStatus),
            qualificationStatus:
              typeof raw.qualificationStatus === 'string'
                ? raw.qualificationStatus
                : 'ACTIVE',
            standAssignments: {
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
            },
            stand1_arrows: stand1Arrows,
            stand2_arrows: stand2Arrows,
            stand3_arrows: stand3Arrows,
            totalHits:
              parsedTotalHits !== null ? parsedTotalHits : computedHits,
            totalShots: parsedTotalShots !== null ? parsedTotalShots : 8,
            isPerfect: Boolean(raw.isPerfect),
            isSokuchu: Boolean(raw.isSokuchu),
            isHayaHit: Boolean(raw.isHayaHit),
            enkinRank: parsePositiveInt(raw.enkinRank),
            finalRank: parsePositiveInt(raw.finalRank),
          });
        });

        setParticipants(loaded);
      },
      (err) => {
        console.error('【サイネージ entries 購読エラー】:', err);
        setIsConnected(false);
        setErrorMessage(
          '選手データのリアルタイム受信に失敗しました。再接続待機中...',
        );
      },
    );

    return () => unsubscribe();
  }, []);

  const isMorning = matchState.currentRound === 1;

  // 現在のステージ（午前＝1、午後＝2/3）で立順が割り当てられている全組を構築
  const { groupBlocks, totalGroups, totalStands, maxActiveGroupNumber } =
    useMemo(() => {
      const roundKey: StandRoundIndex = matchState.currentRound;
      const standMap = new Map<
        number,
        Array<{ order: StandOrderIndex; participant: SignageParticipant }>
      >();

      let maxStandFound = calculateTotalStands(participants.length);

      participants.forEach((p) => {
        const assign = p.standAssignments[roundKey];
        if (
          !assign ||
          assign.standGroup === null ||
          assign.standOrder === null
        ) {
          return;
        }
        if (assign.standGroup > maxStandFound) {
          maxStandFound = assign.standGroup;
        }
        const list = standMap.get(assign.standGroup) || [];
        list.push({ order: assign.standOrder, participant: p });
        standMap.set(assign.standGroup, list);
      });

      const computedTotalGroups = calculateGroupFromStand(maxStandFound);
      const groupMap = new Map<number, GroupBlock>();

      for (let g = 1; g <= computedTotalGroups; g += 1) {
        const firstStand = g * 2 - 1;
        const secondStand = g * 2;
        const candidateStands = [firstStand, secondStand].filter(
          (s) => s <= maxStandFound || standMap.has(s),
        );

        const stands: StandSlotGroup[] = candidateStands
          .map((standNum) => {
            const players = (standMap.get(standNum) || []).sort(
              (a, b) => a.order - b.order,
            );
            return { standNumber: standNum, players };
          })
          .filter((stand) => stand.players.length > 0);

        const allPlayersInGroup = stands.flatMap((s) =>
          s.players.map((item) => item.participant),
        );

        if (allPlayersInGroup.length === 0) continue;

        const activePlayerCount = allPlayersInGroup.filter((p) =>
          isParticipantActive(p),
        ).length;

        groupMap.set(g, {
          groupNumber: g,
          stands,
          totalPlayers: allPlayersInGroup.length,
          activePlayerCount,
        });
      }

      const sortedBlocks = Array.from(groupMap.values()).sort(
        (a, b) => a.groupNumber - b.groupNumber,
      );

      const activeBlocks = sortedBlocks.filter((b) => b.activePlayerCount > 0);
      const maxActiveGroup =
        activeBlocks.length > 0
          ? activeBlocks[activeBlocks.length - 1].groupNumber
          : 0;

      return {
        groupBlocks: sortedBlocks,
        totalGroups: computedTotalGroups,
        totalStands: maxStandFound,
        maxActiveGroupNumber: maxActiveGroup,
      };
    }, [participants, matchState.currentRound]);

  // MatchControlPanel の順送り招集ルールに完全一致させて 3ステータス＋後続予定組を算出
  const {
    isCallActiveInCurrentRound,
    isAllActiveGroupsCalled,
    shootingEntry,
    standbyEntries,
    callingEntry,
    upcomingGroups,
  } = useMemo(() => {
    const activeByGroupNumber = new Map<number, GroupBlock>();
    groupBlocks.forEach((b) => {
      if (b.activePlayerCount > 0) {
        activeByGroupNumber.set(b.groupNumber, b);
      }
    });

    const allActiveBlocks = groupBlocks.filter((b) => b.activePlayerCount > 0);
    const calledGroup = matchState.activeCallGroup;
    const isActive =
      calledGroup !== null &&
      calledGroup >= 1 &&
      matchState.activeCallRound === matchState.currentRound;

    if (!isActive || calledGroup === null) {
      return {
        isCallActiveInCurrentRound: false,
        isAllActiveGroupsCalled: false,
        shootingEntry: null,
        standbyEntries: [] as StageStatusEntry[],
        callingEntry: null,
        upcomingGroups: allActiveBlocks.slice(0, 6),
      };
    }

    const derivedShootingNum = matchState.hasShootingField
      ? matchState.shootingStandGroup
      : calledGroup - 3 >= 1
        ? calledGroup - 3
        : null;

    const shootingBlock =
      derivedShootingNum !== null
        ? activeByGroupNumber.get(derivedShootingNum) || null
        : null;
    const resolvedShooting: StageStatusEntry | null =
      derivedShootingNum !== null && shootingBlock !== null
        ? { groupNumber: derivedShootingNum, block: shootingBlock }
        : null;

    const derivedStandbyNums = matchState.hasStandbyField
      ? matchState.standbyStandGroups
      : [calledGroup - 2, calledGroup - 1].filter((g) => g >= 1);

    const resolvedStandby: StageStatusEntry[] = derivedStandbyNums
      .map((gNum) => {
        const block = activeByGroupNumber.get(gNum) || null;
        return block ? { groupNumber: gNum, block } : null;
      })
      .filter((entry): entry is StageStatusEntry => entry !== null);

    const callingBlock = activeByGroupNumber.get(calledGroup) || null;
    const resolvedCalling: StageStatusEntry | null = callingBlock
      ? { groupNumber: calledGroup, block: callingBlock }
      : null;

    const rest = allActiveBlocks.filter((b) => b.groupNumber > calledGroup);
    const allCalled =
      maxActiveGroupNumber > 0 && calledGroup > maxActiveGroupNumber;

    return {
      isCallActiveInCurrentRound: true,
      isAllActiveGroupsCalled: allCalled,
      shootingEntry: resolvedShooting,
      standbyEntries: resolvedStandby,
      callingEntry: resolvedCalling,
      upcomingGroups: rest.slice(0, 6),
    };
  }, [
    groupBlocks,
    maxActiveGroupNumber,
    matchState.activeCallGroup,
    matchState.activeCallRound,
    matchState.currentRound,
    matchState.hasShootingField,
    matchState.shootingStandGroup,
    matchState.hasStandbyField,
    matchState.standbyStandGroups,
  ]);

  // 表彰・成績サマリー用データの集計（棄権・辞退を除いた有効選手のみ）
  const resultsSummary = useMemo(() => {
    const active = participants.filter((p) => isParticipantActive(p));

    const sorted = [...active].sort((a, b) => {
      const aFinal = a.finalRank ?? Number.POSITIVE_INFINITY;
      const bFinal = b.finalRank ?? Number.POSITIVE_INFINITY;
      if (aFinal !== bFinal) return aFinal - bFinal;

      const aEnkin = a.enkinRank ?? Number.POSITIVE_INFINITY;
      const bEnkin = b.enkinRank ?? Number.POSITIVE_INFINITY;
      if (aEnkin !== bEnkin) return aEnkin - bEnkin;

      if (b.totalHits !== a.totalHits) return b.totalHits - a.totalHits;

      const aPerfect = a.isPerfect ? 1 : 0;
      const bPerfect = b.isPerfect ? 1 : 0;
      if (bPerfect !== aPerfect) return bPerfect - aPerfect;

      const aSokuchu = a.isSokuchu ? 1 : 0;
      const bSokuchu = b.isSokuchu ? 1 : 0;
      if (bSokuchu !== aSokuchu) return bSokuchu - aSokuchu;

      const aHaya = a.isHayaHit ? 1 : 0;
      const bHaya = b.isHayaHit ? 1 : 0;
      if (bHaya !== aHaya) return bHaya - aHaya;

      return a.bibNumber - b.bibNumber;
    });

    const hasAnyScore = active.some(
      (p) =>
        p.totalHits > 0 ||
        p.finalRank !== null ||
        p.enkinRank !== null ||
        p.stand1_arrows.some(isArrowRecorded) ||
        p.stand2_arrows.some(isArrowRecorded) ||
        p.stand3_arrows.some(isArrowRecorded),
    );

    const perfectPlayers = sorted.filter((p) => p.isPerfect);
    const sokuchuCount = active.filter((p) => p.isSokuchu).length;
    const totalHitSum = active.reduce((acc, cur) => acc + cur.totalHits, 0);
    const averageHits =
      active.length > 0 ? (totalHitSum / active.length).toFixed(1) : '0.0';
    const topHits = sorted.length > 0 ? sorted[0].totalHits : 0;

    return {
      activeCount: active.length,
      rankedTop: sorted.slice(0, MAX_RANKING_ROWS),
      perfectPlayers,
      sokuchuCount,
      totalHitSum,
      averageHits,
      topHits,
      hasAnyScore,
    };
  }, [participants]);

  const callSignalKey = `${matchState.activeCallRound ?? 'none'}-${matchState.activeCallGroup ?? 'none'}-${matchState.lastCalledAt ?? 0}`;
  const hasRealCallingGroup = Boolean(
    isCallActiveInCurrentRound && callingEntry,
  );

  // 新規招集発報の検知 → 成績表示中でも即座に呼び出し画面へ強制割り込み＆優先固定
  useEffect(() => {
    if (prevCallSignalRef.current === null) {
      prevCallSignalRef.current = callSignalKey;
      return;
    }

    if (prevCallSignalRef.current !== callSignalKey) {
      prevCallSignalRef.current = callSignalKey;

      if (hasRealCallingGroup && matchState.signageMode !== 'RESULTS_ONLY') {
        const priorityMs = matchState.signageCallPrioritySec * 1000;
        const now = Date.now();
        priorityUntilRef.current = now + priorityMs;
        slideStartedAtRef.current = now;

        const timer = window.setTimeout(() => {
          setActiveSlide('CALL');
          setProgressPercent(0);
          setPriorityRemainingSec(matchState.signageCallPrioritySec);
        }, 0);
        return () => window.clearTimeout(timer);
      }
    }
    return undefined;
  }, [
    callSignalKey,
    hasRealCallingGroup,
    matchState.signageMode,
    matchState.signageCallPrioritySec,
  ]);

  // 自動ローテーションタイマー（200ms 間隔でプログレスバー・優先固定・自動切替を更新）
  useEffect(() => {
    const callDurationMs = matchState.signageCallDurationSec * 1000;
    const resultsDurationMs = matchState.signageResultsDurationSec * 1000;
    const priorityDurationMs = matchState.signageCallPrioritySec * 1000;

    if (slideStartedAtRef.current === 0) {
      slideStartedAtRef.current = Date.now();
    }

    const timerId = window.setInterval(() => {
      const now = Date.now();

      // 遠隔固定モード時は自動切替を停止
      if (matchState.signageMode === 'CALL_ONLY') {
        priorityUntilRef.current = 0;
        setPriorityRemainingSec(0);
        setProgressPercent(100);
        setActiveSlide('CALL');
        return;
      }

      if (matchState.signageMode === 'RESULTS_ONLY') {
        priorityUntilRef.current = 0;
        setPriorityRemainingSec(0);
        setProgressPercent(100);
        setActiveSlide('RESULTS');
        return;
      }

      // 招集優先固定期間中のカウントダウン
      if (priorityUntilRef.current > now) {
        const remainingMs = priorityUntilRef.current - now;
        const elapsedPriority = Math.max(0, priorityDurationMs - remainingMs);
        setPriorityRemainingSec(Math.ceil(remainingMs / 1000));
        setActiveSlide('CALL');
        setProgressPercent(
          Math.min(
            100,
            Math.round((elapsedPriority / priorityDurationMs) * 100),
          ),
        );
        return;
      }

      // 招集優先固定がちょうど終了した瞬間に成績画面へ遷移
      if (priorityUntilRef.current !== 0) {
        priorityUntilRef.current = 0;
        setPriorityRemainingSec(0);
        slideStartedAtRef.current = now;
        setActiveSlide('RESULTS');
        setProgressPercent(0);
        return;
      }

      // 通常交互ローテーション
      setActiveSlide((currentSlide) => {
        const targetDuration =
          currentSlide === 'CALL' ? callDurationMs : resultsDurationMs;
        const elapsed = now - slideStartedAtRef.current;

        if (elapsed >= targetDuration) {
          slideStartedAtRef.current = now;
          setProgressPercent(0);
          return currentSlide === 'CALL' ? 'RESULTS' : 'CALL';
        }

        setProgressPercent(
          Math.min(100, Math.round((elapsed / targetDuration) * 100)),
        );
        return currentSlide;
      });
    }, ROTATION_TICK_MS);

    return () => window.clearInterval(timerId);
  }, [
    matchState.signageMode,
    matchState.signageCallDurationSec,
    matchState.signageResultsDurationSec,
    matchState.signageCallPrioritySec,
  ]);

  const effectiveSlide: SignageSlideType =
    matchState.signageMode === 'CALL_ONLY'
      ? 'CALL'
      : matchState.signageMode === 'RESULTS_ONLY'
        ? 'RESULTS'
        : activeSlide;

  // 現場検証・即時確認用の手動切替（AUTOモード時のみ有効）
  const handleManualToggleSlide = useCallback(() => {
    if (matchState.signageMode !== 'AUTO') return;
    priorityUntilRef.current = 0;
    setPriorityRemainingSec(0);
    slideStartedAtRef.current = Date.now();
    setProgressPercent(0);
    setActiveSlide((prev) => (prev === 'CALL' ? 'RESULTS' : 'CALL'));
  }, [matchState.signageMode]);

  const handleToggleFullscreen = useCallback(async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch (err) {
      console.warn('【全画面切替非対応】:', err);
    }
  }, []);

  const stageHeading = getStageHeading(matchState.currentRound);

  return (
    <main className="min-h-screen w-full bg-slate-950 text-white p-4 md:p-6 lg:p-8 flex flex-col gap-5 select-none">
      {/* 上部ヘッダーバー（両画面共通・常時表示） */}
      <header className="w-full bg-slate-900 border border-slate-800 rounded-2xl px-5 py-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4 shadow-lg">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-black px-3 py-1 rounded-full ${
                effectiveSlide === 'CALL'
                  ? 'bg-amber-400 text-slate-950'
                  : 'bg-emerald-400 text-slate-950'
              }`}
            >
              {effectiveSlide === 'CALL' ? (
                <>
                  <Monitor className="w-3.5 h-3.5" />
                  会場進行サイネージ
                </>
              ) : (
                <>
                  <Trophy className="w-3.5 h-3.5" />
                  表彰・成績速報サイネージ
                </>
              )}
            </span>
            <span className="inline-flex items-center gap-1.5 bg-slate-800 border border-slate-700 text-slate-200 text-xs font-bold px-3 py-1 rounded-full">
              {isMorning ? (
                <Sun className="w-3.5 h-3.5 text-amber-400" />
              ) : (
                <Moon className="w-3.5 h-3.5 text-sky-400" />
              )}
              {stageHeading}
            </span>
            <span className="text-xs font-mono text-slate-400">
              全 {totalGroups} 組 / {totalStands} 立（登録 {participants.length}{' '}
              名）
            </span>
          </div>
          <h1 className="text-xl sm:text-2xl lg:text-3xl font-black tracking-tight text-white">
            {matchState.title}
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {/* リアルタイム接続インジケーター */}
          <div
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-bold ${
              isConnected
                ? 'bg-emerald-950/60 border-emerald-700 text-emerald-300'
                : 'bg-red-950/60 border-red-700 text-red-300'
            }`}
          >
            {isConnected ? (
              <>
                <Wifi className="w-3.5 h-3.5 text-emerald-400" />
                LIVE
              </>
            ) : (
              <>
                <WifiOff className="w-3.5 h-3.5 text-red-400" />
                オフライン
              </>
            )}
          </div>

          {/* デジタル時計 */}
          <div className="inline-flex items-center gap-2 bg-slate-950 border border-slate-800 px-4 py-2 rounded-xl font-mono text-lg sm:text-xl font-black text-amber-300">
            <Clock className="w-4 h-4 text-slate-400" />
            <span>{clockText}</span>
          </div>

          {/* 手動画面切替ボタン（テスト・即時確認用） */}
          {matchState.signageMode === 'AUTO' && (
            <button
              type="button"
              onClick={handleManualToggleSlide}
              className="inline-flex items-center gap-1.5 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 text-xs font-bold px-3.5 py-2.5 rounded-xl transition-colors"
              title="招集画面と成績サマリー画面を手動で即座に切り替え"
            >
              <ArrowLeftRight className="w-4 h-4 text-amber-400" />
              {effectiveSlide === 'CALL' ? '成績へ切替' : '招集へ切替'}
            </button>
          )}

          {/* 全画面切替 */}
          <button
            type="button"
            onClick={handleToggleFullscreen}
            className="inline-flex items-center gap-1.5 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 text-xs font-bold px-3.5 py-2.5 rounded-xl transition-colors"
            title="全画面表示の切り替え"
          >
            {isFullscreen ? (
              <>
                <Minimize2 className="w-4 h-4" />
                解除
              </>
            ) : (
              <>
                <Maximize2 className="w-4 h-4" />
                全画面
              </>
            )}
          </button>
        </div>
      </header>

      {/* エラーまたは本部アナウンス帯（両画面共通・常時表示） */}
      {errorMessage && (
        <div className="w-full bg-red-950/80 border border-red-700 text-red-200 rounded-xl px-4 py-3 text-sm font-bold flex items-center gap-2">
          <AlertTriangle className="w-5 h-5 text-red-400 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {matchState.announcement && (
        <div className="w-full bg-amber-500/15 border-2 border-amber-400/70 text-amber-200 rounded-2xl px-5 py-3.5 text-base sm:text-lg font-black flex items-center gap-3">
          <BellRing className="w-6 h-6 text-amber-400 shrink-0" />
          <span>{matchState.announcement}</span>
        </div>
      )}

      {/* メイン切替エリア：呼び出し画面 ⇄ 表彰・成績サマリー画面 */}
      {effectiveSlide === 'CALL' ? (
        <div className="flex-1 flex flex-col gap-5">
          {/* メイン3カード：行射中 (N-3) / 控え待機中 (N-2・N-1 最大2組) / 招集中 (N) */}
          <section className="grid grid-cols-1 xl:grid-cols-3 gap-5 flex-1">
            {/* 1. 行射中 */}
            <StageStatusCard
              badgeText="現在 行射中"
              subText="射場にて行射中"
              entries={shootingEntry ? [shootingEntry] : []}
              emptyText={
                isCallActiveInCurrentRound
                  ? '現在、行射中の組はありません'
                  : '招集開始をお待ちください'
              }
              accent="emerald"
              icon={<Target className="w-5 h-5" />}
            />

            {/* 2. 控え待機中（最大2組同時表示） */}
            <StageStatusCard
              badgeText="控え待機中"
              subText="射場控席にて待機（最大2組）"
              entries={standbyEntries}
              emptyText={
                isCallActiveInCurrentRound
                  ? '現在、控え待機中の組はありません'
                  : '招集開始をお待ちください'
              }
              accent="sky"
              icon={<Users className="w-5 h-5" />}
            />

            {/* 3. 招集中（終盤送り・0名空組通過時は該当なし表示） */}
            <StageStatusCard
              badgeText="招集中"
              subText="招集場所へお集まりください"
              entries={callingEntry ? [callingEntry] : []}
              emptyText={
                isAllActiveGroupsCalled
                  ? '全組の招集が完了しました'
                  : '現在、招集中の組はありません'
              }
              emptyHeaderLabel={isAllActiveGroupsCalled ? '招集完了' : '待機中'}
              accent="amber"
              icon={<BellRing className="w-5 h-5" />}
              highlightPulse={Boolean(callingEntry)}
            />
          </section>

          {/* 下段：後続の待機組一覧 */}
          <section className="w-full bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-3">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2.5">
              <h2 className="text-sm sm:text-base font-black text-slate-200 flex items-center gap-2">
                <Users className="w-4 h-4 text-amber-400" />
                {isCallActiveInCurrentRound
                  ? '後続の予定組（招集前待機）'
                  : '進行予定組一覧（未招集）'}
              </h2>
              <span className="text-xs text-slate-400 font-medium">
                2立＝1組単位で順送り招集を行います
              </span>
            </div>

            {upcomingGroups.length === 0 ? (
              <p className="text-sm text-slate-400 py-4 text-center font-medium">
                {isCallActiveInCurrentRound
                  ? '後続の待機組はありません。'
                  : 'このステージに割り当てられた組はありません。'}
              </p>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                {upcomingGroups.map((group) => (
                  <div
                    key={group.groupNumber}
                    className="bg-slate-950/90 border border-slate-800 rounded-xl p-3.5 space-y-2"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-base font-black text-white font-mono">
                        第 {group.groupNumber} 組
                      </span>
                      <span className="text-xs font-mono font-bold text-slate-400">
                        {group.stands
                          .map((s) => `第${s.standNumber}立`)
                          .join(' / ')}
                      </span>
                    </div>
                    <div className="space-y-1.5">
                      {group.stands.map((stand) => (
                        <div
                          key={stand.standNumber}
                          className="text-xs text-slate-300 bg-slate-900/90 border border-slate-800/80 rounded-lg px-2.5 py-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1"
                        >
                          <span className="font-mono font-black text-amber-300 shrink-0">
                            第{stand.standNumber}立
                          </span>
                          {stand.players.map(({ order, participant }) => {
                            const isInactive =
                              !isParticipantActive(participant);
                            return (
                              <span
                                key={participant.id}
                                className={`inline-flex items-center gap-1 ${
                                  isInactive
                                    ? 'line-through text-slate-500'
                                    : 'text-slate-200'
                                }`}
                              >
                                <span className="text-[10px] text-slate-400">
                                  {order}.
                                </span>
                                <span className="font-bold">
                                  {participant.name}
                                </span>
                              </span>
                            );
                          })}
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      ) : (
        <SignageResultsSummaryView
          activeCount={resultsSummary.activeCount}
          rankedTop={resultsSummary.rankedTop}
          perfectPlayers={resultsSummary.perfectPlayers}
          sokuchuCount={resultsSummary.sokuchuCount}
          totalHitSum={resultsSummary.totalHitSum}
          averageHits={resultsSummary.averageHits}
          topHits={resultsSummary.topHits}
          hasAnyScore={resultsSummary.hasAnyScore}
          callingGroupNumber={callingEntry?.groupNumber ?? null}
        />
      )}

      {/* 下部フッター：画面切替ステータス＆カウントダウンプログレスバー */}
      <footer className="w-full bg-slate-900/95 border border-slate-800 rounded-2xl px-5 py-3 space-y-2 shrink-0">
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs sm:text-sm font-bold">
          <div className="flex flex-wrap items-center gap-2.5">
            <span
              className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full ${
                effectiveSlide === 'CALL'
                  ? 'bg-amber-400 text-slate-950'
                  : 'bg-slate-800 text-slate-400'
              }`}
            >
              <BellRing className="w-3.5 h-3.5" />
              進行・招集案内
            </span>

            <span
              className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full ${
                effectiveSlide === 'RESULTS'
                  ? 'bg-emerald-400 text-slate-950'
                  : 'bg-slate-800 text-slate-400'
              }`}
            >
              <Trophy className="w-3.5 h-3.5" />
              表彰・成績速報
            </span>

            {priorityRemainingSec > 0 && (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-rose-500/20 text-rose-300 border border-rose-500/40 animate-pulse">
                <BellRing className="w-3.5 h-3.5" />
                新規招集優先表示中（残り {priorityRemainingSec} 秒）
              </span>
            )}
          </div>

          <div className="text-slate-400 font-mono text-xs flex items-center gap-2">
            {matchState.signageMode !== 'AUTO' ? (
              <span className="inline-flex items-center gap-1 text-slate-300">
                <Lock className="w-3.5 h-3.5" />
                {matchState.signageMode === 'CALL_ONLY'
                  ? '本部遠隔設定：招集画面固定中'
                  : '本部遠隔設定：成績画面固定中'}
              </span>
            ) : (
              <span>
                自動交互表示（招集 {matchState.signageCallDurationSec}秒 / 成績{' '}
                {matchState.signageResultsDurationSec}秒）
              </span>
            )}
          </div>
        </div>

        <div className="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
          <div
            className={`h-full transition-all duration-200 ease-linear ${
              priorityRemainingSec > 0
                ? 'bg-rose-500'
                : effectiveSlide === 'CALL'
                  ? 'bg-amber-400'
                  : 'bg-emerald-400'
            }`}
            style={{
              width:
                matchState.signageMode === 'AUTO'
                  ? `${progressPercent}%`
                  : '100%',
            }}
          />
        </div>
      </footer>
    </main>
  );
}

interface SignageResultsSummaryViewProps {
  activeCount: number;
  rankedTop: SignageParticipant[];
  perfectPlayers: SignageParticipant[];
  sokuchuCount: number;
  totalHitSum: number;
  averageHits: string;
  topHits: number;
  hasAnyScore: boolean;
  callingGroupNumber: number | null;
}

function SignageResultsSummaryView({
  activeCount,
  rankedTop,
  perfectPlayers,
  sokuchuCount,
  totalHitSum,
  averageHits,
  topHits,
  hasAnyScore,
  callingGroupNumber,
}: SignageResultsSummaryViewProps) {
  const topThree = rankedTop.slice(0, 3);
  const restRanked = rankedTop.slice(3);

  const getPodiumStyle = (rankIndex: number) => {
    if (rankIndex === 0) {
      return {
        card: 'border-amber-400/80 bg-gradient-to-br from-amber-500/20 via-slate-900 to-slate-900',
        badge: 'bg-amber-400 text-slate-950',
        label: '1位',
      };
    }
    if (rankIndex === 1) {
      return {
        card: 'border-slate-300/70 bg-gradient-to-br from-slate-400/20 via-slate-900 to-slate-900',
        badge: 'bg-slate-200 text-slate-950',
        label: '2位',
      };
    }
    return {
      card: 'border-orange-400/70 bg-gradient-to-br from-orange-500/20 via-slate-900 to-slate-900',
      badge: 'bg-orange-400 text-slate-950',
      label: '3位',
    };
  };

  return (
    <div className="flex-1 flex flex-col gap-5">
      {/* 成績サマリー KPI カード群 */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-slate-900 border border-slate-800 rounded-2xl px-5 py-4 flex items-center justify-between">
          <div>
            <p className="text-xs font-bold text-slate-400 flex items-center gap-1.5">
              <Users className="w-4 h-4 text-slate-400" />
              有効出場選手
            </p>
            <p className="text-3xl font-black font-mono text-white mt-1">
              {activeCount}
              <span className="text-sm font-normal text-slate-400 ml-1">名</span>
            </p>
          </div>
          {callingGroupNumber !== null && (
            <span className="text-xs font-black px-2.5 py-1 rounded-lg bg-amber-400/20 text-amber-300 border border-amber-400/40 font-mono">
              第{callingGroupNumber}組 招集中
            </span>
          )}
        </div>

        <div className="bg-slate-900 border border-slate-800 rounded-2xl px-5 py-4">
          <p className="text-xs font-bold text-amber-300 flex items-center gap-1.5">
            <Sparkles className="w-4 h-4 text-amber-400" />
            皆中者 / 束中者
          </p>
          <p className="text-3xl font-black font-mono text-amber-300 mt-1">
            {perfectPlayers.length}
            <span className="text-sm font-normal text-slate-400 mx-1">名</span>
            <span className="text-lg font-bold text-slate-500">/</span>
            <span className="text-2xl font-black text-emerald-300 ml-1.5">
              {sokuchuCount}
            </span>
            <span className="text-sm font-normal text-slate-400 ml-1">名</span>
          </p>
        </div>

        <div className="bg-slate-900 border border-slate-800 rounded-2xl px-5 py-4">
          <p className="text-xs font-bold text-emerald-300 flex items-center gap-1.5">
            <Trophy className="w-4 h-4 text-emerald-400" />
            現在トップ的中
          </p>
          <p className="text-3xl font-black font-mono text-emerald-300 mt-1">
            {topHits}
            <span className="text-sm font-normal text-slate-400 ml-1">中</span>
          </p>
        </div>

        <div className="bg-slate-900 border border-slate-800 rounded-2xl px-5 py-4">
          <p className="text-xs font-bold text-sky-300 flex items-center gap-1.5">
            <Target className="w-4 h-4 text-sky-400" />
            平均的中（総的中）
          </p>
          <p className="text-3xl font-black font-mono text-sky-300 mt-1">
            {averageHits}
            <span className="text-sm font-normal text-slate-400 ml-1">
              中（計 {totalHitSum}）
            </span>
          </p>
        </div>
      </section>

      {!hasAnyScore || topThree.length === 0 ? (
        <section className="flex-1 bg-slate-900 border border-slate-800 rounded-2xl flex flex-col items-center justify-center p-10 text-center gap-3">
          <Award className="w-14 h-14 text-slate-600" />
          <h2 className="text-2xl sm:text-3xl font-black text-slate-200">
            成績データを集計しています
          </h2>
          <p className="text-sm sm:text-base text-slate-400 font-medium">
            的中記録が入力され次第、上位入賞・暫定順位サマリーがリアルタイムに反映されます。
          </p>
        </section>
      ) : (
        <>
          {/* 上位1〜3位 表彰ハイライトカード */}
          <section className="grid grid-cols-1 xl:grid-cols-3 gap-5">
            {topThree.map((entry, idx) => {
              const style = getPodiumStyle(idx);
              const rankText =
                entry.finalRank !== null ? `${entry.finalRank}位` : style.label;

              return (
                <div
                  key={entry.id}
                  className={`rounded-2xl border-2 p-5 flex flex-col justify-between gap-4 shadow-xl ${style.card}`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-3 min-w-0">
                      <span
                        className={`text-xl sm:text-2xl font-black px-3.5 py-1 rounded-xl font-mono shrink-0 ${style.badge}`}
                      >
                        {rankText}
                      </span>
                      <div className="min-w-0">
                        <div className="text-xs font-mono font-bold text-slate-300">
                          No.{entry.bibNumber}
                        </div>
                        <div className="text-2xl sm:text-3xl font-black text-white leading-tight truncate">
                          {entry.name}
                        </div>
                        <div className="text-sm font-bold text-slate-300 truncate mt-0.5">
                          {entry.organization || '無所属'}
                        </div>
                      </div>
                    </div>

                    <div className="text-right shrink-0">
                      <div className="text-xs font-bold text-slate-400">
                        総的中
                      </div>
                      <div className="text-4xl font-black font-mono text-white leading-none mt-0.5">
                        {entry.totalHits}
                        <span className="text-base font-bold text-slate-400">
                          /{entry.totalShots}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-white/10">
                    <div className="font-mono text-base font-bold tracking-wider text-slate-200">
                      <span className="text-xs text-slate-400 mr-1">午前</span>
                      {formatArrows(entry.stand1_arrows, 2)}
                      <span className="mx-2 text-slate-600">|</span>
                      <span className="text-xs text-slate-400 mr-1">午後</span>
                      {formatArrows(entry.stand2_arrows, 2)}{' '}
                      {formatArrows(entry.stand3_arrows, 4)}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {entry.isPerfect && (
                        <span className="text-xs font-black px-2 py-0.5 rounded bg-amber-400/20 text-amber-300 border border-amber-400/50">
                          皆中
                        </span>
                      )}
                      {entry.isSokuchu && (
                        <span className="text-xs font-black px-2 py-0.5 rounded bg-emerald-400/20 text-emerald-300 border border-emerald-400/50">
                          束中
                        </span>
                      )}
                      {entry.enkinRank !== null && (
                        <span className="text-xs font-black px-2 py-0.5 rounded bg-sky-400/20 text-sky-300 border border-sky-400/50">
                          遠近 {entry.enkinRank}位
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </section>

          {/* 4位〜10位 暫定順位一覧テーブル */}
          {restRanked.length > 0 && (
            <section className="flex-1 bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-lg">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-slate-800/80 text-slate-300 text-xs sm:text-sm font-bold border-b border-slate-700">
                      <th className="py-3 px-5 w-24">順位</th>
                      <th className="py-3 px-4 w-28">ゼッケン</th>
                      <th className="py-3 px-4">選手氏名 / 所属</th>
                      <th className="py-3 px-4">
                        的中経過（午前一手 / 午後一手 / 午後四矢）
                      </th>
                      <th className="py-3 px-5 text-right w-36">総的中</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80">
                    {restRanked.map((entry, idx) => {
                      const rankNum = entry.finalRank ?? idx + 4;
                      return (
                        <tr
                          key={entry.id}
                          className="hover:bg-slate-800/40 transition-colors"
                        >
                          <td className="py-2.5 px-5 font-mono text-lg sm:text-xl font-black text-slate-200">
                            {rankNum}位
                          </td>
                          <td className="py-2.5 px-4 font-mono text-base font-bold text-amber-300">
                            No.{entry.bibNumber}
                          </td>
                          <td className="py-2.5 px-4">
                            <div className="flex flex-wrap items-baseline gap-x-3">
                              <span className="text-lg sm:text-xl font-black text-white">
                                {entry.name}
                              </span>
                              <span className="text-xs sm:text-sm font-bold text-slate-400">
                                {entry.organization || '無所属'}
                              </span>
                              {entry.isPerfect && (
                                <span className="text-[11px] font-black px-1.5 py-0.5 rounded bg-amber-400/20 text-amber-300 border border-amber-400/40">
                                  皆中
                                </span>
                              )}
                              {entry.enkinRank !== null && (
                                <span className="text-[11px] font-black px-1.5 py-0.5 rounded bg-sky-400/20 text-sky-300 border border-sky-400/40">
                                  遠近{entry.enkinRank}位
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-2.5 px-4 font-mono text-base sm:text-lg font-bold tracking-widest text-slate-200 whitespace-nowrap">
                            {formatArrows(entry.stand1_arrows, 2)}{' '}
                            <span className="text-slate-600">/</span>{' '}
                            {formatArrows(entry.stand2_arrows, 2)}{' '}
                            <span className="text-slate-600">/</span>{' '}
                            {formatArrows(entry.stand3_arrows, 4)}
                          </td>
                          <td className="py-2.5 px-5 text-right font-mono text-xl sm:text-2xl font-black text-emerald-400">
                            {entry.totalHits}
                            <span className="text-xs sm:text-sm font-bold text-slate-400">
                              /{entry.totalShots}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* 皆中者ハイライト帯（該当者がいる場合のみ表示） */}
          {perfectPlayers.length > 0 && (
            <section className="w-full bg-amber-500/10 border border-amber-400/40 rounded-2xl px-5 py-3 flex flex-wrap items-center gap-3">
              <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-black bg-amber-400 text-slate-950 px-3 py-1 rounded-full shrink-0">
                <Sparkles className="w-3.5 h-3.5" />
                皆中達成者（{perfectPlayers.length}名）
              </span>
              <div className="flex flex-wrap items-center gap-2">
                {perfectPlayers.map((p) => (
                  <span
                    key={p.id}
                    className="inline-flex items-center gap-1.5 bg-slate-900 border border-amber-400/40 px-3 py-1 rounded-xl text-xs sm:text-sm font-bold text-amber-200"
                  >
                    <span className="font-mono text-amber-400">
                      No.{p.bibNumber}
                    </span>
                    <span className="text-white font-black">{p.name}</span>
                    {p.organization && (
                      <span className="text-slate-400 text-xs">
                        ({p.organization})
                      </span>
                    )}
                  </span>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}

interface StageStatusEntry {
  groupNumber: number;
  block: GroupBlock;
}

interface StageStatusCardProps {
  badgeText: string;
  subText: string;
  entries: StageStatusEntry[];
  emptyText: string;
  emptyHeaderLabel?: string;
  accent: 'emerald' | 'sky' | 'amber';
  icon: React.ReactNode;
  highlightPulse?: boolean;
}

function StageStatusCard({
  badgeText,
  subText,
  entries,
  emptyText,
  emptyHeaderLabel = '待機中',
  accent,
  icon,
  highlightPulse = false,
}: StageStatusCardProps) {
  const styles = {
    emerald: {
      border: 'border-emerald-500/70',
      headerBg: 'bg-emerald-950/70',
      badge: 'bg-emerald-500 text-slate-950',
      groupNum: 'text-emerald-300',
      standTag: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
      subGroupHeader:
        'bg-emerald-950/50 border-emerald-700/60 text-emerald-200',
    },
    sky: {
      border: 'border-sky-500/70',
      headerBg: 'bg-sky-950/70',
      badge: 'bg-sky-400 text-slate-950',
      groupNum: 'text-sky-300',
      standTag: 'bg-sky-500/20 text-sky-300 border-sky-500/40',
      subGroupHeader: 'bg-sky-950/50 border-sky-700/60 text-sky-200',
    },
    amber: {
      border: 'border-amber-400',
      headerBg: 'bg-amber-950/70',
      badge: 'bg-amber-400 text-slate-950',
      groupNum: 'text-amber-300',
      standTag: 'bg-amber-400/20 text-amber-300 border-amber-400/40',
      subGroupHeader: 'bg-amber-950/50 border-amber-700/60 text-amber-200',
    },
  }[accent];

  const isMultiGroup = entries.length > 1;
  const headerGroupText =
    entries.length === 0
      ? emptyHeaderLabel
      : entries.map((e) => `第${e.groupNumber}組`).join('・');

  const headerStandsText = entries
    .flatMap((e) => e.block.stands.map((s) => `第${s.standNumber}立`))
    .join('・');

  return (
    <div
      className={`bg-slate-900 border-2 ${
        entries.length > 0 ? styles.border : 'border-slate-800'
      } rounded-2xl overflow-hidden flex flex-col shadow-xl`}
    >
      {/* カード上部：ステータスと大型組番号 */}
      <div
        className={`${
          entries.length > 0 ? styles.headerBg : 'bg-slate-900/80'
        } px-5 py-4 border-b border-slate-800 flex items-center justify-between gap-3`}
      >
        <div className="space-y-1">
          <span
            className={`inline-flex items-center gap-1.5 text-sm font-black px-3 py-1 rounded-full ${styles.badge} ${
              highlightPulse ? 'animate-pulse' : ''
            }`}
          >
            {icon}
            {badgeText}
          </span>
          <p className="text-xs font-bold text-slate-300">{subText}</p>
        </div>

        <div className="text-right">
          <div
            className={`font-black font-mono leading-none ${
              entries.length === 0
                ? 'text-2xl text-slate-500'
                : isMultiGroup
                  ? `text-2xl sm:text-3xl ${styles.groupNum}`
                  : `text-4xl sm:text-5xl ${styles.groupNum}`
            }`}
          >
            {headerGroupText}
          </div>
          {headerStandsText && (
            <div className="text-xs font-mono font-bold text-slate-300 mt-1">
              {headerStandsText}
            </div>
          )}
        </div>
      </div>

      {/* カード本文：組・立ごとの射位一覧（複数組時は組見出し付きで並列表示） */}
      <div className="p-4 space-y-3.5 flex-1">
        {entries.length === 0 ? (
          <div className="h-full min-h-[180px] flex items-center justify-center text-slate-500 text-sm font-bold">
            {emptyText}
          </div>
        ) : (
          entries.map((entry) => (
            <div key={entry.groupNumber} className="space-y-2.5">
              {isMultiGroup && (
                <div
                  className={`px-3 py-1 rounded-lg border text-xs font-mono font-black flex items-center justify-between ${styles.subGroupHeader}`}
                >
                  <span>第 {entry.groupNumber} 組</span>
                  <span>
                    {entry.block.stands
                      .map((s) => `第${s.standNumber}立`)
                      .join('・')}
                  </span>
                </div>
              )}

              {entry.block.stands.map((stand) => (
                <div
                  key={stand.standNumber}
                  className={`bg-slate-950/90 border border-slate-800 rounded-xl space-y-2 ${
                    isMultiGroup ? 'p-2.5' : 'p-3.5'
                  }`}
                >
                  <div className="flex items-center justify-between border-b border-slate-800 pb-1.5">
                    <span
                      className={`text-xs font-black font-mono px-2.5 py-0.5 rounded border ${styles.standTag}`}
                    >
                      第 {stand.standNumber} 立
                    </span>
                    <span className="text-xs text-slate-400 font-mono">
                      {stand.players.length} 名
                    </span>
                  </div>

                  <div className="space-y-1">
                    {stand.players.map(({ order, participant }) => {
                      const isInactive = !isParticipantActive(participant);
                      return (
                        <div
                          key={participant.id}
                          className={`flex items-center justify-between gap-2 px-2.5 rounded-lg ${
                            isMultiGroup ? 'py-1' : 'py-1.5'
                          } ${
                            isInactive
                              ? 'bg-slate-900/50 text-slate-500 line-through'
                              : 'bg-slate-900 text-white'
                          }`}
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="text-xs font-bold text-slate-400 w-10 shrink-0">
                              {order} {ORDER_LABELS[order]}
                            </span>
                            <span className="font-mono text-xs font-black text-amber-300 w-12 shrink-0">
                              No.{participant.bibNumber}
                            </span>
                            <span
                              className={`font-black truncate ${
                                isMultiGroup
                                  ? 'text-sm sm:text-base'
                                  : 'text-base sm:text-lg'
                              }`}
                            >
                              {participant.name}
                            </span>
                          </div>
                          <span className="text-xs text-slate-400 font-medium truncate max-w-[110px] shrink-0">
                            {participant.organization || ''}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          ))
        )}
      </div>
    </div>
  );
}