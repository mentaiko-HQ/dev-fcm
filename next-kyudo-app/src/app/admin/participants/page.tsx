/**
 * 【エントリー選手データ修正・役員シフト編成コンソールページ（構成案A対応版）】
 * /admin/participants パスに対応するページコンポーネント。
 *
 * 役割:
 * - PC・タブレット端末での高効率操作に特化し、画面横幅100%（全幅展開）で表示。
 * - 【選手数無制限対応】ページネーション制限や上限カットを排除し、登録全選手を無制限に表示・個別修正。
 * - 構成案A：3シフト区分（午前＝第1S / 午後前半＝第2S / 午後後半＝第3S＋順位決定戦）それぞれへ
 *   独立した役員役割（見取・進行・的前・招集・記録・カメラマン・運営・無し）を割り当て。
 * - 上部に 7役割 × 3シフト 充足人数マトリクス（画面上の目標人数調整・セルクリック絞り込み・近接組警告付き）を表示。
 * - ヘッダーおよびマトリクス右上から /admin/staff-sheet（印刷・PDF出力専用画面）を別タブで起動可能。
 * - 各選手カードに午前・午後の立順（第N組・第M立・K番）を読み取り専用で併記し、立順衝突を見ながら編成可能。
 * - クイックフィルタ（協力希望者のみ / 3区分未割当のみ / 旧「午後のみ」要再割当のみ）を搭載。
 * - 各選手データのFirestore個別削除機能（確認モーダル・ローディング付き）。
 * - 組番号・立順（射位）の編集UIは排除し、誤操作による立順編成事故を防止（立順編成は /admin/check で実施）。
 *
 * フールプルーフ設計（操作ミス・二重実行・誤削除の入口遮断）:
 * - 差分検知（Dirty判定）により、各項目を変更した選手のみ保存ボタンをアクティブ化。未変更の選手は保存ボタンを非活性化。
 * - アクティブな保存ボタン（未保存の変更）が1件でも存在する場合、全項目のソート操作を完全ロック（disabled）し、意図せぬ並び順変更による誤入力を防止。
 * - 削除ボタン押下時に即座に削除せず、専用の確認モーダルを表示して選手名・ゼッケン番号を明示再確認。
 * - ゼッケン番号の重複をリアルタイムに検知し、重複時は警告表示とともに保存処理をブロック。
 * - 同一シフト・同一役割で組番号差が3組以内（順送り4組拘束範囲内）の担当者を自動検知して警告表示。
 * - 保存時は staffShiftRoles と同時に deriveLegacyStaffFields() で旧 staffRole / staffDutyShift も自動同期。
 *
 * フェイルセーフ設計（障害時の安全縮退）:
 * - useRef による最新基準データ（originalParticipantsMapRef）の保持により、リモート更新時でも編集中（Dirty状態）の選手データを上書きせずローカル入力を保護。
 * - staffShiftRoles 未保存の旧レコードは resolveStaffShiftRoles() により既存設定から自動復元。
 * - 更新・削除処理の例外を捕捉し、通信切断時でもクラッシュせずインラインエラー通知を表示。
 * - 更新時に既存の立順配置データ（standAssignments）やフラグ（isHayaHit, isSokuchu 等）を破壊せず完全に維持。
 */

'use client';

import React, {
  useState,
  useEffect,
  useMemo,
  useCallback,
  useRef,
} from 'react';
import { useRouter } from 'next/navigation';
import {
  collection,
  doc,
  onSnapshot,
  query,
  updateDoc,
  deleteDoc,
  serverTimestamp,
  orderBy,
} from 'firebase/firestore';
import { db, isFirebaseConfigured, isFirestoreAvailable } from '@/lib/firebase';
import {
  Participant,
  StandRoundIndex,
  StaffRoleType,
  ActiveStaffRoleType,
  StaffShiftSlotKey,
  StaffShiftRoles,
  StaffShiftTargetMap,
  ShosaType,
  RankTitleType,
  StandOrderIndex,
  StandAssignment,
  STAFF_ROLE_ORDER,
  ACTIVE_STAFF_ROLES,
  STAFF_SHIFT_SLOTS,
  DEFAULT_STAFF_SHIFT_ROLES,
  DEFAULT_STAFF_SHIFT_TARGETS,
  calculateGroupFromStand,
  sanitizeStandOrder,
  sanitizeStandGroup,
  sanitizeStaffRole,
  sanitizeStaffDutyShift,
  sanitizeStaffShiftRoles,
  resolveStaffShiftRoles,
  deriveLegacyStaffFields,
  isStaffShiftRolesEqual,
  isLegacyStaffDutyShift,
} from '@/types';
import { Button } from '@/components/ui/button';
import {
  ArrowLeft,
  UserCog,
  Save,
  Trash2,
  Loader2,
  CheckCircle2,
  AlertCircle,
  Users,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  Hash,
  AlertTriangle,
  Search,
  Award,
  Sparkles,
  Mail,
  X,
  Lock,
  SlidersHorizontal,
  RotateCcw,
  Filter,
  UserCheck,
  Printer,
  ExternalLink,
} from 'lucide-react';

type SortKey =
  | 'bibNumber'
  | 'name'
  | 'organization'
  | 'shosa'
  | 'rankTitle'
  | 'morningRole'
  | 'afternoonFirstRole'
  | 'afternoonSecondRole';

type SortDirection = 'asc' | 'desc';

type QuickFilterMode = 'ALL' | 'VOLUNTEER' | 'UNASSIGNED' | 'LEGACY';

interface MatrixFilter {
  role: ActiveStaffRoleType;
  slot: StaffShiftSlotKey;
}

const ROLE_PRIORITY: Record<StaffRoleType, number> = {
  見取: 1,
  進行: 2,
  的前: 3,
  招集: 4,
  記録: 5,
  カメラマン: 6,
  運営: 7,
  無し: 8,
};

const PROXIMITY_GROUP_THRESHOLD = 3;

function cloneTargetMap(source: StaffShiftTargetMap): StaffShiftTargetMap {
  return {
    見取: { ...source['見取'] },
    進行: { ...source['進行'] },
    的前: { ...source['的前'] },
    招集: { ...source['招集'] },
    記録: { ...source['記録'] },
    カメラマン: { ...source['カメラマン'] },
    運営: { ...source['運営'] },
  };
}

function getParticipantShiftRoles(p: Participant): StaffShiftRoles {
  return sanitizeStaffShiftRoles(p.staffShiftRoles);
}

function hasAnyAssignedShiftRole(roles: StaffShiftRoles): boolean {
  return (
    roles.morning !== '無し' ||
    roles.afternoonFirst !== '無し' ||
    roles.afternoonSecond !== '無し'
  );
}

function formatStandLabel(assignment: StandAssignment | undefined): string {
  if (!assignment || assignment.standGroup === null) {
    return '未割当';
  }
  const groupNum = calculateGroupFromStand(assignment.standGroup);
  const orderText =
    assignment.standOrder !== null ? `${assignment.standOrder}番` : '射位未定';
  return `第${groupNum}組（第${assignment.standGroup}立）${orderText}`;
}

function getSlotGroupNumber(
  p: Participant,
  slot: StaffShiftSlotKey,
): number | null {
  const standNum =
    slot === 'morning'
      ? (p.standAssignments[1]?.standGroup ?? null)
      : (p.standAssignments[2]?.standGroup ??
        p.standAssignments[3]?.standGroup ??
        null);
  if (standNum === null || standNum <= 0) return null;
  return calculateGroupFromStand(standNum);
}

/**
 * 選手の編集対象プロパティが元データと一致しているかを判定するヘルパー関数
 */
function isParticipantUnchanged(
  current: Participant,
  original: Participant,
): boolean {
  return (
    current.bibNumber === original.bibNumber &&
    current.name.trim() === original.name.trim() &&
    current.nameKana.trim() === original.nameKana.trim() &&
    current.organization.trim() === original.organization.trim() &&
    current.shosa === original.shosa &&
    current.rankTitle === original.rankTitle &&
    current.staffRole === original.staffRole &&
    current.staffDutyShift === original.staffDutyShift &&
    isStaffShiftRolesEqual(current.staffShiftRoles, original.staffShiftRoles) &&
    Boolean(current.needsSupport) === Boolean(original.needsSupport) &&
    current.notes.trim() === original.notes.trim()
  );
}

export default function ParticipantsManagementPage() {
  const router = useRouter();

  const isDbReady = isFirebaseConfigured && isFirestoreAvailable(db);

  // 画面編集用ステート
  const [participants, setParticipants] = useState<Participant[]>([]);

  // 基準データ管理（useRefで最新値を保持し、useEffectの依存関係を安定化）
  const originalParticipantsMapRef = useRef(new Map<string, Participant>());
  const [originalParticipantsMap, setOriginalParticipantsMap] = useState(
    () => new Map<string, Participant>(),
  );

  // 目標人数マトリクス調整ステート
  const [targetCounts, setTargetCounts] = useState<StaffShiftTargetMap>(() =>
    cloneTargetMap(DEFAULT_STAFF_SHIFT_TARGETS),
  );
  const [isEditingTargets, setIsEditingTargets] = useState<boolean>(false);

  // フィルタ・検索・ソート状態
  const [matrixFilter, setMatrixFilter] = useState<MatrixFilter | null>(null);
  const [quickFilter, setQuickFilter] = useState<QuickFilterMode>('ALL');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [sortKey, setSortKey] = useState<SortKey>('bibNumber');
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');

  // 非同期処理・通知ステート
  const [isLoading, setIsLoading] = useState<boolean>(() => isDbReady);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Participant | null>(null);
  const [successMessage, setSuccessMessage] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string>(() =>
    !isDbReady
      ? 'Firebaseデータベースに接続されていません。設定を確認してください。'
      : '',
  );

  /**
   * 役員シフト表（印刷・PDF出力専用画面）を別タブで開く
   */
  const handleOpenStaffSheet = useCallback(() => {
    window.open('/admin/staff-sheet', '_blank', 'noopener,noreferrer');
  }, []);

  // Firestore entries コレクションのリアルタイム同期（全件・無制限）
  useEffect(() => {
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) {
      return;
    }

    const q = query(collection(db, 'entries'), orderBy('bibNumber', 'asc'));
    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const loaded: Participant[] = [];
        const loadedMap = new Map<string, Participant>();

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

          const resolvedRole = sanitizeStaffRole(raw.staffRole);
          const resolvedShift = sanitizeStaffDutyShift(raw.staffDutyShift);
          const resolvedShiftRoles = resolveStaffShiftRoles(
            raw.staffShiftRoles,
            resolvedRole,
            resolvedShift,
          );

          const item: Participant = {
            id: docSnap.id,
            bibNumber:
              typeof raw.bibNumber === 'number'
                ? raw.bibNumber
                : Number(raw.bibNumber) || 1,
            name: typeof raw.name === 'string' ? raw.name : '選手名未設定',
            nameKana: typeof raw.nameKana === 'string' ? raw.nameKana : '',
            organization:
              typeof raw.organization === 'string' ? raw.organization : '',
            shosa: raw.shosa === '襷掛け' ? '襷掛け' : '肌脱ぎ',
            rankTitle:
              raw.rankTitle === '称号を取得している' ||
              raw.rankTitle === '段位は四段以上' ||
              raw.rankTitle === '段位は三段以下'
                ? raw.rankTitle
                : '段位は三段以下',
            staffRole: resolvedRole,
            staffDutyShift: resolvedShift,
            staffShiftRoles: resolvedShiftRoles,
            checkInStatus: raw.checkInStatus || 'UNCHECKED',
            checkInAt: typeof raw.checkInAt === 'number' ? raw.checkInAt : null,
            isStaffVolunteer: Boolean(raw.isStaffVolunteer),
            needsSupport: Boolean(raw.needsSupport),
            standAssignments: safeAssignments,
            progressStatus: raw.progressStatus || 'WAITING',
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
            enkinRank: typeof raw.enkinRank === 'number' ? raw.enkinRank : null,
            finalRank: typeof raw.finalRank === 'number' ? raw.finalRank : null,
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
          };

          loaded.push(item);
          loadedMap.set(item.id, {
            ...item,
            staffShiftRoles: { ...resolvedShiftRoles },
          });
        });

        // 更新前の基準Mapを退避してDirty判定を正確に維持
        const prevOriginalMap = originalParticipantsMapRef.current;

        // 基準Mapの同期
        originalParticipantsMapRef.current = loadedMap;
        setOriginalParticipantsMap(loadedMap);

        // フェイルセーフ: 編集中（Dirty状態）の選手データは上書きせずローカル入力を保護
        setParticipants((prev) => {
          if (prev.length === 0) return loaded;

          return loaded.map((remoteItem) => {
            const localItem = prev.find((p) => p.id === remoteItem.id);
            if (!localItem) return remoteItem;

            const prevOriginal = prevOriginalMap.get(remoteItem.id);
            if (
              prevOriginal &&
              !isParticipantUnchanged(localItem, prevOriginal)
            ) {
              return localItem;
            }

            return remoteItem;
          });
        });

        setIsLoading(false);
      },
      (err) => {
        console.error('【Firestore購読エラー】:', err);
        setErrorMessage('参加者データの読み込みに失敗しました。');
        setIsLoading(false);
      },
    );

    return () => unsubscribe();
  }, [isDbReady]);

  /**
   * 各行の変更有無（Dirty判定）
   */
  const checkIsDirty = useCallback(
    (participant: Participant): boolean => {
      const original = originalParticipantsMap.get(participant.id);
      if (!original) return false;
      return !isParticipantUnchanged(participant, original);
    },
    [originalParticipantsMap],
  );

  /**
   * 未保存の変更がある選手が1名以上存在するかどうか
   */
  const hasUnsavedChanges = useMemo(() => {
    return participants.some((p) => checkIsDirty(p));
  }, [participants, checkIsDirty]);

  // 重複ゼッケン番号の検知
  const duplicateBibNumbers = useMemo(() => {
    const counts = new Map<number, number>();
    participants.forEach((p) => {
      counts.set(p.bibNumber, (counts.get(p.bibNumber) || 0) + 1);
    });
    const duplicates = new Set<number>();
    counts.forEach((count, bib) => {
      if (count > 1) {
        duplicates.add(bib);
      }
    });
    return duplicates;
  }, [participants]);

  // クイックフィルタ用件数集計
  const quickFilterCounts = useMemo(() => {
    let volunteer = 0;
    let unassigned = 0;
    let legacy = 0;

    participants.forEach((p) => {
      const roles = getParticipantShiftRoles(p);
      if (p.isStaffVolunteer) volunteer += 1;
      if (!hasAnyAssignedShiftRole(roles)) unassigned += 1;
      if (isLegacyStaffDutyShift(p.staffDutyShift)) legacy += 1;
    });

    return { volunteer, unassigned, legacy };
  }, [participants]);

  // 構成案A：7役割 × 3シフト 充足集計 ＆ 近接組（前後4組以内）競合検知
  const matrixAnalytics = useMemo(() => {
    const counts: StaffShiftTargetMap = {
      見取: { morning: 0, afternoonFirst: 0, afternoonSecond: 0 },
      進行: { morning: 0, afternoonFirst: 0, afternoonSecond: 0 },
      的前: { morning: 0, afternoonFirst: 0, afternoonSecond: 0 },
      招集: { morning: 0, afternoonFirst: 0, afternoonSecond: 0 },
      記録: { morning: 0, afternoonFirst: 0, afternoonSecond: 0 },
      カメラマン: { morning: 0, afternoonFirst: 0, afternoonSecond: 0 },
      運営: { morning: 0, afternoonFirst: 0, afternoonSecond: 0 },
    };

    const slotTotals: Record<StaffShiftSlotKey, number> = {
      morning: 0,
      afternoonFirst: 0,
      afternoonSecond: 0,
    };

    const cellMembers = new Map<string, Participant[]>();

    participants.forEach((p) => {
      const roles = getParticipantShiftRoles(p);
      STAFF_SHIFT_SLOTS.forEach(({ key }) => {
        const assignedRole = roles[key];
        if (assignedRole !== '無し') {
          counts[assignedRole][key] += 1;
          slotTotals[key] += 1;
          const cellKey = `${assignedRole}:${key}`;
          const list = cellMembers.get(cellKey) ?? [];
          list.push(p);
          cellMembers.set(cellKey, list);
        }
      });
    });

    // 近接組（組差が3組以内＝順送り4組範囲）競合ペアの抽出
    const cellConflicts = new Map<string, string[]>();
    const participantSlotConflicts = new Map<string, string[]>();

    cellMembers.forEach((members, cellKey) => {
      const [, slotStr] = cellKey.split(':');
      const slot = slotStr as StaffShiftSlotKey;
      const withGroup = members
        .map((m) => ({
          participant: m,
          group: getSlotGroupNumber(m, slot),
        }))
        .filter(
          (entry): entry is { participant: Participant; group: number } =>
            entry.group !== null,
        );

      for (let i = 0; i < withGroup.length; i++) {
        for (let j = i + 1; j < withGroup.length; j++) {
          const a = withGroup[i];
          const b = withGroup[j];
          const diff = Math.abs(a.group - b.group);
          if (diff <= PROXIMITY_GROUP_THRESHOLD) {
            const pairLabel = `第${a.group}組(${a.participant.name})と第${b.group}組(${b.participant.name})`;
            const existingCell = cellConflicts.get(cellKey) ?? [];
            existingCell.push(pairLabel);
            cellConflicts.set(cellKey, existingCell);

            const keyA = `${a.participant.id}:${slot}`;
            const listA = participantSlotConflicts.get(keyA) ?? [];
            listA.push(`第${b.group}組 ${b.participant.name}`);
            participantSlotConflicts.set(keyA, listA);

            const keyB = `${b.participant.id}:${slot}`;
            const listB = participantSlotConflicts.get(keyB) ?? [];
            listB.push(`第${a.group}組 ${a.participant.name}`);
            participantSlotConflicts.set(keyB, listB);
          }
        }
      }
    });

    return {
      counts,
      slotTotals,
      cellConflicts,
      participantSlotConflicts,
    };
  }, [participants]);

  // 目標人数のシフト別合計
  const targetSlotTotals = useMemo(() => {
    const totals: Record<StaffShiftSlotKey, number> = {
      morning: 0,
      afternoonFirst: 0,
      afternoonSecond: 0,
    };
    ACTIVE_STAFF_ROLES.forEach((role) => {
      STAFF_SHIFT_SLOTS.forEach(({ key }) => {
        totals[key] += targetCounts[role][key];
      });
    });
    return totals;
  }, [targetCounts]);

  // フィルタリングおよびソート（全件・無制限対象）
  const filteredAndSortedParticipants = useMemo(() => {
    const filtered = participants.filter((p) => {
      const roles = getParticipantShiftRoles(p);

      if (matrixFilter) {
        if (roles[matrixFilter.slot] !== matrixFilter.role) {
          return false;
        }
      }

      if (quickFilter === 'VOLUNTEER' && !p.isStaffVolunteer) {
        return false;
      }
      if (quickFilter === 'UNASSIGNED' && hasAnyAssignedShiftRole(roles)) {
        return false;
      }
      if (
        quickFilter === 'LEGACY' &&
        !isLegacyStaffDutyShift(p.staffDutyShift)
      ) {
        return false;
      }

      if (!searchTerm.trim()) return true;
      const term = searchTerm.trim().toLowerCase();
      return (
        p.name.toLowerCase().includes(term) ||
        p.nameKana.toLowerCase().includes(term) ||
        p.organization.toLowerCase().includes(term) ||
        p.bibNumber.toString().includes(term) ||
        p.representativeName.toLowerCase().includes(term) ||
        p.representativeEmail.toLowerCase().includes(term) ||
        p.notes.toLowerCase().includes(term) ||
        roles.morning.toLowerCase().includes(term) ||
        roles.afternoonFirst.toLowerCase().includes(term) ||
        roles.afternoonSecond.toLowerCase().includes(term)
      );
    });

    filtered.sort((a, b) => {
      let comparison = 0;
      const rolesA = getParticipantShiftRoles(a);
      const rolesB = getParticipantShiftRoles(b);

      switch (sortKey) {
        case 'bibNumber':
          comparison = a.bibNumber - b.bibNumber;
          break;
        case 'name':
          comparison = a.nameKana.localeCompare(b.nameKana, 'ja');
          break;
        case 'organization':
          comparison = a.organization.localeCompare(b.organization, 'ja');
          break;
        case 'shosa':
          comparison = a.shosa.localeCompare(b.shosa, 'ja');
          break;
        case 'rankTitle':
          comparison = a.rankTitle.localeCompare(b.rankTitle, 'ja');
          break;
        case 'morningRole':
          comparison =
            (ROLE_PRIORITY[rolesA.morning] ?? 99) -
            (ROLE_PRIORITY[rolesB.morning] ?? 99);
          break;
        case 'afternoonFirstRole':
          comparison =
            (ROLE_PRIORITY[rolesA.afternoonFirst] ?? 99) -
            (ROLE_PRIORITY[rolesB.afternoonFirst] ?? 99);
          break;
        case 'afternoonSecondRole':
          comparison =
            (ROLE_PRIORITY[rolesA.afternoonSecond] ?? 99) -
            (ROLE_PRIORITY[rolesB.afternoonSecond] ?? 99);
          break;
        default:
          comparison = a.bibNumber - b.bibNumber;
          break;
      }

      if (comparison === 0) {
        comparison = a.bibNumber - b.bibNumber;
      }

      return sortDirection === 'asc' ? comparison : -comparison;
    });

    return filtered;
  }, [
    participants,
    matrixFilter,
    quickFilter,
    searchTerm,
    sortKey,
    sortDirection,
  ]);

  /**
   * 目標人数セルの値更新
   */
  const handleChangeTargetCount = (
    role: ActiveStaffRoleType,
    slot: StaffShiftSlotKey,
    rawVal: string,
  ) => {
    const parsed = parseInt(rawVal, 10);
    const safeNum = isNaN(parsed) ? 0 : Math.max(0, Math.min(20, parsed));
    setTargetCounts((prev) => ({
      ...prev,
      [role]: {
        ...prev[role],
        [slot]: safeNum,
      },
    }));
  };

  /**
   * マトリクスセルクリックによる絞り込みトグル
   */
  const handleToggleMatrixFilter = (
    role: ActiveStaffRoleType,
    slot: StaffShiftSlotKey,
  ) => {
    setMatrixFilter((prev) => {
      if (prev && prev.role === role && prev.slot === slot) {
        return null;
      }
      return { role, slot };
    });
  };

  /**
   * ソート切り替えハンドラー（フールプルーフ: 未保存時は操作を遮断）
   */
  const handleToggleSort = (key: SortKey) => {
    if (hasUnsavedChanges) return;

    if (sortKey === key) {
      setSortDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDirection('asc');
    }
  };

  const handleChangeBibNumber = (id: string, rawVal: string) => {
    const num = parseInt(rawVal, 10);
    const validBib = isNaN(num) || num < 1 ? 1 : num;

    setParticipants((prev) =>
      prev.map((p) => (p.id === id ? { ...p, bibNumber: validBib } : p)),
    );
  };

  const handleChangeField = (
    id: string,
    field: 'name' | 'nameKana' | 'organization' | 'notes',
    value: string,
  ) => {
    setParticipants((prev) =>
      prev.map((p) => (p.id === id ? { ...p, [field]: value } : p)),
    );
  };

  const handleChangeSelectField = (
    id: string,
    field: 'shosa' | 'rankTitle' | 'needsSupport',
    value: unknown,
  ) => {
    setParticipants((prev) =>
      prev.map((p) => (p.id === id ? { ...p, [field]: value } : p)),
    );
  };

  /**
   * 構成案A：シフト枠ごとの役割変更ハンドラー
   * 変更と同時に旧互換フィールド（staffRole / staffDutyShift）も代表値へ同期する
   */
  const handleChangeShiftRole = (
    id: string,
    slot: StaffShiftSlotKey,
    role: StaffRoleType,
  ) => {
    setParticipants((prev) =>
      prev.map((p) => {
        if (p.id !== id) return p;
        const nextShiftRoles: StaffShiftRoles = {
          ...getParticipantShiftRoles(p),
          [slot]: role,
        };
        const derivedLegacy = deriveLegacyStaffFields(nextShiftRoles);
        return {
          ...p,
          staffShiftRoles: nextShiftRoles,
          staffRole: derivedLegacy.staffRole,
          staffDutyShift: derivedLegacy.staffDutyShift,
        };
      }),
    );
  };

  /**
   * 3区分すべての役割を一括クリア（旧「午後のみ」要再割当の解除にも使用）
   */
  const handleClearAllShiftRoles = (id: string) => {
    setParticipants((prev) =>
      prev.map((p) => {
        if (p.id !== id) return p;
        return {
          ...p,
          staffShiftRoles: { ...DEFAULT_STAFF_SHIFT_ROLES },
          staffRole: '無し',
          staffDutyShift: '無し',
        };
      }),
    );
  };

  /**
   * 選手個別保存ハンドラー
   */
  const handleUpdateParticipant = async (participant: Participant) => {
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) return;

    if (duplicateBibNumbers.has(participant.bibNumber)) {
      setErrorMessage(
        `ゼッケンNo.${participant.bibNumber} が他の選手と重複しています。一意の番号に修正してください。`,
      );
      return;
    }

    if (!participant.name.trim()) {
      setErrorMessage(
        `ゼッケンNo.${participant.bibNumber} の選手氏名が入力されていません。`,
      );
      return;
    }

    setSavingId(participant.id);
    setErrorMessage('');

    try {
      const safeShiftRoles = getParticipantShiftRoles(participant);
      const derivedLegacy = deriveLegacyStaffFields(safeShiftRoles);

      const docRef = doc(db, 'entries', participant.id);
      await updateDoc(docRef, {
        bibNumber: participant.bibNumber,
        name: participant.name.trim(),
        nameKana: participant.nameKana.trim(),
        organization: participant.organization.trim(),
        shosa: participant.shosa,
        rankTitle: participant.rankTitle,
        needsSupport: participant.needsSupport,
        staffRole: derivedLegacy.staffRole,
        staffDutyShift: derivedLegacy.staffDutyShift,
        staffShiftRoles: safeShiftRoles,
        notes: participant.notes.trim(),
        updatedAt: serverTimestamp(),
      });

      const updatedParticipant: Participant = {
        ...participant,
        name: participant.name.trim(),
        nameKana: participant.nameKana.trim(),
        organization: participant.organization.trim(),
        staffRole: derivedLegacy.staffRole,
        staffDutyShift: derivedLegacy.staffDutyShift,
        staffShiftRoles: { ...safeShiftRoles },
        notes: participant.notes.trim(),
      };

      originalParticipantsMapRef.current.set(
        participant.id,
        updatedParticipant,
      );
      setOriginalParticipantsMap(new Map(originalParticipantsMapRef.current));

      setSuccessMessage(
        `ゼッケンNo.${participant.bibNumber} ${participant.name} 選手の登録・役員シフト情報を更新しました。`,
      );
      setTimeout(() => setSuccessMessage(''), 2500);
    } catch (err: unknown) {
      console.error('【選手情報更新エラー】:', err);
      setErrorMessage(
        '更新に失敗しました。通信環境やFirestoreルールを確認してください。',
      );
    } finally {
      setSavingId(null);
    }
  };

  /**
   * 選手削除実行ハンドラー
   */
  const handleConfirmDelete = async () => {
    if (!deleteTarget || !isFirebaseConfigured || !isFirestoreAvailable(db))
      return;

    setDeletingId(deleteTarget.id);
    setErrorMessage('');

    try {
      const docRef = doc(db, 'entries', deleteTarget.id);
      await deleteDoc(docRef);

      originalParticipantsMapRef.current.delete(deleteTarget.id);
      setOriginalParticipantsMap(new Map(originalParticipantsMapRef.current));

      setSuccessMessage(
        `ゼッケンNo.${deleteTarget.bibNumber} ${deleteTarget.name} 選手のデータを削除しました。`,
      );
      setTimeout(() => setSuccessMessage(''), 2500);
      setDeleteTarget(null);
    } catch (err: unknown) {
      console.error('【選手削除エラー】:', err);
      setErrorMessage('削除処理に失敗しました。通信環境を確認してください。');
    } finally {
      setDeletingId(null);
    }
  };

  if (isLoading) {
    return (
      <div className="min-h-[60vh] flex flex-col items-center justify-center p-8 text-slate-500 w-full">
        <Loader2 className="w-8 h-8 animate-spin mb-2 text-slate-900" />
        <span className="text-xs font-mono font-bold">
          参加選手データを取得中...
        </span>
      </div>
    );
  }

  const activeMatrixSlotMeta = matrixFilter
    ? STAFF_SHIFT_SLOTS.find((s) => s.key === matrixFilter.slot)
    : null;

  return (
    <main className="p-4 sm:p-6 lg:p-8 space-y-6 w-full text-slate-900">
      {/* ヘッダー */}
      <div className="w-full flex flex-col md:flex-row md:items-center justify-between gap-4 bg-white border border-slate-200/80 p-6 rounded-2xl shadow-sm">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <span className="text-xs font-bold bg-slate-900 text-white px-3 py-1 rounded-full flex items-center gap-1 shadow-2xs">
              <UserCog className="w-3.5 h-3.5 text-amber-400" />{' '}
              参加者名簿・役員編成
            </span>
            <span className="text-xs font-semibold text-slate-600 bg-slate-100 px-2.5 py-0.5 rounded-md">
              3区分シフト個別役割割当（構成案A）
            </span>
          </div>
          <h1 className="text-xl md:text-2xl font-black text-slate-900 flex items-center gap-2 pt-1">
            <Users className="w-6 h-6 text-slate-700" />
            エントリー参加選手・3区分役員シフト編成コンソール
          </h1>
          <p className="text-xs text-slate-500 font-medium">
            選手属性の修正と、午前（第1S）・午後前半（第2S）・午後後半（第3S＋順位決定戦）それぞれの役員役割割当を立順と照合しながら行えます。（※立順編集は「/admin/check」で実施）
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start md:self-auto">
          <Button
            type="button"
            onClick={handleOpenStaffSheet}
            className="text-xs bg-slate-900 hover:bg-slate-800 text-white font-bold h-9 px-3.5 rounded-xl shadow-xs"
            title="会場掲示・配布用の役員シフト表（/admin/staff-sheet）を別タブで開きます"
          >
            <Printer className="w-3.5 h-3.5 mr-1.5 text-amber-400" />
            シフト表印刷・PDF
            <ExternalLink className="w-3 h-3 ml-1" />
          </Button>

          <Button
            type="button"
            variant="outline"
            onClick={() => router.push('/admin')}
            className="text-xs bg-white border-slate-200 text-slate-700 hover:bg-slate-50 font-bold h-9"
          >
            <ArrowLeft className="w-3.5 h-3.5 mr-1" />
            本部ダッシュボードへ戻る
          </Button>
        </div>
      </div>

      {/* 通知バナー群 */}
      {successMessage && (
        <div className="w-full p-3.5 bg-emerald-50 border border-emerald-200 rounded-xl text-emerald-800 text-xs font-bold flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>{successMessage}</span>
        </div>
      )}

      {errorMessage && (
        <div className="w-full p-3.5 bg-red-50 border border-red-200 rounded-xl text-red-700 text-xs font-bold flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 text-red-600" />
          <span>{errorMessage}</span>
        </div>
      )}

      {quickFilterCounts.legacy > 0 && (
        <div className="w-full p-4 bg-orange-50 border border-orange-300 rounded-xl text-orange-950 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-2xs">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-orange-600 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <p className="font-bold text-orange-900">
                旧シフト区分「午後のみ（要再割当）」の選手が{' '}
                {quickFilterCounts.legacy} 名残っています
              </p>
              <p className="text-[11px] text-orange-800">
                各選手カードの「午後前半」「午後後半」へ役割を割り当てて保存（または「全枠クリア」→保存）すると要再割当が解消されます。
              </p>
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              setQuickFilter((prev) => (prev === 'LEGACY' ? 'ALL' : 'LEGACY'))
            }
            className={`text-xs font-bold h-8 px-3 rounded-lg shrink-0 ${
              quickFilter === 'LEGACY'
                ? 'bg-orange-600 text-white border-orange-600 hover:bg-orange-700'
                : 'bg-white text-orange-900 border-orange-300 hover:bg-orange-100'
            }`}
          >
            {quickFilter === 'LEGACY'
              ? '全選手表示に戻す'
              : `要再割当のみ表示 (${quickFilterCounts.legacy}名)`}
          </Button>
        </div>
      )}

      {hasUnsavedChanges && (
        <div className="w-full p-3.5 bg-amber-50 border border-amber-300 rounded-xl text-amber-950 text-xs font-bold flex items-center gap-2 shadow-2xs">
          <Lock className="w-4 h-4 text-amber-700 shrink-0" />
          <span>
            未保存の修正内容があります。誤入力を防ぐため、変更を「保存」するまで項目のソート機能は一時的に無効化されています。
          </span>
        </div>
      )}

      {duplicateBibNumbers.size > 0 && (
        <div className="w-full p-4 bg-red-50 border border-red-200 rounded-xl text-red-900 text-xs flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <p className="font-bold text-red-800">
              ゼッケン番号の重複を検知しました（重複番号:{' '}
              {Array.from(duplicateBibNumbers).join(', ')}）
            </p>
            <p className="text-[11px] text-red-700">
              同一のゼッケン番号を持つ選手は保存できません。それぞれ一意の番号に修正してください。
            </p>
          </div>
        </div>
      )}

      {/* 上部：7役割 × 3シフト 充足人数マトリクス */}
      <section className="w-full bg-white border border-slate-200/80 p-5 rounded-2xl shadow-sm space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-slate-100 pb-3">
          <div className="space-y-0.5">
            <h2 className="text-sm font-black text-slate-900 flex items-center gap-2">
              <SlidersHorizontal className="w-4 h-4 text-slate-700" />
              役割 × シフト 充足人数マトリクス（セルクリックで担当者絞り込み）
            </h2>
            <p className="text-[11px] text-slate-500">
              各セルは「現在割当数 /
              目標人数」。同一シフト・同一役割内で組差が3組以内の場合は「近接組」警告を表示します。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleOpenStaffSheet}
              className="text-xs h-8 px-3 font-bold border-slate-300 text-slate-800 hover:bg-slate-50 rounded-lg"
              title="現在の編成内容でシフト表（印刷・PDF用）を別タブで開きます"
            >
              <Printer className="w-3.5 h-3.5 mr-1 text-slate-600" />
              シフト表印刷・PDF
              <ExternalLink className="w-3 h-3 ml-1 text-slate-500" />
            </Button>
            {isEditingTargets && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() =>
                  setTargetCounts(cloneTargetMap(DEFAULT_STAFF_SHIFT_TARGETS))
                }
                className="text-xs h-8 px-3 font-bold border-slate-300 text-slate-700 hover:bg-slate-50 rounded-lg"
              >
                <RotateCcw className="w-3.5 h-3.5 mr-1" />
                標準値に戻す
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant={isEditingTargets ? 'default' : 'outline'}
              onClick={() => setIsEditingTargets((prev) => !prev)}
              className={`text-xs h-8 px-3 font-bold rounded-lg ${
                isEditingTargets
                  ? 'bg-slate-900 text-white hover:bg-slate-800'
                  : 'border-slate-300 text-slate-700 hover:bg-slate-50'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5 mr-1" />
              {isEditingTargets ? '目標人数の調整を完了' : '目標人数を調整'}
            </Button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs border-collapse">
            <thead>
              <tr className="bg-slate-50 border-y border-slate-200 text-slate-700">
                <th className="py-2.5 px-3 text-left font-black w-32">
                  役員役割
                </th>
                {STAFF_SHIFT_SLOTS.map((slot) => (
                  <th
                    key={slot.key}
                    className="py-2.5 px-3 text-center font-black min-w-[160px]"
                  >
                    <div>{slot.shortLabel}</div>
                    <div className="text-[10px] font-medium text-slate-500">
                      {slot.description}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {ACTIVE_STAFF_ROLES.map((role) => (
                <tr key={role} className="hover:bg-slate-50/60">
                  <td className="py-2 px-3 font-black text-slate-900 bg-slate-50/40">
                    {role}
                  </td>
                  {STAFF_SHIFT_SLOTS.map((slot) => {
                    const currentCount = matrixAnalytics.counts[role][slot.key];
                    const targetCount = targetCounts[role][slot.key];
                    const cellKey = `${role}:${slot.key}`;
                    const conflicts =
                      matrixAnalytics.cellConflicts.get(cellKey) ?? [];
                    const isSelected =
                      matrixFilter?.role === role &&
                      matrixFilter?.slot === slot.key;

                    const statusStyle =
                      currentCount < targetCount
                        ? 'bg-red-50 border-red-200 text-red-900 hover:bg-red-100/80'
                        : currentCount === targetCount
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-900 hover:bg-emerald-100/80'
                          : 'bg-sky-50 border-sky-200 text-sky-900 hover:bg-sky-100/80';

                    return (
                      <td key={slot.key} className="p-1.5 text-center">
                        <div className="flex flex-col items-center gap-1">
                          <button
                            type="button"
                            onClick={() =>
                              handleToggleMatrixFilter(role, slot.key)
                            }
                            title={
                              conflicts.length > 0
                                ? `クリックで絞り込み / 近接組注意: ${conflicts.join(' / ')}`
                                : `${slot.label}の「${role}」担当者で絞り込み`
                            }
                            className={`w-full py-1.5 px-2.5 rounded-xl border transition-all flex items-center justify-center gap-1.5 font-mono font-black ${statusStyle} ${
                              isSelected
                                ? 'ring-2 ring-slate-900 shadow-xs'
                                : ''
                            }`}
                          >
                            <span className="text-sm">{currentCount}</span>
                            <span className="text-[11px] opacity-60">/</span>
                            <span className="text-xs opacity-80">
                              {targetCount}
                            </span>
                            {conflicts.length > 0 && (
                              <span className="ml-1 inline-flex items-center gap-0.5 text-[9px] font-sans font-black bg-amber-200 text-amber-950 px-1.5 py-0.5 rounded-full">
                                <AlertTriangle className="w-2.5 h-2.5" />
                                近接組
                              </span>
                            )}
                          </button>

                          {isEditingTargets && (
                            <div className="flex items-center justify-center gap-1 text-[10px] text-slate-600">
                              <span>目標:</span>
                              <input
                                type="number"
                                min={0}
                                max={20}
                                value={targetCount}
                                onChange={(e) =>
                                  handleChangeTargetCount(
                                    role,
                                    slot.key,
                                    e.target.value,
                                  )
                                }
                                className="w-14 px-1.5 py-0.5 text-center font-mono font-bold bg-white border border-slate-300 rounded-md text-slate-900 focus:border-slate-900 outline-none"
                              />
                              <span>名</span>
                            </div>
                          )}
                        </div>
                      </td>
                    );
                  })}
                </tr>
              ))}
              <tr className="bg-slate-100/80 border-t-2 border-slate-200 font-black">
                <td className="py-2.5 px-3 text-slate-800">合計（延べ枠）</td>
                {STAFF_SHIFT_SLOTS.map((slot) => (
                  <td
                    key={slot.key}
                    className="py-2.5 px-3 text-center font-mono text-slate-900"
                  >
                    {matrixAnalytics.slotTotals[slot.key]} /{' '}
                    {targetSlotTotals[slot.key]} 名
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>

        {/* 凡例 ＆ マトリクス絞り込み解除チップ */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px]">
          <div className="flex flex-wrap items-center gap-2 text-slate-600 font-medium">
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-2.5 rounded-full bg-red-400" />
              不足
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-500" />
              充足
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-2.5 rounded-full bg-sky-500" />
              余裕（目標超過）
            </span>
          </div>

          {matrixFilter && activeMatrixSlotMeta && (
            <div className="inline-flex items-center gap-2 bg-slate-900 text-white px-3 py-1 rounded-full font-bold">
              <span>
                マトリクス絞り込み中: {activeMatrixSlotMeta.label} ×{' '}
                {matrixFilter.role}
              </span>
              <button
                type="button"
                onClick={() => setMatrixFilter(null)}
                className="hover:text-amber-300 transition-colors"
                title="マトリクス絞り込みを解除"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>
      </section>

      {/* 中段：検索・クイックフィルタ・ソートバー */}
      <div className="w-full bg-white border border-slate-200/80 p-5 rounded-2xl shadow-sm space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-slate-100 pb-3">
          <div className="relative flex-1 max-w-lg">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="選手名・ふりがな・所属・担当者名・メール・ゼッケン・役割・備考で検索..."
              className="w-full pl-9 pr-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 placeholder:text-slate-400 outline-none focus:bg-white focus:border-slate-900 font-medium transition-colors"
            />
          </div>

          {/* クイックフィルタボタン群 */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-bold text-slate-500 flex items-center gap-1 mr-1">
              <Filter className="w-3.5 h-3.5" /> 抽出:
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setQuickFilter('ALL')}
              className={`text-xs h-8 px-3 font-bold rounded-lg ${
                quickFilter === 'ALL'
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              全員 ({participants.length})
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setQuickFilter('VOLUNTEER')}
              className={`text-xs h-8 px-3 font-bold rounded-lg ${
                quickFilter === 'VOLUNTEER'
                  ? 'bg-amber-500 text-slate-950 border-amber-500'
                  : 'bg-amber-50/70 text-amber-900 border-amber-200 hover:bg-amber-100'
              }`}
            >
              <UserCheck className="w-3.5 h-3.5 mr-1" />
              協力希望 ({quickFilterCounts.volunteer})
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setQuickFilter('UNASSIGNED')}
              className={`text-xs h-8 px-3 font-bold rounded-lg ${
                quickFilter === 'UNASSIGNED'
                  ? 'bg-slate-700 text-white border-slate-700'
                  : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              3区分未割当 ({quickFilterCounts.unassigned})
            </Button>
            {quickFilterCounts.legacy > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setQuickFilter('LEGACY')}
                className={`text-xs h-8 px-3 font-bold rounded-lg ${
                  quickFilter === 'LEGACY'
                    ? 'bg-orange-600 text-white border-orange-600'
                    : 'bg-orange-50 text-orange-900 border-orange-300 hover:bg-orange-100'
                }`}
              >
                要再割当 ({quickFilterCounts.legacy})
              </Button>
            )}
            <span className="text-[11px] font-mono text-slate-500 ml-2 shrink-0">
              表示:{' '}
              <strong className="text-slate-900 font-bold">
                {filteredAndSortedParticipants.length}
              </strong>{' '}
              / {participants.length} 名
            </span>
          </div>
        </div>

        {/* ソート切り替えバー */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
              <ArrowUpDown className="w-4 h-4 text-slate-700" />
              項目ソート切り替え
              {hasUnsavedChanges && (
                <span className="text-[10px] text-amber-800 font-normal ml-2 flex items-center gap-1">
                  <Lock className="w-3 h-3 text-amber-700" />{' '}
                  （未保存の変更があるためロック中）
                </span>
              )}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={hasUnsavedChanges}
              onClick={() => handleToggleSort('bibNumber')}
              className={`text-xs h-8 px-3 font-bold transition-all rounded-lg ${
                hasUnsavedChanges
                  ? 'opacity-40 cursor-not-allowed bg-slate-100 text-slate-400 border-slate-200'
                  : sortKey === 'bibNumber'
                    ? 'bg-slate-900 text-white border-slate-900 shadow-2xs'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              <Hash className="w-3.5 h-3.5 mr-1" />
              ゼッケン
              {sortKey === 'bibNumber' &&
                (sortDirection === 'asc' ? (
                  <ArrowUp className="w-3.5 h-3.5 ml-1" />
                ) : (
                  <ArrowDown className="w-3.5 h-3.5 ml-1" />
                ))}
            </Button>

            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={hasUnsavedChanges}
              onClick={() => handleToggleSort('name')}
              className={`text-xs h-8 px-3 font-bold transition-all rounded-lg ${
                hasUnsavedChanges
                  ? 'opacity-40 cursor-not-allowed bg-slate-100 text-slate-400 border-slate-200'
                  : sortKey === 'name'
                    ? 'bg-slate-900 text-white border-slate-900 shadow-2xs'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              選手名 (50音)
              {sortKey === 'name' &&
                (sortDirection === 'asc' ? (
                  <ArrowUp className="w-3.5 h-3.5 ml-1" />
                ) : (
                  <ArrowDown className="w-3.5 h-3.5 ml-1" />
                ))}
            </Button>

            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={hasUnsavedChanges}
              onClick={() => handleToggleSort('organization')}
              className={`text-xs h-8 px-3 font-bold transition-all rounded-lg ${
                hasUnsavedChanges
                  ? 'opacity-40 cursor-not-allowed bg-slate-100 text-slate-400 border-slate-200'
                  : sortKey === 'organization'
                    ? 'bg-slate-900 text-white border-slate-900 shadow-2xs'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              所属団体
              {sortKey === 'organization' &&
                (sortDirection === 'asc' ? (
                  <ArrowUp className="w-3.5 h-3.5 ml-1" />
                ) : (
                  <ArrowDown className="w-3.5 h-3.5 ml-1" />
                ))}
            </Button>

            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={hasUnsavedChanges}
              onClick={() => handleToggleSort('shosa')}
              className={`text-xs h-8 px-3 font-bold transition-all rounded-lg ${
                hasUnsavedChanges
                  ? 'opacity-40 cursor-not-allowed bg-slate-100 text-slate-400 border-slate-200'
                  : sortKey === 'shosa'
                    ? 'bg-slate-900 text-white border-slate-900 shadow-2xs'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              所作
              {sortKey === 'shosa' &&
                (sortDirection === 'asc' ? (
                  <ArrowUp className="w-3.5 h-3.5 ml-1" />
                ) : (
                  <ArrowDown className="w-3.5 h-3.5 ml-1" />
                ))}
            </Button>

            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={hasUnsavedChanges}
              onClick={() => handleToggleSort('rankTitle')}
              className={`text-xs h-8 px-3 font-bold transition-all rounded-lg ${
                hasUnsavedChanges
                  ? 'opacity-40 cursor-not-allowed bg-slate-100 text-slate-400 border-slate-200'
                  : sortKey === 'rankTitle'
                    ? 'bg-slate-900 text-white border-slate-900 shadow-2xs'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              <Award className="w-3.5 h-3.5 mr-1 text-amber-500" />
              称号・段位
              {sortKey === 'rankTitle' &&
                (sortDirection === 'asc' ? (
                  <ArrowUp className="w-3.5 h-3.5 ml-1" />
                ) : (
                  <ArrowDown className="w-3.5 h-3.5 ml-1" />
                ))}
            </Button>

            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={hasUnsavedChanges}
              onClick={() => handleToggleSort('morningRole')}
              className={`text-xs h-8 px-3 font-bold transition-all rounded-lg ${
                hasUnsavedChanges
                  ? 'opacity-40 cursor-not-allowed bg-slate-100 text-slate-400 border-slate-200'
                  : sortKey === 'morningRole'
                    ? 'bg-slate-900 text-white border-slate-900 shadow-2xs'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              午前役割
              {sortKey === 'morningRole' &&
                (sortDirection === 'asc' ? (
                  <ArrowUp className="w-3.5 h-3.5 ml-1" />
                ) : (
                  <ArrowDown className="w-3.5 h-3.5 ml-1" />
                ))}
            </Button>

            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={hasUnsavedChanges}
              onClick={() => handleToggleSort('afternoonFirstRole')}
              className={`text-xs h-8 px-3 font-bold transition-all rounded-lg ${
                hasUnsavedChanges
                  ? 'opacity-40 cursor-not-allowed bg-slate-100 text-slate-400 border-slate-200'
                  : sortKey === 'afternoonFirstRole'
                    ? 'bg-slate-900 text-white border-slate-900 shadow-2xs'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              午後前半役割
              {sortKey === 'afternoonFirstRole' &&
                (sortDirection === 'asc' ? (
                  <ArrowUp className="w-3.5 h-3.5 ml-1" />
                ) : (
                  <ArrowDown className="w-3.5 h-3.5 ml-1" />
                ))}
            </Button>

            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={hasUnsavedChanges}
              onClick={() => handleToggleSort('afternoonSecondRole')}
              className={`text-xs h-8 px-3 font-bold transition-all rounded-lg ${
                hasUnsavedChanges
                  ? 'opacity-40 cursor-not-allowed bg-slate-100 text-slate-400 border-slate-200'
                  : sortKey === 'afternoonSecondRole'
                    ? 'bg-slate-900 text-white border-slate-900 shadow-2xs'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              午後後半役割
              {sortKey === 'afternoonSecondRole' &&
                (sortDirection === 'asc' ? (
                  <ArrowUp className="w-3.5 h-3.5 ml-1" />
                ) : (
                  <ArrowDown className="w-3.5 h-3.5 ml-1" />
                ))}
            </Button>
          </div>
        </div>
      </div>

      {/* 下段：参加選手・3区分役員割当カード一覧 */}
      <div className="w-full space-y-3">
        {filteredAndSortedParticipants.length === 0 ? (
          <div className="w-full p-16 text-center bg-white rounded-2xl border border-slate-200 text-slate-400 text-xs">
            絞り込み・検索条件に一致する選手は見つかりませんでした。
          </div>
        ) : (
          filteredAndSortedParticipants.map((p) => {
            const isSaving = savingId === p.id;
            const isDeleting = deletingId === p.id;
            const isDuplicate = duplicateBibNumbers.has(p.bibNumber);
            const isDirty = checkIsDirty(p);
            const isLegacyShift = isLegacyStaffDutyShift(p.staffDutyShift);
            const shiftRoles = getParticipantShiftRoles(p);

            const morningStandText = formatStandLabel(p.standAssignments[1]);
            const afternoonStandText = formatStandLabel(
              p.standAssignments[2] ?? p.standAssignments[3],
            );

            return (
              <div
                key={p.id}
                className={`w-full bg-white border rounded-2xl p-5 flex flex-col xl:flex-row xl:items-start justify-between gap-4 text-xs transition-shadow shadow-xs hover:shadow-sm ${
                  isDuplicate
                    ? 'border-red-400 bg-red-50/20'
                    : isDirty
                      ? 'border-amber-400/90 ring-1 ring-amber-300/60 bg-amber-50/10'
                      : isLegacyShift
                        ? 'border-orange-300 bg-orange-50/20'
                        : 'border-slate-200/80'
                }`}
              >
                {/* 左列：ゼッケン・協力希望バッジ・申込担当者・午前/午後立順（読み取り専用） */}
                <div className="flex flex-col items-center justify-start shrink-0 pt-1 min-w-[165px] border-b xl:border-b-0 xl:border-r border-slate-100 pb-3 xl:pb-0 xl:pr-4">
                  <div className="flex items-center gap-1.5 mb-1">
                    <span className="text-[10px] font-mono text-slate-400 font-bold">
                      ゼッケンNo.
                    </span>
                    {isDirty && (
                      <span className="text-[9px] font-bold bg-amber-100 text-amber-800 border border-amber-300 px-1.5 py-0.5 rounded-full">
                        未保存
                      </span>
                    )}
                  </div>

                  <input
                    type="number"
                    min={1}
                    value={p.bibNumber}
                    onChange={(e) =>
                      handleChangeBibNumber(p.id, e.target.value)
                    }
                    className={`w-20 p-2 text-center font-mono font-black text-base rounded-xl border outline-none transition-colors ${
                      isDuplicate
                        ? 'bg-red-50 border-red-400 text-red-900 focus:ring-1 focus:ring-red-400'
                        : 'bg-slate-50 border-slate-300 text-slate-900 focus:bg-white focus:border-slate-900'
                    }`}
                    title="ゼッケン番号を変更"
                  />

                  {isDuplicate && (
                    <span className="text-[9px] font-bold text-red-600 mt-1 flex items-center gap-0.5">
                      <AlertTriangle className="w-2.5 h-2.5" /> 重複警告
                    </span>
                  )}

                  {p.isStaffVolunteer && (
                    <span className="mt-2 inline-flex items-center gap-1 text-[10px] font-black bg-amber-100 text-amber-950 border border-amber-300 px-2 py-0.5 rounded-full">
                      <UserCheck className="w-3 h-3 text-amber-700" />
                      役員協力可能
                    </span>
                  )}

                  {/* 午前・午後立順（読み取り専用参照表示） */}
                  <div className="w-full mt-2.5 p-2 bg-slate-50 border border-slate-200/80 rounded-xl space-y-1 text-[10px]">
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-bold text-amber-700 shrink-0">
                        午前:
                      </span>
                      <span className="font-mono font-bold text-slate-800 truncate">
                        {morningStandText}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-bold text-indigo-700 shrink-0">
                        午後:
                      </span>
                      <span className="font-mono font-bold text-slate-800 truncate">
                        {afternoonStandText}
                      </span>
                    </div>
                  </div>

                  <div className="w-full mt-2.5 pt-2 border-t border-slate-100 text-center">
                    <span className="text-[9px] text-slate-400 font-bold block">
                      申込担当者
                    </span>
                    <span
                      className="text-[11px] font-bold text-slate-800 block truncate"
                      title={p.representativeName}
                    >
                      {p.representativeName || '未登録'} 様
                    </span>
                    <span
                      className="text-[10px] font-mono text-slate-500 flex items-center justify-center gap-1 mt-0.5"
                      title={p.representativeEmail}
                    >
                      <Mail className="w-3 h-3 text-slate-400 shrink-0" />
                      <span className="truncate max-w-[140px]">
                        {p.representativeEmail || '未登録'}
                      </span>
                    </span>
                  </div>
                </div>

                {/* 中央：基本属性 ＋ 構成案A 3区分シフト役割設定 */}
                <div className="flex-1 space-y-3">
                  <div className="grid grid-cols-1 md:grid-cols-3 xl:grid-cols-5 gap-3">
                    <div className="space-y-1">
                      <label className="text-[10px] text-slate-500 font-bold block">
                        選手氏名 <span className="text-red-500">*</span>
                      </label>
                      <input
                        type="text"
                        required
                        value={p.name}
                        onChange={(e) =>
                          handleChangeField(p.id, 'name', e.target.value)
                        }
                        placeholder="例: 明太花子"
                        className="w-full p-2 bg-slate-50 border border-slate-300 rounded-lg text-slate-900 font-bold text-xs outline-none focus:bg-white focus:border-slate-900"
                      />
                    </div>

                    <div className="space-y-1">
                      <label className="text-[10px] text-slate-500 font-bold block">
                        ふりがな
                      </label>
                      <input
                        type="text"
                        value={p.nameKana}
                        onChange={(e) =>
                          handleChangeField(p.id, 'nameKana', e.target.value)
                        }
                        placeholder="例: めんたいはなこ"
                        className="w-full p-2 bg-slate-50 border border-slate-300 rounded-lg text-slate-900 font-medium text-xs outline-none focus:bg-white focus:border-slate-900"
                      />
                    </div>

                    <div className="space-y-1">
                      <label className="text-[10px] text-slate-500 font-bold block">
                        所属道場・団体名
                      </label>
                      <input
                        type="text"
                        value={p.organization}
                        onChange={(e) =>
                          handleChangeField(
                            p.id,
                            'organization',
                            e.target.value,
                          )
                        }
                        placeholder="例: 福岡弓道倶楽部"
                        className="w-full p-2 bg-slate-50 border border-slate-300 rounded-lg text-slate-900 font-medium text-xs outline-none focus:bg-white focus:border-slate-900"
                      />
                    </div>

                    <div className="space-y-1">
                      <label className="text-[10px] text-slate-500 font-bold block">
                        所作区分
                      </label>
                      <select
                        value={p.shosa}
                        onChange={(e) =>
                          handleChangeSelectField(
                            p.id,
                            'shosa',
                            e.target.value as ShosaType,
                          )
                        }
                        className="w-full p-2 bg-slate-50 border border-slate-300 rounded-lg text-slate-900 font-bold text-xs outline-none focus:bg-white focus:border-slate-900"
                      >
                        <option value="肌脱ぎ">肌脱ぎ</option>
                        <option value="襷掛け">襷掛け</option>
                      </select>
                    </div>

                    <div className="space-y-1">
                      <label className="text-[10px] text-slate-500 font-bold block">
                        称号・段位
                      </label>
                      <select
                        value={p.rankTitle}
                        onChange={(e) =>
                          handleChangeSelectField(
                            p.id,
                            'rankTitle',
                            e.target.value as RankTitleType,
                          )
                        }
                        className="w-full p-2 bg-slate-50 border border-slate-300 rounded-lg text-slate-900 font-bold text-xs outline-none focus:bg-white focus:border-slate-900"
                      >
                        <option value="段位は三段以下">段位は三段以下</option>
                        <option value="段位は四段以上">段位は四段以上</option>
                        <option value="称号を取得している">
                          称号を取得している
                        </option>
                      </select>
                    </div>
                  </div>

                  {/* 構成案A：3区分シフト別 役員役割プルダウン */}
                  <div
                    className={`p-3 rounded-xl border space-y-2 ${
                      isLegacyShift
                        ? 'bg-orange-50/70 border-orange-300'
                        : 'bg-slate-50/80 border-slate-200'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] font-black text-slate-800 flex items-center gap-1.5">
                        3区分シフト別 役員役割割当
                        {isLegacyShift && (
                          <span className="text-[10px] font-black text-orange-800 bg-orange-100 border border-orange-300 px-1.5 py-0.5 rounded">
                            旧「午後のみ」要再割当（旧役割: {p.staffRole}）
                          </span>
                        )}
                      </span>

                      {(hasAnyAssignedShiftRole(shiftRoles) ||
                        isLegacyShift) && (
                        <button
                          type="button"
                          onClick={() => handleClearAllShiftRoles(p.id)}
                          className="text-[10px] font-bold text-slate-500 hover:text-red-600 underline underline-offset-2"
                        >
                          全枠クリア
                        </button>
                      )}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                      {STAFF_SHIFT_SLOTS.map((slot) => {
                        const assignedRole = shiftRoles[slot.key];
                        const slotConflicts =
                          matrixAnalytics.participantSlotConflicts.get(
                            `${p.id}:${slot.key}`,
                          ) ?? [];
                        const isAssigned = assignedRole !== '無し';

                        return (
                          <div key={slot.key} className="space-y-1">
                            <label className="text-[10px] font-bold text-slate-600 flex items-center justify-between gap-1">
                              <span>{slot.shortLabel}</span>
                              {slotConflicts.length > 0 && (
                                <span
                                  className="text-[9px] font-black text-amber-900 bg-amber-200 px-1.5 py-0.2 rounded flex items-center gap-0.5"
                                  title={`同一シフト・同一役割で組差3組以内: ${slotConflicts.join(', ')}`}
                                >
                                  <AlertTriangle className="w-2.5 h-2.5" />
                                  近接組
                                </span>
                              )}
                            </label>
                            <select
                              value={assignedRole}
                              onChange={(e) =>
                                handleChangeShiftRole(
                                  p.id,
                                  slot.key,
                                  e.target.value as StaffRoleType,
                                )
                              }
                              className={`w-full p-2 rounded-lg font-bold text-xs outline-none transition-colors border ${
                                slotConflicts.length > 0
                                  ? 'bg-amber-50 border-amber-400 text-amber-950 focus:bg-white focus:border-amber-600'
                                  : isAssigned
                                    ? 'bg-indigo-50/70 border-indigo-300 text-indigo-950 focus:bg-white focus:border-indigo-600'
                                    : 'bg-white border-slate-300 text-slate-600 focus:border-slate-900'
                              }`}
                            >
                              {STAFF_ROLE_ORDER.map((roleOption) => (
                                <option key={roleOption} value={roleOption}>
                                  {roleOption === '無し' ? '無し' : roleOption}
                                </option>
                              ))}
                            </select>
                            {slotConflicts.length > 0 && (
                              <p className="text-[10px] font-semibold text-amber-800 leading-tight">
                                近接重複: {slotConflicts.join(' / ')}
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* 備考 ＆ 本座所作サポート希望 */}
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
                    <div className="md:col-span-2 space-y-1">
                      <label className="text-[10px] text-slate-500 font-bold block">
                        備考（連絡・配慮事項）
                      </label>
                      <input
                        type="text"
                        value={p.notes}
                        onChange={(e) =>
                          handleChangeField(p.id, 'notes', e.target.value)
                        }
                        placeholder="配慮事項や連絡メモなど"
                        className="w-full p-2 bg-slate-50 border border-slate-300 rounded-lg text-slate-900 font-medium text-xs outline-none focus:bg-white focus:border-slate-900"
                      />
                    </div>

                    <div className="flex items-center pb-1.5">
                      <label className="flex items-center gap-2 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={p.needsSupport}
                          onChange={(e) =>
                            handleChangeSelectField(
                              p.id,
                              'needsSupport',
                              e.target.checked,
                            )
                          }
                          className="rounded text-slate-900 focus:ring-slate-900 w-4 h-4"
                        />
                        <span className="text-[11px] font-bold text-amber-900 flex items-center gap-1">
                          <Sparkles className="w-3.5 h-3.5 text-amber-600" />
                          本座所作サポート希望
                        </span>
                      </label>
                    </div>
                  </div>
                </div>

                {/* 右列：保存・削除ボタングループ */}
                <div className="flex flex-row xl:flex-col items-center justify-end shrink-0 gap-2 pt-2 xl:pt-0 self-end xl:self-center">
                  <Button
                    type="button"
                    size="sm"
                    disabled={
                      !isDirty ||
                      isSaving ||
                      isDeleting ||
                      isDuplicate ||
                      !p.name.trim()
                    }
                    onClick={() => handleUpdateParticipant(p)}
                    className={`font-black text-xs h-9 px-4 transition-all rounded-xl ${
                      isDirty && !isDuplicate && p.name.trim()
                        ? 'bg-slate-900 hover:bg-slate-800 text-white shadow-xs active:scale-95'
                        : 'bg-slate-100 text-slate-400 border border-slate-200 cursor-not-allowed opacity-60'
                    }`}
                    title={
                      !isDirty
                        ? '変更がありません'
                        : isDuplicate
                          ? 'ゼッケン番号が重複しているため保存できません'
                          : !p.name.trim()
                            ? '選手氏名を入力してください'
                            : '選手情報・役員シフトを保存'
                    }
                  >
                    {isSaving ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <>
                        <Save
                          className={`w-3.5 h-3.5 mr-1 ${
                            isDirty ? 'text-amber-400' : 'text-slate-400'
                          }`}
                        />
                        保存
                      </>
                    )}
                  </Button>

                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isSaving || isDeleting}
                    onClick={() => setDeleteTarget(p)}
                    className="font-bold text-xs h-9 px-3 border-red-200 bg-red-50/40 text-red-700 hover:bg-red-100/80 hover:text-red-800 hover:border-red-300 transition-all rounded-xl"
                    title="この選手データを削除"
                  >
                    <Trash2 className="w-3.5 h-3.5 mr-1 text-red-600" />
                    削除
                  </Button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* 選手データ削除確認モーダル */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4">
          <div className="relative w-full max-w-md bg-white rounded-2xl shadow-2xl border border-slate-200 p-6 space-y-4 animate-in fade-in zoom-in-95">
            <div className="flex items-start justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2 text-red-600">
                <div className="p-2 bg-red-50 rounded-xl">
                  <AlertTriangle className="w-5 h-5 text-red-600" />
                </div>
                <div>
                  <h3 className="text-base font-black text-slate-900">
                    選手登録の削除確認
                  </h3>
                  <span className="text-[11px] text-slate-500 font-medium">
                    この操作は取り消せません
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="w-8 h-8 rounded-full flex items-center justify-center text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-2 text-xs">
              <div className="flex justify-between items-center text-slate-700 pb-1.5 border-b border-slate-200">
                <span className="text-slate-500 font-bold">ゼッケン番号:</span>
                <span className="font-mono font-black text-sm text-slate-900">
                  No.{deleteTarget.bibNumber}
                </span>
              </div>
              <div className="flex justify-between items-center text-slate-700 pb-1.5 border-b border-slate-200">
                <span className="text-slate-500 font-bold">選手氏名:</span>
                <span className="font-black text-slate-900 text-sm">
                  {deleteTarget.name} 様
                </span>
              </div>
              <div className="flex justify-between items-center text-slate-700 pb-1.5 border-b border-slate-200">
                <span className="text-slate-500 font-bold">所属団体:</span>
                <span className="font-bold text-slate-800">
                  {deleteTarget.organization || '無所属'}
                </span>
              </div>
              <div className="flex justify-between items-center text-slate-700">
                <span className="text-slate-500 font-bold">申込担当者:</span>
                <span className="font-medium text-slate-800">
                  {deleteTarget.representativeName || '未登録'} 様
                </span>
              </div>
            </div>

            <p className="text-xs text-red-600 leading-relaxed font-medium">
              ※削除すると、該当選手のスコア記録や立ち順割り当て情報も完全に消失します。本当に削除してよろしいですか？
            </p>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={deletingId !== null}
                onClick={() => setDeleteTarget(null)}
                className="text-xs border-slate-300 text-slate-700 h-9 px-4 rounded-xl"
              >
                キャンセル
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={deletingId !== null}
                onClick={handleConfirmDelete}
                className="bg-red-600 hover:bg-red-700 text-white font-bold text-xs h-9 px-4 rounded-xl shadow-xs transition-transform active:scale-95"
              >
                {deletingId !== null ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" />
                    削除実行中...
                  </>
                ) : (
                  <>
                    <Trash2 className="w-3.5 h-3.5 mr-1" />
                    削除を実行する
                  </>
                )}
              </Button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
