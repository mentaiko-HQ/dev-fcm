/**
 * 【選手用スマートフォン向け リアルタイム招集中ステータスバナー（空組・終盤送り・招集解除完全対応版）】
 *
 * 役割:
 * - Firestore の `matches/{matchId}` ドキュメント (`activeCallRound`, `activeCallGroup`, `shootingStandGroup`, `standbyStandGroups`)
 *   および `entries` コレクションを `onSnapshot` で常時監視。
 * - 本部（MatchControlPanel）の順送り進行と連動し、「行射中」「控え待機中（最大2組）」「招集中」および招集対象選手名を表示。
 * - 終盤進行送り（activeCallGroup が実組数を超える状態）や出場対象 0 名の空組通過時は、
 *   存在しない組番号や空組を一切表示せず、有効出場選手がいる実在組のみを安全に表示。
 * - 本部が「招集解除」を押して activeCallGroup が null になった瞬間、または全組が行射終了になった瞬間に
 *   強調バナーを消去し、待機／完了ステータスバーへ切り替える。
 *
 * フールプルーフ設計（事故前・対人間）:
 * - activeCallGroup が null（招集解除状態）のときは、過去の進行状態を一切表示せず誤認を防止。
 * - 棄権（ABSENT）・辞退（WITHDRAWN）のみの組や未割当の組を除外し、誤招集表示を防止。
 *
 * フェイルセーフ設計（事故後・対故障）:
 * - Webプッシュ通知（FCM）がOS設定等でブロックされている端末でも、画面を開いていればこのバナーで確実に招集を認知可能。
 */

'use client';

import React, { useEffect, useState, useMemo } from 'react';
import {
  collection,
  doc,
  onSnapshot,
  query,
  orderBy,
  FirestoreError,
} from 'firebase/firestore';
import { db, isFirebaseConfigured, isFirestoreAvailable } from '@/lib/firebase';
import {
  StandRoundIndex,
  StandOrderIndex,
  calculateGroupFromStand,
  sanitizeStandGroup,
  sanitizeStandOrder,
} from '@/types';
import {
  BellRing,
  CheckCircle2,
  Users,
  Target,
  ShieldAlert,
} from 'lucide-react';

interface LiveCallStatusBannerProps {
  matchId?: string;
}

interface ActiveCallState {
  activeCallRound: StandRoundIndex | null;
  activeCallGroup: number | null;
  hasShootingField: boolean;
  shootingStandGroup: number | null;
  hasStandbyField: boolean;
  standbyStandGroups: number[];
}

interface BannerPlayer {
  id: string;
  bibNumber: number;
  name: string;
  organization: string;
  standNumber: number | null;
  standOrder: StandOrderIndex | null;
}

interface RawEntryItem {
  id: string;
  bibNumber: number;
  name: string;
  organization: string;
  checkInStatus: string;
  qualificationStatus: string;
  standAssignments: Record<
    StandRoundIndex,
    { standGroup: number | null; standOrder: StandOrderIndex | null }
  >;
}

const STANDS_PER_GROUP = 2;

const INITIAL_CALL_STATE: ActiveCallState = {
  activeCallRound: null,
  activeCallGroup: null,
  hasShootingField: false,
  shootingStandGroup: null,
  hasStandbyField: false,
  standbyStandGroups: [],
};

function getStandNumbersByGroup(groupNumber: number): [number, number] {
  const safeGroup = Math.max(1, Math.floor(groupNumber));
  const firstStand = (safeGroup - 1) * STANDS_PER_GROUP + 1;
  const secondStand = safeGroup * STANDS_PER_GROUP;
  return [firstStand, secondStand];
}

function getStageLabel(round: StandRoundIndex): string {
  switch (round) {
    case 1:
      return '第1ステージ (午前・一手 2射)';
    case 2:
      return '第2ステージ (午後・一手 2射)';
    case 3:
      return '第3ステージ (午後・四矢 4射)';
    default:
      return `第${round}ステージ`;
  }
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

function parsePositiveIntArray(val: unknown): number[] {
  if (!Array.isArray(val)) return [];
  const parsed = val
    .map((item) => parsePositiveInt(item))
    .filter((num): num is number => num !== null);
  return Array.from(new Set(parsed)).sort((a, b) => a - b);
}

export function LiveCallStatusBanner({
  matchId = 'match_2026_mentaiko',
}: LiveCallStatusBannerProps) {
  const isDbReady = isFirebaseConfigured && isFirestoreAvailable(db);

  const [callState, setCallState] =
    useState<ActiveCallState>(INITIAL_CALL_STATE);
  const [players, setPlayers] = useState<RawEntryItem[]>([]);

  // 1. matches ドキュメントの招集中・進行ステータスをリアルタイム購読
  useEffect(() => {
    if (!isDbReady) return;

    const matchRef = doc(db, 'matches', matchId);
    const unsubscribe = onSnapshot(
      matchRef,
      (snap) => {
        if (!snap.exists()) {
          setCallState(INITIAL_CALL_STATE);
          return;
        }
        const data = snap.data() as Record<string, unknown>;
        const safeGroup = parsePositiveInt(data.activeCallGroup);
        const rawRound = parsePositiveInt(
          data.activeCallRound ?? data.currentRound,
        );
        const safeRound: StandRoundIndex | null =
          safeGroup !== null &&
          (rawRound === 1 || rawRound === 2 || rawRound === 3)
            ? rawRound
            : null;

        const hasShootingField = Object.prototype.hasOwnProperty.call(
          data,
          'shootingStandGroup',
        );
        const safeShootingGroup = parsePositiveInt(data.shootingStandGroup);

        const hasStandbyField = Array.isArray(data.standbyStandGroups);
        const safeStandbyGroups = parsePositiveIntArray(
          data.standbyStandGroups,
        );

        setCallState({
          activeCallRound: safeRound,
          activeCallGroup: safeGroup,
          hasShootingField,
          shootingStandGroup: safeShootingGroup,
          hasStandbyField,
          standbyStandGroups: safeStandbyGroups,
        });
      },
      (err: FirestoreError) => {
        console.error('【LiveCallStatusBanner】matches購読エラー:', err);
      },
    );

    return () => unsubscribe();
  }, [isDbReady, matchId]);

  // 2. entries コレクションを購読し、各組の有効出場選手を特定
  useEffect(() => {
    if (!isDbReady) return;

    const q = query(collection(db, 'entries'), orderBy('bibNumber', 'asc'));
    const unsubscribe = onSnapshot(
      q,
      (snap) => {
        const list: RawEntryItem[] = [];
        snap.forEach((docSnap) => {
          const raw = docSnap.data();
          const rawAssign = raw.standAssignments || {};
          const pmGroup = sanitizeStandGroup(
            rawAssign[2]?.standGroup ?? rawAssign[3]?.standGroup ?? null,
          );
          const pmOrder = sanitizeStandOrder(
            rawAssign[2]?.standOrder ?? rawAssign[3]?.standOrder ?? null,
          );

          list.push({
            id: docSnap.id,
            bibNumber:
              typeof raw.bibNumber === 'number'
                ? raw.bibNumber
                : Number(raw.bibNumber) || 1,
            name: typeof raw.name === 'string' ? raw.name : '選手',
            organization:
              typeof raw.organization === 'string'
                ? raw.organization
                : '無所属',
            checkInStatus: raw.checkInStatus || 'UNCHECKED',
            qualificationStatus: raw.qualificationStatus || 'ACTIVE',
            standAssignments: {
              1: {
                standGroup: sanitizeStandGroup(
                  rawAssign[1]?.standGroup ?? null,
                ),
                standOrder: sanitizeStandOrder(
                  rawAssign[1]?.standOrder ?? null,
                ),
              },
              2: { standGroup: pmGroup, standOrder: pmOrder },
              3: { standGroup: pmGroup, standOrder: pmOrder },
            },
          });
        });
        setPlayers(list);
      },
      (err: FirestoreError) => {
        console.error('【LiveCallStatusBanner】entries購読エラー:', err);
      },
    );

    return () => unsubscribe();
  }, [isDbReady]);

  // 有効出場選手（棄権・辞退以外）が1名以上いる実在組マップと、解決済み3ステータスを算出
  const resolvedStatus = useMemo(() => {
    if (!callState.activeCallGroup || !callState.activeCallRound) {
      return null;
    }

    const round = callState.activeCallRound;
    const g = callState.activeCallGroup;

    const activePlayersByGroup = new Map<number, BannerPlayer[]>();
    let maxActiveGroupNumber = 0;

    players.forEach((p) => {
      if (
        p.checkInStatus === 'ABSENT' ||
        p.qualificationStatus === 'WITHDRAWN'
      ) {
        return;
      }
      const standNumber = p.standAssignments[round]?.standGroup ?? null;
      const standOrder = p.standAssignments[round]?.standOrder ?? null;
      if (standNumber === null) return;

      const groupNum = calculateGroupFromStand(standNumber);
      if (groupNum > maxActiveGroupNumber) {
        maxActiveGroupNumber = groupNum;
      }

      const list = activePlayersByGroup.get(groupNum) || [];
      list.push({
        id: p.id,
        bibNumber: p.bibNumber,
        name: p.name,
        organization: p.organization,
        standNumber,
        standOrder,
      });
      activePlayersByGroup.set(groupNum, list);
    });

    activePlayersByGroup.forEach((list) => {
      list.sort((a, b) => {
        if ((a.standNumber ?? 99) !== (b.standNumber ?? 99)) {
          return (a.standNumber ?? 99) - (b.standNumber ?? 99);
        }
        return (a.standOrder ?? 99) - (b.standOrder ?? 99);
      });
    });

    // 1. 招集中：有効出場選手が1名以上いる実在組のみ採用（終盤送り・0名空組時は null）
    const calledPlayers = activePlayersByGroup.get(g) || [];
    const callingGroup = calledPlayers.length > 0 ? g : null;

    // 2. 控え待機中：明示保存値を優先し、有効出場選手が1名以上いる実在組のみ採用
    const rawStandbyGroups = callState.hasStandbyField
      ? callState.standbyStandGroups
      : [g - 2, g - 1].filter((num) => num >= 1);
    const standbyGroups = rawStandbyGroups.filter((num) =>
      activePlayersByGroup.has(num),
    );

    // 3. 行射中：明示保存値を優先し、有効出場選手が1名以上いる実在組のみ採用
    const rawShootingGroup = callState.hasShootingField
      ? callState.shootingStandGroup
      : g - 3 >= 1
        ? g - 3
        : null;
    const shootingGroup =
      rawShootingGroup !== null && activePlayersByGroup.has(rawShootingGroup)
        ? rawShootingGroup
        : null;

    const isAllActiveGroupsCalled =
      maxActiveGroupNumber > 0 && g > maxActiveGroupNumber;

    return {
      round,
      callingGroup,
      calledPlayers,
      standbyGroups,
      shootingGroup,
      isAllActiveGroupsCalled,
    };
  }, [callState, players]);

  // 招集解除時（activeCallGroup === null）は待機バーのみを表示
  if (!resolvedStatus) {
    return (
      <div className="w-full bg-white border border-slate-200/80 rounded-2xl px-4 py-3 shadow-2xs flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span className="text-xs font-bold text-slate-700">
            現在、招集呼出中の組はありません
          </span>
        </div>
        <span className="text-[10px] font-mono text-slate-400">
          リアルタイム連動中
        </span>
      </div>
    );
  }

  const {
    round,
    callingGroup,
    calledPlayers,
    standbyGroups,
    shootingGroup,
    isAllActiveGroupsCalled,
  } = resolvedStatus;

  // 行射中・控え待機中・招集中のすべてが該当なし（終盤送り完了で全組行射終了）の場合
  if (
    callingGroup === null &&
    standbyGroups.length === 0 &&
    shootingGroup === null
  ) {
    return (
      <div className="w-full bg-white border border-slate-200/80 rounded-2xl px-4 py-3 shadow-2xs flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span className="text-xs font-bold text-slate-700">
            {isAllActiveGroupsCalled
              ? `${getStageLabel(round)}の全組進行が完了しました`
              : '現在、招集呼出中の組はありません'}
          </span>
        </div>
        <span className="text-[10px] font-mono text-slate-400">
          リアルタイム連動中
        </span>
      </div>
    );
  }

  const isCallingActive = callingGroup !== null;
  const callingStands =
    callingGroup !== null ? getStandNumbersByGroup(callingGroup) : null;

  return (
    <div
      className={`w-full rounded-2xl p-4 shadow-md space-y-3 animate-in fade-in border-2 ${
        isCallingActive
          ? 'bg-amber-50 border-amber-500'
          : 'bg-sky-50/70 border-sky-400'
      }`}
    >
      <div className="flex items-start sm:items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div
            className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 shadow-2xs ${
              isCallingActive
                ? 'bg-amber-500 text-slate-950 animate-pulse'
                : 'bg-sky-500 text-white'
            }`}
          >
            {isCallingActive ? (
              <BellRing className="w-5 h-5" />
            ) : (
              <Target className="w-5 h-5" />
            )}
          </div>
          <div>
            <div className="flex items-center flex-wrap gap-1.5">
              <span
                className={`text-[10px] font-black px-2 py-0.5 rounded-full ${
                  isCallingActive
                    ? 'bg-slate-900 text-amber-400'
                    : 'bg-slate-900 text-sky-300'
                }`}
              >
                {isCallingActive
                  ? 'ただいま招集中'
                  : isAllActiveGroupsCalled
                    ? '全組招集完了・行射進行中'
                    : '競技進行中'}
              </span>
              <span
                className={`text-xs font-bold ${
                  isCallingActive ? 'text-amber-900' : 'text-sky-900'
                }`}
              >
                {getStageLabel(round)}
              </span>
            </div>
            <h2 className="text-base sm:text-lg font-black text-slate-950 mt-0.5">
              {callingGroup !== null && callingStands
                ? `第 ${callingGroup} 組（第${callingStands[0]}立・第${callingStands[1]}立）の選手は招集所へお集まりください`
                : isAllActiveGroupsCalled
                  ? '全組の招集が完了しました（行射・控え待機が進行中です）'
                  : '現在、招集中の組はありません（行射・控え待機が進行中です）'}
            </h2>
          </div>
        </div>
      </div>

      {/* 連動ステータスミニサマリ（有効出場選手がいる実在組のみ表示） */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <div className="bg-emerald-50/90 border border-emerald-300 rounded-xl px-3 py-2 flex items-center justify-between">
          <span className="text-[11px] font-black text-emerald-900 flex items-center gap-1">
            <Target className="w-3.5 h-3.5 text-emerald-600" /> 行射中
          </span>
          <span className="font-mono text-xs font-black text-emerald-950">
            {shootingGroup !== null ? `第 ${shootingGroup} 組` : '該当なし'}
          </span>
        </div>

        <div className="bg-blue-50/90 border border-blue-300 rounded-xl px-3 py-2 flex items-center justify-between">
          <span className="text-[11px] font-black text-blue-900 flex items-center gap-1">
            <ShieldAlert className="w-3.5 h-3.5 text-blue-600" /> 控え待機中
          </span>
          <span className="font-mono text-xs font-black text-blue-950">
            {standbyGroups.length > 0
              ? standbyGroups.map((sg) => `第 ${sg} 組`).join('・')
              : '該当なし'}
          </span>
        </div>

        <div
          className={`rounded-xl px-3 py-2 flex items-center justify-between border ${
            isCallingActive
              ? 'bg-amber-100/90 border-amber-400'
              : 'bg-slate-100/90 border-slate-300'
          }`}
        >
          <span
            className={`text-[11px] font-black flex items-center gap-1 ${
              isCallingActive ? 'text-amber-950' : 'text-slate-600'
            }`}
          >
            <BellRing
              className={`w-3.5 h-3.5 ${
                isCallingActive ? 'text-amber-700' : 'text-slate-400'
              }`}
            />{' '}
            招集中
          </span>
          <span className="font-mono text-xs font-black text-slate-950">
            {callingGroup !== null
              ? `第 ${callingGroup} 組`
              : isAllActiveGroupsCalled
                ? '招集完了'
                : '該当なし'}
          </span>
        </div>
      </div>

      {/* 対象選手一覧ピル（実在組の招集中のみ表示） */}
      {calledPlayers.length > 0 && (
        <div className="bg-white/90 border border-amber-300 rounded-xl p-3 space-y-1.5">
          <div className="text-[11px] font-bold text-amber-900 flex items-center gap-1">
            <Users className="w-3.5 h-3.5 text-amber-700" />
            招集対象選手（{calledPlayers.length}名）
          </div>
          <div className="flex flex-wrap gap-1.5">
            {calledPlayers.map((p) => (
              <span
                key={p.id}
                className="inline-flex items-center gap-1 text-xs font-bold bg-amber-50/80 border border-amber-200 text-slate-900 px-2.5 py-1 rounded-lg"
              >
                <span className="font-mono text-[10px] text-amber-800 font-black">
                  第{p.standNumber}立-{p.standOrder}番
                </span>
                <span className="font-mono text-[11px] text-slate-500">
                  No.{p.bibNumber}
                </span>
                <span>{p.name}</span>
                <span className="text-[10px] text-slate-500 font-normal">
                  ({p.organization})
                </span>
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
