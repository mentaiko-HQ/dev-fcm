/**
 * 【構成案A 役員シフト表（印刷・PDF・CSV出力用）集計モジュール】
 *
 * 役割:
 * - Participant[] の staffShiftRoles（未保存レコードは staffRole / staffDutyShift から復元）を集計し、
 *   3区分マトリクス・シフト別配布シート・役員個人別早見表で共通利用する構造化データを生成する。
 * - 各セル内の担当者を「該当シフトの組番号 → 立番号 → 射位 → ゼッケン番号」昇順で自動整列する。
 * - /admin/participants と同一基準（同一シフト・同一役割内で組差3組以内）で近接組重複を検知する。
 * - 印刷前チェック用の警告サマリー（旧「午後のみ」残存・立順未定・無人枠・近接組ペア）を算出する。
 */

import {
  Participant,
  ActiveStaffRoleType,
  StaffShiftSlotKey,
  StaffShiftRoles,
  StandAssignment,
  ACTIVE_STAFF_ROLES,
  STAFF_SHIFT_SLOTS,
  calculateGroupFromStand,
  resolveStaffShiftRoles,
  isLegacyStaffDutyShift,
} from '@/types';

export const PROXIMITY_GROUP_THRESHOLD = 3;

export type MultiShiftBadgeType = '終日' | '2区分' | null;

export interface ShiftMemberEntry {
  participant: Participant;
  role: ActiveStaffRoleType;
  slot: StaffShiftSlotKey;
  groupNumber: number | null;
  standNumber: number | null;
  standOrder: number | null;
  standLabel: string;
  assignedSlotCount: number;
  multiShiftBadge: MultiShiftBadgeType;
  proximityConflicts: string[];
}

export interface StaffIndividualRow {
  participant: Participant;
  shiftRoles: StaffShiftRoles;
  assignedSlotCount: number;
  multiShiftBadge: MultiShiftBadgeType;
  morningStandLabel: string;
  afternoonStandLabel: string;
  morningGroupNumber: number | null;
  afternoonGroupNumber: number | null;
}

export interface UnassignedStandWarningItem {
  id: string;
  bibNumber: number;
  name: string;
  missingSlots: string[];
}

export interface EmptyCellWarningItem {
  role: ActiveStaffRoleType;
  slot: StaffShiftSlotKey;
  slotLabel: string;
}

export interface ConflictCellWarningItem {
  role: ActiveStaffRoleType;
  slot: StaffShiftSlotKey;
  slotLabel: string;
  pairs: string[];
}

export interface StaffSheetWarnings {
  legacyShiftCount: number;
  unassignedStandMembers: UnassignedStandWarningItem[];
  emptyCells: EmptyCellWarningItem[];
  conflictCells: ConflictCellWarningItem[];
}

export interface StaffShiftSheetData {
  matrix: Record<
    ActiveStaffRoleType,
    Record<StaffShiftSlotKey, ShiftMemberEntry[]>
  >;
  slotTotals: Record<StaffShiftSlotKey, number>;
  uniqueAssignedCount: number;
  individualRows: StaffIndividualRow[];
  warnings: StaffSheetWarnings;
}

/**
 * 立順（組・立・射位）のコンパクト表記を生成する
 */
export function formatCompactStandLabel(
  assignment: StandAssignment | undefined,
): string {
  if (!assignment || assignment.standGroup === null) {
    return '立順未定';
  }
  const groupNum = calculateGroupFromStand(assignment.standGroup);
  const orderText =
    assignment.standOrder !== null ? `${assignment.standOrder}番` : '射位未定';
  return `第${groupNum}組(第${assignment.standGroup}立)${orderText}`;
}

/**
 * 対象シフト枠に対応する立順割当（午前＝第1S、午後前半/後半＝第2・3S）を取得する
 */
export function getAssignmentForShiftSlot(
  participant: Participant,
  slot: StaffShiftSlotKey,
): StandAssignment | undefined {
  if (slot === 'morning') {
    return participant.standAssignments[1];
  }
  return participant.standAssignments[2] ?? participant.standAssignments[3];
}

function countAssignedSlots(roles: StaffShiftRoles): number {
  let count = 0;
  if (roles.morning !== '無し') count += 1;
  if (roles.afternoonFirst !== '無し') count += 1;
  if (roles.afternoonSecond !== '無し') count += 1;
  return count;
}

function resolveMultiShiftBadge(assignedCount: number): MultiShiftBadgeType {
  if (assignedCount >= 3) return '終日';
  if (assignedCount === 2) return '2区分';
  return null;
}

function compareShiftMembers(a: ShiftMemberEntry, b: ShiftMemberEntry): number {
  const groupA = a.groupNumber ?? Number.MAX_SAFE_INTEGER;
  const groupB = b.groupNumber ?? Number.MAX_SAFE_INTEGER;
  if (groupA !== groupB) return groupA - groupB;

  const standA = a.standNumber ?? Number.MAX_SAFE_INTEGER;
  const standB = b.standNumber ?? Number.MAX_SAFE_INTEGER;
  if (standA !== standB) return standA - standB;

  const orderA = a.standOrder ?? Number.MAX_SAFE_INTEGER;
  const orderB = b.standOrder ?? Number.MAX_SAFE_INTEGER;
  if (orderA !== orderB) return orderA - orderB;

  return a.participant.bibNumber - b.participant.bibNumber;
}

/**
 * 参加選手配列から印刷・PDF出力用の全集計データを構築する
 */
export function buildStaffShiftSheetData(
  participants: Participant[],
): StaffShiftSheetData {
  const matrix: Record<
    ActiveStaffRoleType,
    Record<StaffShiftSlotKey, ShiftMemberEntry[]>
  > = {
    見取: { morning: [], afternoonFirst: [], afternoonSecond: [] },
    進行: { morning: [], afternoonFirst: [], afternoonSecond: [] },
    的前: { morning: [], afternoonFirst: [], afternoonSecond: [] },
    招集: { morning: [], afternoonFirst: [], afternoonSecond: [] },
    記録: { morning: [], afternoonFirst: [], afternoonSecond: [] },
    カメラマン: { morning: [], afternoonFirst: [], afternoonSecond: [] },
    運営: { morning: [], afternoonFirst: [], afternoonSecond: [] },
  };

  const slotTotals: Record<StaffShiftSlotKey, number> = {
    morning: 0,
    afternoonFirst: 0,
    afternoonSecond: 0,
  };

  const individualRows: StaffIndividualRow[] = [];
  const unassignedStandMembers: UnassignedStandWarningItem[] = [];
  let legacyShiftCount = 0;

  participants.forEach((p) => {
    if (isLegacyStaffDutyShift(p.staffDutyShift)) {
      legacyShiftCount += 1;
    }

    const shiftRoles = resolveStaffShiftRoles(
      p.staffShiftRoles,
      p.staffRole,
      p.staffDutyShift,
    );
    const assignedSlotCount = countAssignedSlots(shiftRoles);
    const multiShiftBadge = resolveMultiShiftBadge(assignedSlotCount);

    if (assignedSlotCount > 0) {
      const morningAssign = p.standAssignments[1];
      const afternoonAssign = p.standAssignments[2] ?? p.standAssignments[3];

      const morningGroup =
        morningAssign && morningAssign.standGroup !== null
          ? calculateGroupFromStand(morningAssign.standGroup)
          : null;
      const afternoonGroup =
        afternoonAssign && afternoonAssign.standGroup !== null
          ? calculateGroupFromStand(afternoonAssign.standGroup)
          : null;

      individualRows.push({
        participant: p,
        shiftRoles,
        assignedSlotCount,
        multiShiftBadge,
        morningStandLabel: formatCompactStandLabel(morningAssign),
        afternoonStandLabel: formatCompactStandLabel(afternoonAssign),
        morningGroupNumber: morningGroup,
        afternoonGroupNumber: afternoonGroup,
      });

      const missingSlots: string[] = [];
      if (shiftRoles.morning !== '無し' && morningGroup === null) {
        missingSlots.push('午前立順');
      }
      if (
        (shiftRoles.afternoonFirst !== '無し' ||
          shiftRoles.afternoonSecond !== '無し') &&
        afternoonGroup === null
      ) {
        missingSlots.push('午後立順');
      }
      if (missingSlots.length > 0) {
        unassignedStandMembers.push({
          id: p.id,
          bibNumber: p.bibNumber,
          name: p.name,
          missingSlots,
        });
      }
    }

    STAFF_SHIFT_SLOTS.forEach(({ key }) => {
      const role = shiftRoles[key];
      if (role === '無し') return;

      const assign = getAssignmentForShiftSlot(p, key);
      const standNumber = assign?.standGroup ?? null;
      const standOrder = assign?.standOrder ?? null;
      const groupNumber =
        standNumber !== null && standNumber > 0
          ? calculateGroupFromStand(standNumber)
          : null;

      matrix[role][key].push({
        participant: p,
        role,
        slot: key,
        groupNumber,
        standNumber,
        standOrder,
        standLabel: formatCompactStandLabel(assign),
        assignedSlotCount,
        multiShiftBadge,
        proximityConflicts: [],
      });
      slotTotals[key] += 1;
    });
  });

  // セル内の整列 ＆ 無人枠・近接組重複の検知
  const emptyCells: EmptyCellWarningItem[] = [];
  const conflictCells: ConflictCellWarningItem[] = [];

  ACTIVE_STAFF_ROLES.forEach((role) => {
    STAFF_SHIFT_SLOTS.forEach(({ key, label }) => {
      const members = matrix[role][key];
      members.sort(compareShiftMembers);

      if (members.length === 0) {
        emptyCells.push({ role, slot: key, slotLabel: label });
        return;
      }

      const cellPairs: string[] = [];
      for (let i = 0; i < members.length; i++) {
        for (let j = i + 1; j < members.length; j++) {
          const a = members[i];
          const b = members[j];
          if (a.groupNumber === null || b.groupNumber === null) continue;
          if (
            Math.abs(a.groupNumber - b.groupNumber) <= PROXIMITY_GROUP_THRESHOLD
          ) {
            a.proximityConflicts.push(
              `第${b.groupNumber}組 ${b.participant.name}`,
            );
            b.proximityConflicts.push(
              `第${a.groupNumber}組 ${a.participant.name}`,
            );
            cellPairs.push(
              `第${a.groupNumber}組(${a.participant.name})と第${b.groupNumber}組(${b.participant.name})`,
            );
          }
        }
      }

      if (cellPairs.length > 0) {
        conflictCells.push({
          role,
          slot: key,
          slotLabel: label,
          pairs: cellPairs,
        });
      }
    });
  });

  individualRows.sort(
    (a, b) => a.participant.bibNumber - b.participant.bibNumber,
  );

  return {
    matrix,
    slotTotals,
    uniqueAssignedCount: individualRows.length,
    individualRows,
    warnings: {
      legacyShiftCount,
      unassignedStandMembers,
      emptyCells,
      conflictCells,
    },
  };
}

function escapeCsvCell(val: unknown): string {
  if (val === null || val === undefined) return '""';
  const str = String(val).replace(/"/g, '""');
  return `"${str}"`;
}

/**
 * シフト別×役割別の担当一覧を配布・Excel整形用CSV（UTF-8 BOM付き）へ変換する
 */
export function buildStaffShiftMatrixCsv(data: StaffShiftSheetData): string {
  const headers = [
    'シフト区分',
    '役割',
    'ゼッケン番号',
    '氏名',
    '所属団体',
    '該当シフト立順',
    '兼務区分',
    '近接組注意',
    '備考',
  ];

  const rows: string[] = [];

  STAFF_SHIFT_SLOTS.forEach(({ key, label }) => {
    ACTIVE_STAFF_ROLES.forEach((role) => {
      const members = data.matrix[role][key];
      members.forEach((m) => {
        rows.push(
          [
            escapeCsvCell(label),
            escapeCsvCell(role),
            escapeCsvCell(m.participant.bibNumber),
            escapeCsvCell(m.participant.name),
            escapeCsvCell(m.participant.organization),
            escapeCsvCell(m.standLabel),
            escapeCsvCell(m.multiShiftBadge ?? '1区分'),
            escapeCsvCell(
              m.proximityConflicts.length > 0
                ? m.proximityConflicts.join(' / ')
                : '',
            ),
            escapeCsvCell(m.participant.notes),
          ].join(','),
        );
      });
    });
  });

  return '\uFEFF' + [headers.join(','), ...rows].join('\r\n');
}
