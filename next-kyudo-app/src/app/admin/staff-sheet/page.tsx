/**
 * 【構成案A 役員シフト表 印刷・PDF出力専用コンソールページ】
 * /admin/staff-sheet パスに対応するページコンポーネント。
 *
 * 役割:
 * - /admin/participants で編成した staffShiftRoles（午前・午後前半・午後後半）をもとに、
 *   会場掲示および各持ち場配布用の担当一覧表をブラウザ印刷・PDF保存（window.print）形式で出力する。
 * - 3種類の印刷レイアウトを用途に応じて切り替え可能:
 *   1. 3区分一括マトリクス表（A4横・会場掲示・本部統括用）
 *   2. シフト別 配布シート（A4縦・3ページ固定・各持ち場配布用・引き継ぎチェック欄付き）
 *   3. 役員個人別 担当早見表（A4縦・受付・控え室確認用・ゼッケン順/50音順切替）
 *
 * フールプルーフ設計:
 * - 印刷前チェック警告バー（print:hidden）で、旧「午後のみ」残存・立順未定・無人枠・近接組重複を自動通知。
 * - 操作バー・警告バーにはすべて print:hidden を適用し、紙面には帳票本体のみを出力。
 * - モノクロ印刷でも判読できるよう、色に加えて罫線・太字・記号（[終日]/[2区分]/▲近接）を併用。
 * - シフト別配布シートは最終ページに break-after-page を付けず白紙ページ混入を防止。
 * - 会場掲示用マトリクスではスペース確保のため「ゼッケン＋氏名＋立順」を初期表示とし、所属団体は初期OFF。
 *
 * フェイルセーフ設計:
 * - matches ドキュメント不在時は既定の大会名称・開催日・会場へフォールバック。
 * - staffShiftRoles 未保存の旧レコードは resolveStaffShiftRoles() 経由で安全復元。
 * - /admin/layout.tsx 配下に配置することで既存の管理者認証ガードを自動継承。
 */

'use client';

import React, { useEffect, useMemo, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import {
  collection,
  doc,
  onSnapshot,
  orderBy,
  query,
} from 'firebase/firestore';
import { db, isFirebaseConfigured, isFirestoreAvailable } from '@/lib/firebase';
import {
  Participant,
  StandRoundIndex,
  StandOrderIndex,
  ACTIVE_STAFF_ROLES,
  STAFF_SHIFT_SLOTS,
  StaffShiftSlotKey,
  sanitizeStandGroup,
  sanitizeStandOrder,
  sanitizeStaffRole,
  sanitizeStaffDutyShift,
  resolveStaffShiftRoles,
} from '@/types';
import {
  buildStaffShiftSheetData,
  buildStaffShiftMatrixCsv,
  ShiftMemberEntry,
} from '@/lib/staffShiftSheet';
import { Button } from '@/components/ui/button';
import {
  ArrowLeft,
  Printer,
  Download,
  Loader2,
  AlertTriangle,
  AlertCircle,
  Grid3X3,
  FileSpreadsheet,
  Users,
  CheckSquare,
  ClipboardList,
  LayoutDashboard,
} from 'lucide-react';

type SheetLayoutMode = 'MATRIX' | 'BY_SHIFT' | 'INDIVIDUAL';
type IndividualSortMode = 'bibNumber' | 'nameKana';

interface TournamentHeaderInfo {
  matchId: string;
  title: string;
  date: string;
  venue: string;
}

const DEFAULT_HEADER_INFO: TournamentHeaderInfo = {
  matchId: 'match_2026_mentaiko',
  title: '第5回めんたいこ杯争奪弓道大会',
  date: '2027-01-24',
  venue: '福岡市総合体育館内 弓道場',
};

const SHIFT_HANDOVER_NOTES: Record<
  StaffShiftSlotKey,
  { meetingGuide: string; checklist: string[] }
> = {
  morning: {
    meetingGuide: '集合目安：開会 30分前（本部前ブリーフィング）',
    checklist: [
      '第1ステージ全組の的中保存・棄権処理完了を本部へ報告',
      '記録タブレットを本部へ返却し充電開始',
      '的の破損確認・交換および安土状態の確認',
    ],
  },
  afternoonFirst: {
    meetingGuide: '集合目安：昼休憩 終了15分前（本部前集合・端末受領）',
    checklist: [
      '第2ステージ残り2組時点で午後後半担当者へ持ち場引き継ぎ開始',
      '現在の進行組番号・棄権者・本座所作サポート対象者を口頭共有',
      '第2ステージ全組の的中保存完了後に記録タブレットを午後後半へ移管',
    ],
  },
  afternoonSecond: {
    meetingGuide:
      '合流目安：第2ステージ 残り2組（約10〜15分前に各持ち場へ合流）',
    checklist: [
      '第3ステージ（四矢）終了後、招集担当は順位決定戦の誘導・計測補助へスライド',
      '射詰（優勝決定）・遠近競射（2位以降）の判定結果確定と表彰誘導',
      '全端末回収・ログアウト確認および選手データCSVバックアップ完了',
    ],
  },
};

export default function StaffShiftSheetPrintPage() {
  const router = useRouter();
  const isDbReady = isFirebaseConfigured && isFirestoreAvailable(db);

  const [headerInfo, setHeaderInfo] =
    useState<TournamentHeaderInfo>(DEFAULT_HEADER_INFO);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(() => isDbReady);
  const [errorMessage, setErrorMessage] = useState<string>(() =>
    !isDbReady
      ? 'Firebaseデータベースに接続されていません。設定を確認してください。'
      : '',
  );

  // レイアウト ＆ 表示オプション
  const [layoutMode, setLayoutMode] = useState<SheetLayoutMode>('MATRIX');
  const [showBibNumber, setShowBibNumber] = useState<boolean>(true);
  const [showOrganization, setShowOrganization] = useState<boolean>(false);
  const [showNotes, setShowNotes] = useState<boolean>(false);
  const [showConflictMark, setShowConflictMark] = useState<boolean>(true);
  const [showHandoverBox, setShowHandoverBox] = useState<boolean>(true);
  const [individualSort, setIndividualSort] =
    useState<IndividualSortMode>('bibNumber');
  const [printedAtLabel, setPrintedAtLabel] = useState<string>('');

  useEffect(() => {
    setPrintedAtLabel(new Date().toLocaleString('ja-JP'));
  }, []);

  // 大会メタ情報の購読
  useEffect(() => {
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) return;

    const matchRef = doc(db, 'matches', DEFAULT_HEADER_INFO.matchId);
    const unsubscribe = onSnapshot(
      matchRef,
      (snap) => {
        if (snap.exists()) {
          const data = snap.data() as Record<string, unknown>;
          setHeaderInfo((prev) => ({
            ...prev,
            title:
              typeof data.title === 'string' && data.title.trim()
                ? data.title
                : prev.title,
            date:
              typeof data.date === 'string' && data.date.trim()
                ? data.date
                : prev.date,
            venue:
              typeof data.venue === 'string' && data.venue.trim()
                ? data.venue
                : prev.venue,
          }));
        }
      },
      (err) => {
        console.error('【matches購読エラー】:', err);
      },
    );

    return () => unsubscribe();
  }, []);

  // 参加選手一覧のリアルタイム購読
  useEffect(() => {
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) return;

    const q = query(collection(db, 'entries'), orderBy('bibNumber', 'asc'));
    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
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

          const resolvedRole = sanitizeStaffRole(raw.staffRole);
          const resolvedShift = sanitizeStaffDutyShift(raw.staffDutyShift);
          const resolvedShiftRoles = resolveStaffShiftRoles(
            raw.staffShiftRoles,
            resolvedRole,
            resolvedShift,
          );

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
          });
        });

        setParticipants(loaded);
        setIsLoading(false);
      },
      (err) => {
        console.error('【entries購読エラー】:', err);
        setErrorMessage('参加者データの読み込みに失敗しました。');
        setIsLoading(false);
      },
    );

    return () => unsubscribe();
  }, [isDbReady]);

  const sheetData = useMemo(
    () => buildStaffShiftSheetData(participants),
    [participants],
  );

  const sortedIndividualRows = useMemo(() => {
    const copy = [...sheetData.individualRows];
    if (individualSort === 'nameKana') {
      copy.sort((a, b) => {
        const cmp = a.participant.nameKana.localeCompare(
          b.participant.nameKana,
          'ja',
        );
        if (cmp !== 0) return cmp;
        return a.participant.bibNumber - b.participant.bibNumber;
      });
    } else {
      copy.sort((a, b) => a.participant.bibNumber - b.participant.bibNumber);
    }
    return copy;
  }, [sheetData.individualRows, individualSort]);

  const handlePrint = useCallback(() => {
    setPrintedAtLabel(new Date().toLocaleString('ja-JP'));
    window.setTimeout(() => {
      window.print();
    }, 50);
  }, []);

  const handleExportShiftCsv = useCallback(() => {
    try {
      const csvContent = buildStaffShiftMatrixCsv(sheetData);
      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const now = new Date();
      const dateStr = now.toISOString().slice(0, 10).replace(/-/g, '');
      const timeStr = now.toTimeString().slice(0, 8).replace(/:/g, '');
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute(
        'download',
        `staff_shift_sheet_${headerInfo.matchId}_${dateStr}_${timeStr}.csv`,
      );
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      console.error('【シフト表CSV出力エラー】:', err);
      setErrorMessage('シフト表CSVの出力に失敗しました。');
    }
  }, [sheetData, headerInfo.matchId]);

  const isLandscape = layoutMode === 'MATRIX';
  const hasAnyWarning =
    sheetData.warnings.legacyShiftCount > 0 ||
    sheetData.warnings.unassignedStandMembers.length > 0 ||
    sheetData.warnings.emptyCells.length > 0 ||
    sheetData.warnings.conflictCells.length > 0;

  if (isLoading) {
    return (
      <div className="min-h-[60vh] flex flex-col items-center justify-center p-8 text-slate-500 w-full">
        <Loader2 className="w-8 h-8 animate-spin mb-2 text-slate-900" />
        <span className="text-xs font-mono font-bold">
          役員シフト表データを読み込み中...
        </span>
      </div>
    );
  }

  return (
    <main className="min-h-screen bg-slate-100 print:bg-white p-4 sm:p-6 print:p-0 text-slate-900">
      {/* 動的 @page 印刷設定（マトリクス＝A4横、配布シート・早見表＝A4縦） */}
      <style>{`
        @page {
          size: A4 ${isLandscape ? 'landscape' : 'portrait'};
          margin: 10mm;
        }
        @media print {
          html, body {
            background: #ffffff !important;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
        }
      `}</style>

      {/* ==================================================
          操作・印刷設定バー（印刷時は非表示）
         ================================================== */}
      <div className="print:hidden max-w-[1400px] mx-auto space-y-4 mb-6">
        <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm space-y-4">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-100 pb-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-bold bg-slate-900 text-white px-3 py-1 rounded-full inline-flex items-center gap-1">
                  <ClipboardList className="w-3.5 h-3.5 text-amber-400" />
                  役員シフト表 印刷・PDF出力
                </span>
                <span className="text-xs font-semibold text-slate-600 bg-slate-100 px-2.5 py-0.5 rounded-md">
                  担当役員 実人数 {sheetData.uniqueAssignedCount} 名 / 延べ{' '}
                  {sheetData.slotTotals.morning +
                    sheetData.slotTotals.afternoonFirst +
                    sheetData.slotTotals.afternoonSecond}{' '}
                  枠
                </span>
              </div>
              <h1 className="text-lg sm:text-xl font-black text-slate-900">
                シフト別 × 役割別 担当一覧表（立順・組番号付き）
              </h1>
              <p className="text-xs text-slate-500">
                「印刷 /
                PDF保存」を押下し、印刷ダイアログの送信先で「PDFに保存」を選ぶとそのまま配布用PDFを生成できます。
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => router.push('/admin/participants')}
                className="text-xs font-bold h-9 border-slate-300 text-slate-700"
              >
                <ArrowLeft className="w-3.5 h-3.5 mr-1" />
                名簿・役員編成へ
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => router.push('/admin')}
                className="text-xs font-bold h-9 border-slate-300 text-slate-700"
              >
                <LayoutDashboard className="w-3.5 h-3.5 mr-1" />
                本部ダッシュボード
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleExportShiftCsv}
                disabled={sheetData.uniqueAssignedCount === 0}
                className="text-xs font-bold h-9 border-slate-300 text-slate-700 disabled:opacity-40"
              >
                <Download className="w-3.5 h-3.5 mr-1" />
                シフト表CSV出力
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={handlePrint}
                className="text-xs font-black h-9 px-4 bg-slate-900 hover:bg-slate-800 text-white rounded-xl shadow-xs"
              >
                <Printer className="w-4 h-4 mr-1.5 text-amber-400" />
                印刷 / PDF保存
              </Button>
            </div>
          </div>

          {/* 3モード切替タブ */}
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setLayoutMode('MATRIX')}
                className={`text-xs h-9 px-3.5 font-bold rounded-xl ${
                  layoutMode === 'MATRIX'
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                <Grid3X3 className="w-3.5 h-3.5 mr-1.5" />
                1. 3区分マトリクス（A4横・会場掲示）
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setLayoutMode('BY_SHIFT')}
                className={`text-xs h-9 px-3.5 font-bold rounded-xl ${
                  layoutMode === 'BY_SHIFT'
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                <FileSpreadsheet className="w-3.5 h-3.5 mr-1.5" />
                2. シフト別 配布シート（A4縦・3頁固定）
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setLayoutMode('INDIVIDUAL')}
                className={`text-xs h-9 px-3.5 font-bold rounded-xl ${
                  layoutMode === 'INDIVIDUAL'
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                <Users className="w-3.5 h-3.5 mr-1.5" />
                3. 役員個人別 早見表（A4縦）
              </Button>
            </div>

            {layoutMode === 'INDIVIDUAL' && (
              <div className="flex items-center gap-1.5 text-xs">
                <span className="text-slate-500 font-bold">並び順:</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setIndividualSort('bibNumber')}
                  className={`h-7 px-2.5 text-[11px] font-bold ${
                    individualSort === 'bibNumber'
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-700'
                  }`}
                >
                  ゼッケン順
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setIndividualSort('nameKana')}
                  className={`h-7 px-2.5 text-[11px] font-bold ${
                    individualSort === 'nameKana'
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-700'
                  }`}
                >
                  50音順
                </Button>
              </div>
            )}
          </div>

          {/* 印字オプションチェックボックス */}
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 pt-2 border-t border-slate-100 text-xs">
            <span className="text-[11px] font-bold text-slate-500">
              印字オプション:
            </span>
            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none font-bold text-slate-700">
              <input
                type="checkbox"
                checked={showBibNumber}
                onChange={(e) => setShowBibNumber(e.target.checked)}
                className="rounded text-slate-900"
              />
              ゼッケン番号を表示
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none font-bold text-slate-700">
              <input
                type="checkbox"
                checked={showOrganization}
                onChange={(e) => setShowOrganization(e.target.checked)}
                className="rounded text-slate-900"
              />
              所属団体を表示
            </label>
            {layoutMode !== 'MATRIX' && (
              <label className="inline-flex items-center gap-1.5 cursor-pointer select-none font-bold text-slate-700">
                <input
                  type="checkbox"
                  checked={showNotes}
                  onChange={(e) => setShowNotes(e.target.checked)}
                  className="rounded text-slate-900"
                />
                備考を表示
              </label>
            )}
            {layoutMode !== 'INDIVIDUAL' && (
              <label className="inline-flex items-center gap-1.5 cursor-pointer select-none font-bold text-slate-700">
                <input
                  type="checkbox"
                  checked={showConflictMark}
                  onChange={(e) => setShowConflictMark(e.target.checked)}
                  className="rounded text-slate-900"
                />
                近接組マーク（▲近接）を印字
              </label>
            )}
            {layoutMode === 'BY_SHIFT' && (
              <label className="inline-flex items-center gap-1.5 cursor-pointer select-none font-bold text-slate-700">
                <input
                  type="checkbox"
                  checked={showHandoverBox}
                  onChange={(e) => setShowHandoverBox(e.target.checked)}
                  className="rounded text-slate-900"
                />
                引き継ぎチェック欄を印字
              </label>
            )}
          </div>
        </div>

        {/* エラーバナー */}
        {errorMessage && (
          <div className="p-3.5 bg-red-50 border border-red-200 rounded-xl text-red-700 text-xs font-bold flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 text-red-600" />
            <span>{errorMessage}</span>
          </div>
        )}

        {/* 印刷前チェック警告バー（print:hidden） */}
        {hasAnyWarning && (
          <div className="bg-amber-50 border border-amber-300 rounded-2xl p-4 space-y-2 text-xs text-amber-950">
            <div className="font-black flex items-center gap-1.5 text-amber-900">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              印刷前チェック警告（この警告枠は印刷されません）
            </div>
            <ul className="list-disc pl-5 space-y-1 text-[11px] font-medium">
              {sheetData.warnings.legacyShiftCount > 0 && (
                <li className="text-red-700 font-bold">
                  旧区分「午後のみ（要再割当）」の選手が{' '}
                  {sheetData.warnings.legacyShiftCount}{' '}
                  名残っています。/admin/participants で振り替えてください。
                </li>
              )}
              {sheetData.warnings.emptyCells.length > 0 && (
                <li>
                  0名（無人）の役割×シフト枠が{' '}
                  {sheetData.warnings.emptyCells.length} 箇所あります：
                  {sheetData.warnings.emptyCells
                    .map((c) => `${c.slotLabel}・${c.role}`)
                    .join(' / ')}
                </li>
              )}
              {sheetData.warnings.unassignedStandMembers.length > 0 && (
                <li>
                  立順未設定の役員が{' '}
                  {sheetData.warnings.unassignedStandMembers.length}{' '}
                  名います（帳票では「立順未定」と印字されます）：
                  {sheetData.warnings.unassignedStandMembers
                    .slice(0, 6)
                    .map(
                      (m) =>
                        `No.${m.bibNumber} ${m.name}(${m.missingSlots.join('・')})`,
                    )
                    .join('、')}
                  {sheetData.warnings.unassignedStandMembers.length > 6
                    ? ' ほか'
                    : ''}
                </li>
              )}
              {sheetData.warnings.conflictCells.length > 0 && (
                <li>
                  同一シフト・同一役割内で近接組（組差3組以内）の重複が{' '}
                  {sheetData.warnings.conflictCells.length} 枠あります：
                  {sheetData.warnings.conflictCells
                    .map(
                      (c) =>
                        `${c.slotLabel}・${c.role}（${c.pairs.join(' / ')}）`,
                    )
                    .join(' ／ ')}
                </li>
              )}
            </ul>
          </div>
        )}
      </div>

      {/* ==================================================
          帳票本体（印刷対象エリア）
         ================================================== */}
      <div
        className={`mx-auto ${
          isLandscape ? 'max-w-[1400px]' : 'max-w-[960px]'
        } print:max-w-none print:w-full`}
      >
        {/* --------------------------------------------------
            モード1：3区分一括マトリクス表（A4横・会場掲示用）
           -------------------------------------------------- */}
        {layoutMode === 'MATRIX' && (
          <section className="bg-white border border-slate-300 print:border-0 rounded-xl print:rounded-none shadow-sm print:shadow-none p-6 print:p-0 space-y-3">
            <header className="border-b-2 border-slate-900 pb-2 flex items-end justify-between gap-4">
              <div>
                <p className="text-[11px] font-bold text-slate-600">
                  {headerInfo.title}（{headerInfo.date} / {headerInfo.venue}）
                </p>
                <h2 className="text-lg font-black text-slate-900 tracking-tight">
                  当日役員シフト 担当一覧表（3区分マトリクス・立順付き）
                </h2>
              </div>
              <div className="text-right text-[10px] text-slate-600 font-mono leading-tight">
                <div>出力日時: {printedAtLabel}</div>
                <div>
                  午前:{sheetData.slotTotals.morning}名 / 午後前半:
                  {sheetData.slotTotals.afternoonFirst}名 / 午後後半:
                  {sheetData.slotTotals.afternoonSecond}名（実人数:
                  {sheetData.uniqueAssignedCount}名）
                </div>
              </div>
            </header>

            <table className="w-full border-collapse border border-slate-800 text-[11px] leading-snug">
              <thead>
                <tr className="bg-slate-100">
                  <th className="border border-slate-800 py-1.5 px-2 text-center font-black w-20">
                    役割
                  </th>
                  {STAFF_SHIFT_SLOTS.map((slot) => (
                    <th
                      key={slot.key}
                      className="border border-slate-800 py-1.5 px-2 text-left font-black w-[30%]"
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span>{slot.shortLabel}</span>
                        <span className="text-[10px] font-mono font-bold text-slate-700">
                          計 {sheetData.slotTotals[slot.key]}名
                        </span>
                      </div>
                      <div className="text-[9px] font-medium text-slate-600">
                        {slot.description}
                      </div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {ACTIVE_STAFF_ROLES.map((role) => (
                  <tr key={role} className="break-inside-avoid">
                    <th className="border border-slate-800 py-2 px-1.5 bg-slate-50 text-center align-top font-black text-slate-900">
                      <div className="text-xs">{role}</div>
                    </th>
                    {STAFF_SHIFT_SLOTS.map((slot) => {
                      const members = sheetData.matrix[role][slot.key];
                      return (
                        <td
                          key={slot.key}
                          className="border border-slate-800 py-1.5 px-2 align-top"
                        >
                          {members.length === 0 ? (
                            <span className="text-[10px] text-slate-400 italic">
                              （割当なし）
                            </span>
                          ) : (
                            <ul className="space-y-1">
                              {members.map((m: ShiftMemberEntry) => (
                                <li
                                  key={`${m.participant.id}-${slot.key}`}
                                  className="flex flex-wrap items-baseline justify-between gap-x-1.5 gap-y-0.5 border-b border-dotted border-slate-300 last:border-b-0 pb-0.5 last:pb-0"
                                >
                                  <div className="flex flex-wrap items-baseline gap-1">
                                    {showBibNumber && (
                                      <span className="font-mono text-[10px] font-bold text-slate-600">
                                        No.{m.participant.bibNumber}
                                      </span>
                                    )}
                                    <span className="font-bold text-slate-900">
                                      {m.participant.name}
                                    </span>
                                    {showOrganization &&
                                      m.participant.organization && (
                                        <span className="text-[9px] text-slate-600">
                                          ({m.participant.organization})
                                        </span>
                                      )}
                                    {m.multiShiftBadge && (
                                      <span className="text-[9px] font-black border border-slate-700 px-1 rounded-xs leading-tight">
                                        {m.multiShiftBadge}
                                      </span>
                                    )}
                                    {showConflictMark &&
                                      m.proximityConflicts.length > 0 && (
                                        <span className="text-[9px] font-black bg-amber-100 border border-amber-700 text-amber-950 px-1 rounded-xs leading-tight">
                                          ▲近接
                                        </span>
                                      )}
                                  </div>
                                  <span className="font-mono text-[10px] font-semibold text-slate-700 shrink-0">
                                    {m.standLabel}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>

            <footer className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-600 pt-1">
              <div>
                ※各枠内は該当シフトの組番号昇順で表示。
                [終日]＝全3区分担当、[2区分]＝2区分担当
                {showConflictMark &&
                  '、▲近接＝同一シフト・同一役割内で組差3組以内（抜け番カバー要確認）'}
              </div>
              <div className="font-bold text-slate-800">
                引き継ぎ目安：午後後半担当は第2ステージ残り2組時点で各持ち場へ合流
              </div>
            </footer>
          </section>
        )}

        {/* --------------------------------------------------
            モード2：シフト別 配布シート（A4縦・3ページ固定）
           -------------------------------------------------- */}
        {layoutMode === 'BY_SHIFT' && (
          <div className="space-y-6 print:space-y-0">
            {STAFF_SHIFT_SLOTS.map((slot, slotIdx) => {
              const isLastPage = slotIdx === STAFF_SHIFT_SLOTS.length - 1;
              const handover = SHIFT_HANDOVER_NOTES[slot.key];

              return (
                <section
                  key={slot.key}
                  className={`bg-white border border-slate-300 print:border-0 rounded-xl print:rounded-none shadow-sm print:shadow-none p-6 print:p-0 space-y-3 ${
                    !isLastPage ? 'print:break-after-page' : ''
                  }`}
                >
                  <header className="border-b-2 border-slate-900 pb-2 flex items-end justify-between gap-3">
                    <div>
                      <p className="text-[11px] font-bold text-slate-600">
                        {headerInfo.title}（{headerInfo.date} /{' '}
                        {headerInfo.venue}）
                      </p>
                      <h2 className="text-lg font-black text-slate-900">
                        【{slot.label}】役員担当 配布シート — {slot.description}
                      </h2>
                      <p className="text-[11px] font-bold text-slate-800 mt-0.5">
                        {handover.meetingGuide}
                      </p>
                    </div>
                    <div className="text-right text-[10px] font-mono text-slate-600 shrink-0">
                      <div>
                        ページ {slotIdx + 1} / {STAFF_SHIFT_SLOTS.length}
                      </div>
                      <div>担当合計: {sheetData.slotTotals[slot.key]} 名</div>
                      <div>出力: {printedAtLabel}</div>
                    </div>
                  </header>

                  <div className="space-y-2.5">
                    {ACTIVE_STAFF_ROLES.map((role) => {
                      const members = sheetData.matrix[role][slot.key];
                      return (
                        <div
                          key={role}
                          className="border border-slate-800 rounded-md overflow-hidden break-inside-avoid"
                        >
                          <div className="bg-slate-100 border-b border-slate-800 px-3 py-1 flex items-center justify-between">
                            <span className="font-black text-xs text-slate-900">
                              {role}
                            </span>
                            <span className="font-mono text-[11px] font-bold text-slate-700">
                              担当 {members.length} 名
                            </span>
                          </div>

                          {members.length === 0 ? (
                            <div className="px-3 py-2 text-[11px] text-slate-400 italic">
                              （このシフト枠の割当はありません）
                            </div>
                          ) : (
                            <table className="w-full border-collapse text-[11px]">
                              <thead>
                                <tr className="bg-slate-50 border-b border-slate-300 text-slate-600 text-[10px]">
                                  {showBibNumber && (
                                    <th className="py-1 px-2 text-left w-14">
                                      No.
                                    </th>
                                  )}
                                  <th className="py-1 px-2 text-left">氏名</th>
                                  {showOrganization && (
                                    <th className="py-1 px-2 text-left">
                                      所属団体
                                    </th>
                                  )}
                                  <th className="py-1 px-2 text-left w-40">
                                    {slot.key === 'morning'
                                      ? '午前立順'
                                      : '午後立順'}
                                  </th>
                                  <th className="py-1 px-2 text-left w-28">
                                    区分・注意
                                  </th>
                                  {showNotes && (
                                    <th className="py-1 px-2 text-left">
                                      備考
                                    </th>
                                  )}
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-200">
                                {members.map((m) => (
                                  <tr key={m.participant.id}>
                                    {showBibNumber && (
                                      <td className="py-1 px-2 font-mono font-bold text-slate-700">
                                        {m.participant.bibNumber}
                                      </td>
                                    )}
                                    <td className="py-1 px-2 font-bold text-slate-900">
                                      {m.participant.name}
                                    </td>
                                    {showOrganization && (
                                      <td className="py-1 px-2 text-slate-700">
                                        {m.participant.organization || '—'}
                                      </td>
                                    )}
                                    <td className="py-1 px-2 font-mono font-semibold text-slate-800">
                                      {m.standLabel}
                                    </td>
                                    <td className="py-1 px-2">
                                      <div className="flex flex-wrap items-center gap-1">
                                        {m.multiShiftBadge && (
                                          <span className="text-[9px] font-black border border-slate-700 px-1 rounded-xs">
                                            {m.multiShiftBadge}
                                          </span>
                                        )}
                                        {showConflictMark &&
                                          m.proximityConflicts.length > 0 && (
                                            <span className="text-[9px] font-black bg-amber-100 border border-amber-700 text-amber-950 px-1 rounded-xs">
                                              ▲近接
                                            </span>
                                          )}
                                        {!m.multiShiftBadge &&
                                          (!showConflictMark ||
                                            m.proximityConflicts.length ===
                                              0) && (
                                            <span className="text-[10px] text-slate-400">
                                              —
                                            </span>
                                          )}
                                      </div>
                                    </td>
                                    {showNotes && (
                                      <td className="py-1 px-2 text-[10px] text-slate-700">
                                        {m.participant.notes || ''}
                                      </td>
                                    )}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {showHandoverBox && (
                    <div className="border-2 border-slate-800 rounded-md p-3 space-y-2 break-inside-avoid">
                      <div className="text-xs font-black text-slate-900 flex items-center gap-1.5">
                        <CheckSquare className="w-3.5 h-3.5" />【{slot.label}
                        】持ち場引き継ぎチェック欄
                      </div>
                      <ul className="space-y-1 text-[11px] text-slate-800">
                        {handover.checklist.map((item) => (
                          <li key={item} className="flex items-start gap-2">
                            <span className="font-mono font-bold">□</span>
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                      <div className="pt-1.5 border-t border-dashed border-slate-400 text-[10px] text-slate-600">
                        特記事項・棄権者メモ：
                        <div className="h-8" />
                      </div>
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}

        {/* --------------------------------------------------
            モード3：役員個人別 担当早見表（A4縦・受付/控え室用）
           -------------------------------------------------- */}
        {layoutMode === 'INDIVIDUAL' && (
          <section className="bg-white border border-slate-300 print:border-0 rounded-xl print:rounded-none shadow-sm print:shadow-none p-6 print:p-0 space-y-3">
            <header className="border-b-2 border-slate-900 pb-2 flex items-end justify-between gap-4">
              <div>
                <p className="text-[11px] font-bold text-slate-600">
                  {headerInfo.title}（{headerInfo.date} / {headerInfo.venue}）
                </p>
                <h2 className="text-lg font-black text-slate-900">
                  役員個人別 担当シフト早見表（
                  {individualSort === 'bibNumber' ? 'ゼッケン順' : '50音順'}）
                </h2>
              </div>
              <div className="text-right text-[10px] font-mono text-slate-600">
                <div>出力日時: {printedAtLabel}</div>
                <div>担当役員合計: {sortedIndividualRows.length} 名</div>
              </div>
            </header>

            {sortedIndividualRows.length === 0 ? (
              <div className="p-12 text-center text-xs text-slate-400 border border-dashed border-slate-300 rounded-lg">
                役員役割が割り当てられている選手はまだいません。
              </div>
            ) : (
              <table className="w-full border-collapse border border-slate-800 text-[11px]">
                <thead>
                  <tr className="bg-slate-100 text-slate-900">
                    {showBibNumber && (
                      <th className="border border-slate-800 py-1.5 px-2 text-center w-12 font-black">
                        No.
                      </th>
                    )}
                    <th className="border border-slate-800 py-1.5 px-2 text-left font-black">
                      氏名
                    </th>
                    {showOrganization && (
                      <th className="border border-slate-800 py-1.5 px-2 text-left font-black">
                        所属団体
                      </th>
                    )}
                    <th className="border border-slate-800 py-1.5 px-2 text-left font-black w-32">
                      午前立順
                    </th>
                    <th className="border border-slate-800 py-1.5 px-2 text-left font-black w-32">
                      午後立順
                    </th>
                    <th className="border border-slate-800 py-1.5 px-2 text-center font-black w-20">
                      午前
                      <div className="text-[9px] font-medium text-slate-600">
                        (第1S)
                      </div>
                    </th>
                    <th className="border border-slate-800 py-1.5 px-2 text-center font-black w-20">
                      午後前半
                      <div className="text-[9px] font-medium text-slate-600">
                        (第2S)
                      </div>
                    </th>
                    <th className="border border-slate-800 py-1.5 px-2 text-center font-black w-20">
                      午後後半
                      <div className="text-[9px] font-medium text-slate-600">
                        (第3S+競射)
                      </div>
                    </th>
                    {showNotes && (
                      <th className="border border-slate-800 py-1.5 px-2 text-left font-black">
                        備考
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {sortedIndividualRows.map((row) => (
                    <tr
                      key={row.participant.id}
                      className="break-inside-avoid even:bg-slate-50/60"
                    >
                      {showBibNumber && (
                        <td className="border border-slate-800 py-1 px-2 text-center font-mono font-bold">
                          {row.participant.bibNumber}
                        </td>
                      )}
                      <td className="border border-slate-800 py-1 px-2 font-bold text-slate-900">
                        <span>{row.participant.name}</span>
                        {row.multiShiftBadge && (
                          <span className="ml-1 text-[9px] font-black border border-slate-700 px-1 rounded-xs">
                            {row.multiShiftBadge}
                          </span>
                        )}
                      </td>
                      {showOrganization && (
                        <td className="border border-slate-800 py-1 px-2 text-slate-700">
                          {row.participant.organization || '—'}
                        </td>
                      )}
                      <td className="border border-slate-800 py-1 px-2 font-mono text-[10px]">
                        {row.morningStandLabel}
                      </td>
                      <td className="border border-slate-800 py-1 px-2 font-mono text-[10px]">
                        {row.afternoonStandLabel}
                      </td>
                      <td className="border border-slate-800 py-1 px-2 text-center font-bold">
                        {row.shiftRoles.morning === '無し' ? (
                          <span className="text-slate-300">—</span>
                        ) : (
                          row.shiftRoles.morning
                        )}
                      </td>
                      <td className="border border-slate-800 py-1 px-2 text-center font-bold">
                        {row.shiftRoles.afternoonFirst === '無し' ? (
                          <span className="text-slate-300">—</span>
                        ) : (
                          row.shiftRoles.afternoonFirst
                        )}
                      </td>
                      <td className="border border-slate-800 py-1 px-2 text-center font-bold">
                        {row.shiftRoles.afternoonSecond === '無し' ? (
                          <span className="text-slate-300">—</span>
                        ) : (
                          row.shiftRoles.afternoonSecond
                        )}
                      </td>
                      {showNotes && (
                        <td className="border border-slate-800 py-1 px-2 text-[10px] text-slate-700">
                          {row.participant.notes || ''}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        )}
      </div>
    </main>
  );
}
