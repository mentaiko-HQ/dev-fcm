/**
 * 【本部管理画面用 大型モニターサイネージ遠隔操作パネル】
 *
 * 役割:
 * - Firestore の matches/match_2026_mentaiko ドキュメントをリアルタイム購読・更新し、
 *   会場大型ディスプレイ（/signage）のモードおよび切替秒数を本部から遠隔制御する。
 *
 * 対応フィールド（/signage/page.tsx と完全整合）:
 * - signageMode: 'AUTO' | 'CALL_ONLY' | 'RESULTS_ONLY'
 * - signageCallDurationSec: 5〜300（デフォルト 15秒）
 * - signageResultsDurationSec: 5〜300（デフォルト 12秒）
 * - signageCallPrioritySec: 5〜300（デフォルト 30秒）
 *
 * フールプルーフ設計:
 * - 秒数入力は 5〜300 秒の範囲へ自動クランプし、不正値・NaN・0秒設定による画面点滅を防止。
 * - モード切替（AUTO / CALL_ONLY / RESULTS_ONLY）はワンクリックで即時反映。
 * - 秒数変更はプリセット選択または数値入力後に「秒数設定を反映」ボタンで確定保存。
 *
 * フェイルセーフ設計:
 * - updateDoc を主経路とし、ドキュメント未作成（not-found）の場合のみ setDoc(merge: true) へフォールバック。
 * - 権限エラー（permission-denied）検知時は firestore.rules 確認を促す具体的エラーを表示。
 */

'use client';

import React, { useEffect, useState } from 'react';
import {
  doc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { db, isFirebaseConfigured, isFirestoreAvailable } from '@/lib/firebase';
import { Button } from '@/components/ui/button';
import {
  Monitor,
  BellRing,
  Trophy,
  ArrowLeftRight,
  Clock,
  Save,
  Loader2,
  CheckCircle2,
  AlertCircle,
  ExternalLink,
} from 'lucide-react';

export type SignageDisplayMode = 'AUTO' | 'CALL_ONLY' | 'RESULTS_ONLY';

interface SignageControlPanelProps {
  matchId?: string;
}

const DEFAULT_MATCH_ID = 'match_2026_mentaiko';
const DEFAULT_CALL_DURATION_SEC = 15;
const DEFAULT_RESULTS_DURATION_SEC = 12;
const DEFAULT_CALL_PRIORITY_SEC = 30;
const MIN_DURATION_SEC = 5;
const MAX_DURATION_SEC = 300;

function sanitizeSignageMode(val: unknown): SignageDisplayMode {
  if (val === 'CALL_ONLY' || val === 'RESULTS_ONLY' || val === 'AUTO') {
    return val;
  }
  return 'AUTO';
}

function clampSeconds(val: unknown, fallback: number): number {
  const num =
    typeof val === 'number'
      ? val
      : typeof val === 'string' && val.trim() !== ''
        ? Number(val)
        : Number.NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(MIN_DURATION_SEC, Math.min(MAX_DURATION_SEC, Math.floor(num)));
}

function extractFirebaseErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    return String((err as { code: unknown }).code);
  }
  return '';
}

export function SignageControlPanel({
  matchId = DEFAULT_MATCH_ID,
}: SignageControlPanelProps) {
  const isDbReady = isFirebaseConfigured && isFirestoreAvailable(db);

  const [currentMode, setCurrentMode] = useState<SignageDisplayMode>('AUTO');
  const [savedCallSec, setSavedCallSec] = useState<number>(
    DEFAULT_CALL_DURATION_SEC,
  );
  const [savedResultsSec, setSavedResultsSec] = useState<number>(
    DEFAULT_RESULTS_DURATION_SEC,
  );
  const [savedPrioritySec, setSavedPrioritySec] = useState<number>(
    DEFAULT_CALL_PRIORITY_SEC,
  );

  const [callSecInput, setCallSecInput] = useState<string>(
    String(DEFAULT_CALL_DURATION_SEC),
  );
  const [resultsSecInput, setResultsSecInput] = useState<string>(
    String(DEFAULT_RESULTS_DURATION_SEC),
  );
  const [prioritySecInput, setPrioritySecInput] = useState<string>(
    String(DEFAULT_CALL_PRIORITY_SEC),
  );

  const [isUpdatingMode, setIsUpdatingMode] = useState<boolean>(false);
  const [isSavingDurations, setIsSavingDurations] = useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string>(() =>
    !isDbReady ? 'Firebaseデータベースに接続されていません。' : '',
  );

  // Firestore matches/{matchId} のサイネージ設定をリアルタイム購読
  useEffect(() => {
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) return;

    const matchDocRef = doc(db, 'matches', matchId);
    const unsubscribe = onSnapshot(
      matchDocRef,
      (snap) => {
        if (!snap.exists()) return;
        const data = snap.data() as Record<string, unknown>;

        const mode = sanitizeSignageMode(data.signageMode);
        const callSec = clampSeconds(
          data.signageCallDurationSec,
          DEFAULT_CALL_DURATION_SEC,
        );
        const resultsSec = clampSeconds(
          data.signageResultsDurationSec,
          DEFAULT_RESULTS_DURATION_SEC,
        );
        const prioritySec = clampSeconds(
          data.signageCallPrioritySec,
          DEFAULT_CALL_PRIORITY_SEC,
        );

        setCurrentMode(mode);
        setSavedCallSec(callSec);
        setSavedResultsSec(resultsSec);
        setSavedPrioritySec(prioritySec);
        setCallSecInput(String(callSec));
        setResultsSecInput(String(resultsSec));
        setPrioritySecInput(String(prioritySec));
      },
      (err) => {
        console.error('【サイネージ設定購読エラー】:', err);
        setErrorMessage('サイネージ設定の読み込みに失敗しました。');
      },
    );

    return () => unsubscribe();
  }, [matchId]);

  const writeMatchSignageFields = async (
    payload: Record<string, unknown>,
  ): Promise<void> => {
    const matchDocRef = doc(db, 'matches', matchId);
    const withTimestamp = {
      ...payload,
      updatedAt: serverTimestamp(),
    };

    try {
      await updateDoc(matchDocRef, withTimestamp);
    } catch (err: unknown) {
      const code = extractFirebaseErrorCode(err);
      if (code === 'not-found') {
        await setDoc(matchDocRef, withTimestamp, { merge: true });
        return;
      }
      throw err;
    }
  };

  const handleSelectMode = async (nextMode: SignageDisplayMode) => {
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) return;
    if (nextMode === currentMode) return;

    setIsUpdatingMode(true);
    setErrorMessage('');
    setStatusMessage('');

    try {
      await writeMatchSignageFields({
        signageMode: nextMode,
      });

      const modeLabel =
        nextMode === 'AUTO'
          ? '自動交互表示'
          : nextMode === 'CALL_ONLY'
            ? '招集画面に固定'
            : '成績サマリー画面に固定';

      setStatusMessage(`大型モニターの表示モードを「${modeLabel}」へ切り替えました。`);
      window.setTimeout(() => setStatusMessage(''), 3000);
    } catch (err: unknown) {
      console.error('【サイネージモード更新エラー】:', err);
      const code = extractFirebaseErrorCode(err);
      if (code === 'permission-denied') {
        setErrorMessage(
          '権限エラーにより更新できませんでした。運営ログイン状態または firestore.rules の matches 更新許可フィールドを確認してください。',
        );
      } else {
        setErrorMessage('サイネージモードの更新に失敗しました。');
      }
    } finally {
      setIsUpdatingMode(false);
    }
  };

  const handleSaveDurations = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) return;

    const safeCallSec = clampSeconds(callSecInput, savedCallSec);
    const safeResultsSec = clampSeconds(resultsSecInput, savedResultsSec);
    const safePrioritySec = clampSeconds(prioritySecInput, savedPrioritySec);

    setCallSecInput(String(safeCallSec));
    setResultsSecInput(String(safeResultsSec));
    setPrioritySecInput(String(safePrioritySec));

    setIsSavingDurations(true);
    setErrorMessage('');
    setStatusMessage('');

    try {
      await writeMatchSignageFields({
        signageCallDurationSec: safeCallSec,
        signageResultsDurationSec: safeResultsSec,
        signageCallPrioritySec: safePrioritySec,
      });

      setStatusMessage(
        `切替秒数を反映しました（招集 ${safeCallSec}秒 / 成績 ${safeResultsSec}秒 / 新規招集優先 ${safePrioritySec}秒）。`,
      );
      window.setTimeout(() => setStatusMessage(''), 3000);
    } catch (err: unknown) {
      console.error('【サイネージ秒数更新エラー】:', err);
      const code = extractFirebaseErrorCode(err);
      if (code === 'permission-denied') {
        setErrorMessage(
          '権限エラーにより秒数を保存できませんでした。firestore.rules の matches 更新許可フィールドを確認してください。',
        );
      } else {
        setErrorMessage('切替秒数の保存に失敗しました。');
      }
    } finally {
      setIsSavingDurations(false);
    }
  };

  const applyPreset = (callSec: number, resultsSec: number, prioritySec: number) => {
    setCallSecInput(String(callSec));
    setResultsSecInput(String(resultsSec));
    setPrioritySecInput(String(prioritySec));
  };

  const parsedCallSec = clampSeconds(callSecInput, savedCallSec);
  const parsedResultsSec = clampSeconds(resultsSecInput, savedResultsSec);
  const parsedPrioritySec = clampSeconds(prioritySecInput, savedPrioritySec);

  const isDurationDirty =
    parsedCallSec !== savedCallSec ||
    parsedResultsSec !== savedResultsSec ||
    parsedPrioritySec !== savedPrioritySec;

  return (
    <section className="w-full bg-white border border-slate-200/80 rounded-2xl p-5 shadow-sm space-y-5">
      {/* ヘッダー */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 pb-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 bg-slate-900 text-white text-xs font-bold px-2.5 py-1 rounded-full">
              <Monitor className="w-3.5 h-3.5 text-amber-400" />
              大型モニター遠隔操作
            </span>
            <span className="text-[11px] font-mono text-slate-500">
              対象: /signage
            </span>
          </div>
          <h2 className="text-base sm:text-lg font-black text-slate-900">
            サイネージ表示モード・切替秒数コントロール
          </h2>
          <p className="text-xs text-slate-500 font-medium">
            モニター側PCを操作せず、招集画面と表彰・成績サマリーの自動交互表示／画面固定をリアルタイムに切り替えます。
          </p>
        </div>

        <a
          href="/signage"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 px-3 py-2 rounded-xl transition-colors self-start sm:self-auto shrink-0"
        >
          <ExternalLink className="w-3.5 h-3.5" />
          /signage を別タブで開く
        </a>
      </div>

      {/* ステータス／エラー表示 */}
      {statusMessage && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-emerald-800 text-xs font-bold flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>{statusMessage}</span>
        </div>
      )}

      {errorMessage && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-red-700 text-xs font-bold flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* 1. 表示モード即時切替ボタン（3択） */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <span className="text-xs font-bold text-slate-700">
            表示モード（クリックで即時反映）
          </span>
          {isUpdatingMode && (
            <span className="text-[11px] font-bold text-slate-500 flex items-center gap-1">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              反映中...
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <button
            type="button"
            disabled={isUpdatingMode || !isDbReady}
            onClick={() => handleSelectMode('AUTO')}
            className={`text-left p-3.5 rounded-xl border-2 transition-all disabled:opacity-50 ${
              currentMode === 'AUTO'
                ? 'border-slate-900 bg-slate-900 text-white shadow-xs'
                : 'border-slate-200 bg-slate-50 hover:bg-white text-slate-800'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-black flex items-center gap-1.5">
                <ArrowLeftRight
                  className={`w-4 h-4 ${
                    currentMode === 'AUTO' ? 'text-amber-400' : 'text-slate-600'
                  }`}
                />
                自動交互表示（通常運用）
              </span>
              {currentMode === 'AUTO' && (
                <span className="text-[10px] font-black bg-amber-400 text-slate-950 px-2 py-0.5 rounded-full">
                  適用中
                </span>
              )}
            </div>
            <p
              className={`text-[11px] mt-1.5 leading-relaxed ${
                currentMode === 'AUTO' ? 'text-slate-300' : 'text-slate-500'
              }`}
            >
              招集画面と成績サマリーを設定秒数ごとに交互表示（新規招集時は即座に招集画面へ割り込み）
            </p>
          </button>

          <button
            type="button"
            disabled={isUpdatingMode || !isDbReady}
            onClick={() => handleSelectMode('CALL_ONLY')}
            className={`text-left p-3.5 rounded-xl border-2 transition-all disabled:opacity-50 ${
              currentMode === 'CALL_ONLY'
                ? 'border-amber-500 bg-amber-50 text-amber-950 shadow-xs'
                : 'border-slate-200 bg-slate-50 hover:bg-white text-slate-800'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-black flex items-center gap-1.5">
                <BellRing className="w-4 h-4 text-amber-600" />
                招集画面に固定
              </span>
              {currentMode === 'CALL_ONLY' && (
                <span className="text-[10px] font-black bg-amber-500 text-white px-2 py-0.5 rounded-full">
                  適用中
                </span>
              )}
            </div>
            <p className="text-[11px] mt-1.5 text-slate-600 leading-relaxed">
              進行混雑時や午前・午後開始直後など、招集案内のみを常時表示したい場合に使用
            </p>
          </button>

          <button
            type="button"
            disabled={isUpdatingMode || !isDbReady}
            onClick={() => handleSelectMode('RESULTS_ONLY')}
            className={`text-left p-3.5 rounded-xl border-2 transition-all disabled:opacity-50 ${
              currentMode === 'RESULTS_ONLY'
                ? 'border-emerald-600 bg-emerald-50 text-emerald-950 shadow-xs'
                : 'border-slate-200 bg-slate-50 hover:bg-white text-slate-800'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-black flex items-center gap-1.5">
                <Trophy className="w-4 h-4 text-emerald-600" />
                成績サマリーに固定
              </span>
              {currentMode === 'RESULTS_ONLY' && (
                <span className="text-[10px] font-black bg-emerald-600 text-white px-2 py-0.5 rounded-full">
                  適用中
                </span>
              )}
            </div>
            <p className="text-[11px] mt-1.5 text-slate-600 leading-relaxed">
              昼休憩・全立終了後・表彰式前など、上位順位や皆中者一覧を常時投影したい場合に使用
            </p>
          </button>
        </div>
      </div>

      {/* 2. 自動切替秒数・招集割り込み固定秒数の設定 */}
      <form
        onSubmit={handleSaveDurations}
        className="bg-slate-50 border border-slate-200/80 rounded-xl p-4 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-slate-500" />
            自動交互表示の切替秒数設定（5〜300秒）
          </span>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[10px] font-bold text-slate-400">
              プリセット:
            </span>
            <button
              type="button"
              onClick={() => applyPreset(15, 12, 30)}
              className="text-[11px] font-bold px-2.5 py-1 rounded-lg bg-white border border-slate-200 hover:border-slate-400 text-slate-700"
            >
              標準 (15 / 12 / 30秒)
            </button>
            <button
              type="button"
              onClick={() => applyPreset(20, 10, 45)}
              className="text-[11px] font-bold px-2.5 py-1 rounded-lg bg-white border border-slate-200 hover:border-slate-400 text-slate-700"
            >
              進行重視 (20 / 10 / 45秒)
            </button>
            <button
              type="button"
              onClick={() => applyPreset(10, 20, 20)}
              className="text-[11px] font-bold px-2.5 py-1 rounded-lg bg-white border border-slate-200 hover:border-slate-400 text-slate-700"
            >
              成績重視 (10 / 20 / 20秒)
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <label className="bg-white border border-slate-200 rounded-xl p-3 space-y-1.5 block">
            <span className="text-[11px] font-bold text-slate-700 block">
              招集画面の表示時間（秒）
            </span>
            <input
              type="number"
              min={MIN_DURATION_SEC}
              max={MAX_DURATION_SEC}
              value={callSecInput}
              onChange={(e) => setCallSecInput(e.target.value)}
              className="w-full px-3 py-1.5 bg-slate-50 border border-slate-300 rounded-lg text-sm font-mono font-black text-slate-900 outline-none focus:bg-white focus:border-slate-900"
            />
            <span className="text-[10px] text-slate-400 block">
              現在の反映値: {savedCallSec} 秒
            </span>
          </label>

          <label className="bg-white border border-slate-200 rounded-xl p-3 space-y-1.5 block">
            <span className="text-[11px] font-bold text-slate-700 block">
              成績サマリーの表示時間（秒）
            </span>
            <input
              type="number"
              min={MIN_DURATION_SEC}
              max={MAX_DURATION_SEC}
              value={resultsSecInput}
              onChange={(e) => setResultsSecInput(e.target.value)}
              className="w-full px-3 py-1.5 bg-slate-50 border border-slate-300 rounded-lg text-sm font-mono font-black text-slate-900 outline-none focus:bg-white focus:border-slate-900"
            />
            <span className="text-[10px] text-slate-400 block">
              現在の反映値: {savedResultsSec} 秒
            </span>
          </label>

          <label className="bg-white border border-slate-200 rounded-xl p-3 space-y-1.5 block">
            <span className="text-[11px] font-bold text-slate-700 block">
              新規招集時の優先固定（秒）
            </span>
            <input
              type="number"
              min={MIN_DURATION_SEC}
              max={MAX_DURATION_SEC}
              value={prioritySecInput}
              onChange={(e) => setPrioritySecInput(e.target.value)}
              className="w-full px-3 py-1.5 bg-slate-50 border border-slate-300 rounded-lg text-sm font-mono font-black text-slate-900 outline-none focus:bg-white focus:border-slate-900"
            />
            <span className="text-[10px] text-slate-400 block">
              現在の反映値: {savedPrioritySec} 秒
            </span>
          </label>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <p className="text-[11px] text-slate-500">
            保存すると、稼働中の大型モニター（/signage）へページ再読み込みなしで即時反映されます。
          </p>

          <Button
            type="submit"
            size="sm"
            disabled={isSavingDurations || !isDurationDirty || !isDbReady}
            className="bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs h-9 px-4 rounded-xl disabled:opacity-40"
          >
            {isSavingDurations ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" />
                保存中...
              </>
            ) : (
              <>
                <Save className="w-3.5 h-3.5 mr-1.5 text-amber-400" />
                秒数設定を反映
              </>
            )}
          </Button>
        </div>
      </form>
    </section>
  );
}