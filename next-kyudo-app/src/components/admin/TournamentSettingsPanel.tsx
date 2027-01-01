/**
 * 【運営管理用: 大会基本設定パネル（方針2：次回大会以降もチーム完結運用）】
 * src/components/admin/TournamentSettingsPanel.tsx
 *
 * 役割:
 * - 大会名称・開催日・会場・主催者表記・1名あたり参加費・送金先PayPay ID・
 *   事務局連絡先メール・自動送信メール差出人名・サイネージ投影URLを
 *   Firestore（matches/{matchId}）へ一元保存する。
 * - 保存内容は useTournamentSettings() およびサーバーサイド REST 取得経由で
 *   全画面・メール送信APIへ反映される。
 *
 * フールプルーフ設計（操作ミス・不正入力の入口遮断）:
 * - 必須項目の空欄、参加費の負数・非数値、メールアドレス形式不正、URL形式不正を保存前に遮断。
 * - 変更がない場合は保存ボタンを非活性化し、不要な書き込みを防止。
 * - 編集中（未保存）の項目がある場合はリアルタイム購読による上書きをブロックしローカル入力を保護。
 * - 送信処理中はボタンを非活性化して二重送信を防止。
 *
 * フェイルセーフ設計（障害時の安全縮退）:
 * - setDoc(..., { merge: true }) を採用し、進行状態（currentRound 等）や受付期間設定を破壊せず更新。
 * - Firestore 未接続・通信エラー時でも例外を捕捉し、入力状態を維持したままエラー通知を表示。
 */

'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { doc, onSnapshot, serverTimestamp, setDoc } from 'firebase/firestore';
import { db, isFirebaseConfigured, isFirestoreAvailable } from '@/lib/firebase';
import {
  DEFAULT_MATCH_ID,
  DEFAULT_TOURNAMENT_SETTINGS,
  TournamentSettings,
  normalizeTournamentSettings,
} from '@/lib/tournamentConfig';
import { Button } from '@/components/ui/button';
import {
  Settings,
  Save,
  RotateCcw,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Calendar,
  Building2,
  CreditCard,
  Mail,
  Globe,
  Info,
} from 'lucide-react';

interface TournamentSettingsPanelProps {
  matchId?: string;
}

interface FormDraft {
  title: string;
  date: string;
  venue: string;
  organizerName: string;
  entryFeePerPerson: string;
  paypayId: string;
  contactEmail: string;
  emailSenderName: string;
  signageUrl: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function settingsToDraft(settings: TournamentSettings): FormDraft {
  return {
    title: settings.title,
    date: settings.date,
    venue: settings.venue,
    organizerName: settings.organizerName,
    entryFeePerPerson: String(settings.entryFeePerPerson),
    paypayId: settings.paypayId,
    contactEmail: settings.contactEmail,
    emailSenderName: settings.emailSenderName,
    signageUrl: settings.signageUrl,
  };
}

function isDraftEqual(a: FormDraft, b: FormDraft): boolean {
  return (
    a.title.trim() === b.title.trim() &&
    a.date.trim() === b.date.trim() &&
    a.venue.trim() === b.venue.trim() &&
    a.organizerName.trim() === b.organizerName.trim() &&
    a.entryFeePerPerson.trim() === b.entryFeePerPerson.trim() &&
    a.paypayId.trim() === b.paypayId.trim() &&
    a.contactEmail.trim() === b.contactEmail.trim() &&
    a.emailSenderName.trim() === b.emailSenderName.trim() &&
    a.signageUrl.trim() === b.signageUrl.trim()
  );
}

export function TournamentSettingsPanel({
  matchId = DEFAULT_MATCH_ID,
}: TournamentSettingsPanelProps) {
  const isDbReady = isFirebaseConfigured && isFirestoreAvailable(db);

  const initialSettings = useMemo(
    () => ({ ...DEFAULT_TOURNAMENT_SETTINGS, matchId }),
    [matchId],
  );
  const initialDraft = useMemo(
    () => settingsToDraft(initialSettings),
    [initialSettings],
  );

  const [savedDraft, setSavedDraft] = useState<FormDraft>(initialDraft);
  const [draft, setDraft] = useState<FormDraft>(initialDraft);
  const [isLoading, setIsLoading] = useState<boolean>(() => isDbReady);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [hasRemotePendingUpdate, setHasRemotePendingUpdate] =
    useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const savedDraftRef = useRef<FormDraft>(initialDraft);
  const draftRef = useRef<FormDraft>(initialDraft);

  useEffect(() => {
    savedDraftRef.current = savedDraft;
  }, [savedDraft]);

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  // Firestore matches/{matchId} のリアルタイム購読
  useEffect(() => {
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) {
      return;
    }

    const matchDocRef = doc(db, 'matches', matchId);
    const unsubscribe = onSnapshot(
      matchDocRef,
      (snap) => {
        const normalized = snap.exists()
          ? normalizeTournamentSettings(
              snap.data() as Record<string, unknown>,
              matchId,
            )
          : { ...DEFAULT_TOURNAMENT_SETTINGS, matchId };

        const remoteDraft = settingsToDraft(normalized);
        const currentlyDirty = !isDraftEqual(
          draftRef.current,
          savedDraftRef.current,
        );

        savedDraftRef.current = remoteDraft;
        setSavedDraft(remoteDraft);

        if (currentlyDirty) {
          setHasRemotePendingUpdate(true);
        } else {
          draftRef.current = remoteDraft;
          setDraft(remoteDraft);
          setHasRemotePendingUpdate(false);
        }

        setIsLoading(false);
      },
      (error) => {
        console.error('【TournamentSettingsPanel】購読エラー:', error);
        setStatusMessage({
          type: 'error',
          text: '大会基本設定の読み込みに失敗しました。通信環境を確認してください。',
        });
        setIsLoading(false);
      },
    );

    return () => unsubscribe();
  }, [matchId]);

  const isDirty = useMemo(
    () => !isDraftEqual(draft, savedDraft),
    [draft, savedDraft],
  );

  const parsedFeePreview = useMemo(() => {
    const n = Number(draft.entryFeePerPerson.trim());
    if (!draft.entryFeePerPerson.trim() || !Number.isFinite(n) || n < 0) {
      return null;
    }
    return Math.floor(n);
  }, [draft.entryFeePerPerson]);

  const handleFieldChange = (field: keyof FormDraft, value: string) => {
    setDraft((prev) => ({ ...prev, [field]: value }));
    if (statusMessage) setStatusMessage(null);
  };

  const handleResetToSaved = () => {
    setDraft(savedDraft);
    setHasRemotePendingUpdate(false);
    setStatusMessage(null);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMessage(null);

    const trimmedTitle = draft.title.trim();
    const trimmedDate = draft.date.trim();
    const trimmedVenue = draft.venue.trim();
    const trimmedOrganizer = draft.organizerName.trim();
    const trimmedPaypayId = draft.paypayId.trim();
    const trimmedContactEmail = draft.contactEmail.trim();
    const trimmedSenderName = draft.emailSenderName.trim();
    const trimmedSignageUrl = draft.signageUrl.trim();
    const rawFee = draft.entryFeePerPerson.trim();

    if (!trimmedTitle) {
      setStatusMessage({ type: 'error', text: '大会名称を入力してください。' });
      return;
    }
    if (!trimmedDate) {
      setStatusMessage({ type: 'error', text: '開催日を入力してください。' });
      return;
    }
    if (!trimmedVenue) {
      setStatusMessage({ type: 'error', text: '会場名を入力してください。' });
      return;
    }
    if (!trimmedOrganizer) {
      setStatusMessage({
        type: 'error',
        text: '主催者・フッター表記を入力してください。',
      });
      return;
    }

    const numericFee = Number(rawFee);
    if (
      rawFee === '' ||
      !Number.isFinite(numericFee) ||
      !Number.isInteger(numericFee) ||
      numericFee < 0
    ) {
      setStatusMessage({
        type: 'error',
        text: '1名あたり参加費は 0 以上の整数（半角数字）で入力してください。',
      });
      return;
    }

    if (!trimmedPaypayId) {
      setStatusMessage({
        type: 'error',
        text: '送金先 PayPay ID を入力してください。',
      });
      return;
    }

    if (!EMAIL_PATTERN.test(trimmedContactEmail)) {
      setStatusMessage({
        type: 'error',
        text: '事務局連絡先メールアドレスの形式が正しくありません。',
      });
      return;
    }

    if (!trimmedSenderName) {
      setStatusMessage({
        type: 'error',
        text: '自動送信メールの差出人表示名を入力してください。',
      });
      return;
    }

    if (
      trimmedSignageUrl &&
      !trimmedSignageUrl.startsWith('https://') &&
      !trimmedSignageUrl.startsWith('http://')
    ) {
      setStatusMessage({
        type: 'error',
        text: 'サイネージ投影URLは https:// または http:// から始まる形式で入力してください（空欄可）。',
      });
      return;
    }

    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) {
      setStatusMessage({
        type: 'error',
        text: 'Firebase データベースが未接続のため保存できません。',
      });
      return;
    }

    setIsSaving(true);

    try {
      const matchDocRef = doc(db, 'matches', matchId);
      const payload = {
        matchId,
        title: trimmedTitle,
        date: trimmedDate,
        venue: trimmedVenue,
        organizerName: trimmedOrganizer,
        entryFeePerPerson: numericFee,
        paypayId: trimmedPaypayId,
        contactEmail: trimmedContactEmail,
        emailSenderName: trimmedSenderName,
        signageUrl: trimmedSignageUrl,
        updatedAt: serverTimestamp(),
      };

      await setDoc(matchDocRef, payload, { merge: true });

      const committedDraft: FormDraft = {
        title: trimmedTitle,
        date: trimmedDate,
        venue: trimmedVenue,
        organizerName: trimmedOrganizer,
        entryFeePerPerson: String(numericFee),
        paypayId: trimmedPaypayId,
        contactEmail: trimmedContactEmail,
        emailSenderName: trimmedSenderName,
        signageUrl: trimmedSignageUrl,
      };

      savedDraftRef.current = committedDraft;
      draftRef.current = committedDraft;
      setSavedDraft(committedDraft);
      setDraft(committedDraft);
      setHasRemotePendingUpdate(false);

      setStatusMessage({
        type: 'success',
        text: '大会基本設定を保存しました。各画面・メール送信設定へ即時反映されます。',
      });
    } catch (error: unknown) {
      console.error('【TournamentSettingsPanel】保存エラー:', error);
      setStatusMessage({
        type: 'error',
        text:
          error instanceof Error
            ? `保存に失敗しました: ${error.message}`
            : '大会基本設定の保存に失敗しました。通信環境や管理者権限を確認してください。',
      });
    } finally {
      setIsSaving(false);
    }
  };

  if (isLoading) {
    return (
      <div className="w-full p-8 bg-white border border-slate-200 rounded-xl flex items-center justify-center gap-2 text-xs text-slate-500">
        <Loader2 className="w-4 h-4 animate-spin text-slate-700" />
        <span>大会基本設定を読み込み中...</span>
      </div>
    );
  }

  return (
    <form
      onSubmit={handleSave}
      className="w-full bg-white border border-slate-200 rounded-xl p-5 shadow-xs space-y-5 text-xs"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 pb-3">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-black text-slate-900 text-base flex items-center gap-2">
              <Settings className="w-5 h-5 text-slate-700" />
              大会基本設定（次回大会流用・全画面連動）
            </h3>
            <span className="text-[10px] font-mono font-bold bg-slate-100 text-slate-600 px-2 py-0.5 rounded">
              ID: {matchId}
            </span>
            {isDirty && (
              <span className="text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-300 px-2 py-0.5 rounded-full">
                未保存の変更あり
              </span>
            )}
          </div>
          <p className="text-xs text-slate-500">
            大会名・開催日・会場・参加費・PayPay
            ID・連絡先メールをプログラム編集なしで一括変更できます。
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={(!isDirty && !hasRemotePendingUpdate) || isSaving}
            onClick={handleResetToSaved}
            className="h-9 px-3 text-xs font-bold border-slate-300 text-slate-700 disabled:opacity-40"
          >
            <RotateCcw className="w-3.5 h-3.5 mr-1" />
            保存済みに戻す
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={!isDirty || isSaving}
            className="h-9 px-4 text-xs font-black bg-slate-900 hover:bg-slate-800 text-white rounded-lg shadow-xs disabled:opacity-40"
          >
            {isSaving ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" />
                保存中...
              </>
            ) : (
              <>
                <Save className="w-3.5 h-3.5 mr-1.5 text-amber-400" />
                大会基本設定を保存
              </>
            )}
          </Button>
        </div>
      </div>

      {hasRemotePendingUpdate && (
        <div className="p-3 bg-amber-50 border border-amber-300 rounded-lg text-amber-950 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <span className="font-bold">
            別端末で大会基本設定が更新されました（現在の入力を保護するため上書きしていません）。
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={handleResetToSaved}
            className="h-7 px-2.5 text-[11px] font-bold bg-white border-amber-400 text-amber-950 shrink-0"
          >
            最新設定を読み込む
          </Button>
        </div>
      )}

      {/* セクション1：大会名・開催日・会場・主催者 */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="md:col-span-2 space-y-1">
          <label className="font-bold text-slate-800 block">
            大会名称 <span className="text-red-600">*</span>
          </label>
          <input
            type="text"
            required
            value={draft.title}
            onChange={(e) => handleFieldChange('title', e.target.value)}
            placeholder="例: 第6回めんたいこ杯争奪弓道大会"
            className="w-full p-2.5 border border-slate-300 rounded-lg bg-slate-50 focus:bg-white focus:border-slate-900 outline-none font-bold text-sm text-slate-900"
          />
          <p className="text-[11px] text-slate-500">
            ポータル・要項・申込フォーム・サイネージ・シフト表・自動返信メールの件名に反映されます。
          </p>
        </div>

        <div className="space-y-1">
          <label className="font-bold text-slate-800 flex items-center gap-1.5">
            <Calendar className="w-3.5 h-3.5 text-slate-600" />
            開催日 <span className="text-red-600">*</span>
          </label>
          <input
            type="date"
            required
            value={draft.date}
            onChange={(e) => handleFieldChange('date', e.target.value)}
            className="w-full p-2.5 border border-slate-300 rounded-lg bg-slate-50 focus:bg-white focus:border-slate-900 outline-none font-mono font-bold text-slate-900"
          />
        </div>

        <div className="space-y-1">
          <label className="font-bold text-slate-800 flex items-center gap-1.5">
            <Building2 className="w-3.5 h-3.5 text-slate-600" />
            競技会場名 <span className="text-red-600">*</span>
          </label>
          <input
            type="text"
            required
            value={draft.venue}
            onChange={(e) => handleFieldChange('venue', e.target.value)}
            placeholder="例: 福岡市総合体育館内 弓道場"
            className="w-full p-2.5 border border-slate-300 rounded-lg bg-slate-50 focus:bg-white focus:border-slate-900 outline-none font-medium text-slate-900"
          />
        </div>

        <div className="space-y-1">
          <label className="font-bold text-slate-800 block">
            主催者・フッター表記 <span className="text-red-600">*</span>
          </label>
          <input
            type="text"
            required
            value={draft.organizerName}
            onChange={(e) => handleFieldChange('organizerName', e.target.value)}
            placeholder="例: めんたいこ杯 運営委員会"
            className="w-full p-2.5 border border-slate-300 rounded-lg bg-slate-50 focus:bg-white focus:border-slate-900 outline-none font-medium text-slate-900"
          />
        </div>

        <div className="space-y-1">
          <label className="font-bold text-slate-800 flex items-center gap-1.5">
            <Globe className="w-3.5 h-3.5 text-slate-600" />
            サイネージ投影URL（任意）
          </label>
          <input
            type="url"
            value={draft.signageUrl}
            onChange={(e) => handleFieldChange('signageUrl', e.target.value)}
            placeholder="空欄時は現在のドメイン/signageを自動使用"
            className="w-full p-2.5 border border-slate-300 rounded-lg bg-slate-50 focus:bg-white focus:border-slate-900 outline-none font-mono text-slate-900"
          />
        </div>
      </div>

      {/* セクション2：参加費・PayPay・メール設定 */}
      <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-4">
        <h4 className="font-black text-slate-900 text-xs flex items-center gap-1.5 border-b border-slate-200 pb-2">
          <CreditCard className="w-4 h-4 text-slate-700" />
          参加費・送金先・自動メール連絡先設定
        </h4>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1">
            <label className="font-bold text-slate-800 block">
              1名あたり参加費（円） <span className="text-red-600">*</span>
            </label>
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={0}
                step={100}
                required
                value={draft.entryFeePerPerson}
                onChange={(e) =>
                  handleFieldChange('entryFeePerPerson', e.target.value)
                }
                className="w-40 p-2.5 border border-slate-300 rounded-lg bg-white focus:border-slate-900 outline-none font-mono font-black text-sm text-slate-900"
              />
              <span className="font-bold text-slate-700">円 / 1名</span>
              {parsedFeePreview !== null && (
                <span className="text-[11px] text-slate-500 font-mono">
                  （3名申込時: {(parsedFeePreview * 3).toLocaleString()} 円）
                </span>
              )}
            </div>
          </div>

          <div className="space-y-1">
            <label className="font-bold text-slate-800 block">
              送金先 PayPay ID <span className="text-red-600">*</span>
            </label>
            <input
              type="text"
              required
              value={draft.paypayId}
              onChange={(e) => handleFieldChange('paypayId', e.target.value)}
              placeholder="例: hayapaaaay"
              className="w-full p-2.5 border border-slate-300 rounded-lg bg-white focus:border-slate-900 outline-none font-mono font-bold text-slate-900"
            />
            <p className="text-[11px] text-slate-500">
              申込完了画面・要項画面・仮受付確認メールの送金案内へ自動反映されます。
            </p>
          </div>

          <div className="space-y-1">
            <label className="font-bold text-slate-800 flex items-center gap-1.5">
              <Mail className="w-3.5 h-3.5 text-slate-600" />
              事務局連絡先メールアドレス <span className="text-red-600">*</span>
            </label>
            <input
              type="email"
              required
              value={draft.contactEmail}
              onChange={(e) =>
                handleFieldChange('contactEmail', e.target.value)
              }
              placeholder="例: mentaiko.trophy.hq@gmail.com"
              className="w-full p-2.5 border border-slate-300 rounded-lg bg-white focus:border-slate-900 outline-none font-mono text-slate-900"
            />
            <p className="text-[11px] text-slate-500">
              お問い合わせフォームの受信先および未達時の連絡先案内に使用されます。
            </p>
          </div>

          <div className="space-y-1">
            <label className="font-bold text-slate-800 block">
              自動送信メール 差出人表示名{' '}
              <span className="text-red-600">*</span>
            </label>
            <input
              type="text"
              required
              value={draft.emailSenderName}
              onChange={(e) =>
                handleFieldChange('emailSenderName', e.target.value)
              }
              placeholder="例: 第6回めんたいこ杯運営事務局"
              className="w-full p-2.5 border border-slate-300 rounded-lg bg-white focus:border-slate-900 outline-none font-medium text-slate-900"
            />
            <p className="text-[11px] text-slate-500">
              送信元メールアドレス自体は Resend
              認証済みドメイン設定（環境変数）を使用します。
            </p>
          </div>
        </div>
      </div>

      {/* 反映プレビュー */}
      <div className="p-3.5 bg-blue-50/70 border border-blue-200 rounded-lg text-[11px] text-blue-950 space-y-1">
        <div className="font-bold flex items-center gap-1.5 text-blue-900">
          <Info className="w-3.5 h-3.5 shrink-0" />
          現在の入力内容プレビュー
        </div>
        <p>
          <strong>大会:</strong> {draft.title || '（未入力）'} ／{' '}
          <strong>開催日:</strong> {draft.date || '（未入力）'} ／{' '}
          <strong>会場:</strong> {draft.venue || '（未入力）'}
        </p>
        <p>
          <strong>参加費:</strong>{' '}
          {parsedFeePreview !== null
            ? `${parsedFeePreview.toLocaleString()}円`
            : '（数値不正）'}{' '}
          ／ <strong>PayPay ID:</strong> {draft.paypayId || '（未入力）'} ／{' '}
          <strong>連絡先:</strong> {draft.contactEmail || '（未入力）'}
        </p>
      </div>

      {statusMessage && (
        <div
          className={`p-3 rounded-lg text-xs font-bold border flex items-center gap-2 ${
            statusMessage.type === 'success'
              ? 'bg-emerald-50 border-emerald-300 text-emerald-950'
              : 'bg-red-50 border-red-300 text-red-900'
          }`}
        >
          {statusMessage.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-700" />
          ) : (
            <AlertCircle className="w-4 h-4 shrink-0 text-red-600" />
          )}
          <span>{statusMessage.text}</span>
        </div>
      )}
    </form>
  );
}
