/**
 * 【トップページ / 選手・応援ポータル（/standby 招集通知設定・/results 成績速報・/contact お問い合わせ導線統合版）】
 * / パスに対応するページコンポーネント。
 *
 * 役割:
 * - 大会タイトル・開催ステータスヘッダー、本部運営管理（/admin）への遷移ボタン。
 * - 参加選手が自身のスマートフォンでFCM招集プッシュ通知を設定・確認するための案内カード（/standby）および成績速報（/results）導線。
 * - 新規参加エントリー（/entry）カードおよびお問い合わせフォーム（/contact）カード。
 *
 * フールプルーフ・プライバシー配慮設計:
 * - トップページ上での全参加者一覧および入金確認導線を撤去し、不要な個人情報露出を防止。
 * - 既に /standby で選手登録済みの端末では、localStorage ('kyudo_selected_entry_id_v5') のIDに該当する
 *   1ドキュメントのみを購読し、登録中の選手名をトップページ上にもバッジ表示。
 * - TournamentConfig の必須プロパティ（date, venue）を完全網羅し型エラーを防止。
 *
 * フェイルセーフ設計:
 * - データベース接続エラーや保存済み選手IDが削除済みの場合でもクラッシュしない安全なフォールバック設計。
 */

'use client';

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { onSnapshot, doc } from 'firebase/firestore';
import { db, isFirebaseConfigured, isFirestoreAvailable } from '@/lib/firebase';
import { TournamentConfig } from '@/types';
import { Button } from '@/components/ui/button';
import {
  ShieldAlert,
  Users,
  Calendar,
  ArrowRight,
  BellRing,
  Target,
  CheckCircle2,
  Smartphone,
  Mail,
} from 'lucide-react';

const STORAGE_KEY_ENTRY_ID = 'kyudo_selected_entry_id_v5';

interface RegisteredPlayerSummary {
  id: string;
  bibNumber: number;
  name: string;
}

const DEFAULT_TOURNAMENT_CONFIG: TournamentConfig = {
  matchId: 'match_2026_mentaiko',
  title: '第5回めんたいこ杯争奪弓道大会',
  date: '2027-01-24',
  venue: '福岡市総合体育館内 弓道場',
  totalStands: 3,
  totalArrows: 8,
  tieBreakerFormat: '射詰',
  status: 'IN_PROGRESS',
  currentStandGroup: 1,
  maxStandGroup: 4,
  entryStartDate: '2027-01-01T00:00',
  entryEndDate: '2027-03-20T23:59',
  isEntryEnabled: true,
};

export default function PortalHomePage() {
  const router = useRouter();
  const [tournamentConfig, setTournamentConfig] = useState<TournamentConfig>(
    DEFAULT_TOURNAMENT_CONFIG,
  );
  const [savedEntryId, setSavedEntryId] = useState<string | null>(null);
  const [registeredPlayerData, setRegisteredPlayerData] =
    useState<RegisteredPlayerSummary | null>(null);

  // 端末に保存済みの選手ID（/standby で設定したID）を読み込み
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const stored = window.localStorage.getItem(STORAGE_KEY_ENTRY_ID);
      if (stored && stored.trim() !== '') {
        setSavedEntryId(stored.trim());
      }
    } catch (e) {
      console.warn('【警告】localStorage読み込み失敗:', e);
    }
  }, []);

  // 大会設定のリアルタイム購読
  useEffect(() => {
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) return;

    const matchDocRef = doc(db, 'matches', tournamentConfig.matchId);
    const unsubscribe = onSnapshot(
      matchDocRef,
      (snap) => {
        if (snap.exists()) {
          const data = snap.data() as Partial<TournamentConfig>;
          setTournamentConfig((prev: TournamentConfig) => ({
            ...prev,
            ...data,
            title: typeof data.title === 'string' ? data.title : prev.title,
            date: typeof data.date === 'string' ? data.date : prev.date,
            venue: typeof data.venue === 'string' ? data.venue : prev.venue,
            isEntryEnabled:
              typeof data.isEntryEnabled === 'boolean'
                ? data.isEntryEnabled
                : prev.isEntryEnabled,
          }));
        }
      },
      (error) => {
        console.error('【エラーログ】matchesドキュメント購読失敗:', error);
      },
    );

    return () => unsubscribe();
  }, [tournamentConfig.matchId]);

  // この端末で /standby に登録済みの選手1件のみを購読（全件取得を回避）
  useEffect(() => {
    if (!savedEntryId) return;
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) return;

    const entryDocRef = doc(db, 'entries', savedEntryId);
    const unsubscribe = onSnapshot(
      entryDocRef,
      (snap) => {
        if (snap.exists()) {
          const raw = snap.data();
          setRegisteredPlayerData({
            id: snap.id,
            bibNumber:
              typeof raw.bibNumber === 'number'
                ? raw.bibNumber
                : Number(raw.bibNumber) || 1,
            name: typeof raw.name === 'string' ? raw.name : '選手名未設定',
          });
        } else {
          setRegisteredPlayerData(null);
        }
      },
      (error) => {
        console.error('【エラーログ】登録済み選手ドキュメント購読失敗:', error);
        setRegisteredPlayerData(null);
      },
    );

    return () => unsubscribe();
  }, [savedEntryId]);

  const registeredPlayer =
    savedEntryId && registeredPlayerData?.id === savedEntryId
      ? registeredPlayerData
      : null;

  return (
    <main className="min-h-screen bg-[#F8FAFC] text-slate-900 p-4 md:p-8 flex flex-col items-center justify-start">
      <div className="w-full max-w-4xl space-y-6">
        {/* 1. 大会タイトル・本部運営管理ヘッダー */}
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between bg-white border border-slate-200/80 rounded-2xl p-6 shadow-sm gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold bg-slate-900 text-white px-3 py-1 rounded-full flex items-center gap-1 shadow-2xs">
                <Calendar className="w-3.5 h-3.5 text-amber-400" /> 開催中
              </span>
              <span className="text-xs font-semibold text-slate-600 bg-slate-100 px-2.5 py-0.5 rounded-md">
                個人戦（全8射）
              </span>
            </div>
            <h1 className="text-xl md:text-2xl font-black tracking-tight text-slate-900 pt-1">
              {tournamentConfig.title} 選手・応援ポータル
            </h1>
            <p className="text-xs text-slate-500 font-medium">
              午前一手（第1立・2射）と午後一手（第2立・2射）および午後四矢（第3立・4射）の合計8射制。
            </p>
          </div>

          <Button
            type="button"
            onClick={() => router.push('/admin')}
            className="text-xs font-bold bg-slate-900 hover:bg-slate-800 text-white px-4 py-2.5 rounded-xl shadow-xs"
          >
            <ShieldAlert className="w-4 h-4 mr-1.5 text-amber-400" />{' '}
            本部運営管理へ
          </Button>
        </div>

        {/* 2. 【最優先導線】招集通知の設定・待機状況確認（/standby へ一本化）＆ 成績速報（/results） */}
        <div className="bg-amber-50/90 border-2 border-amber-400 rounded-2xl p-5 sm:p-6 shadow-sm space-y-4">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1 text-[11px] font-black bg-slate-900 text-amber-400 px-2.5 py-0.5 rounded-full">
                  <BellRing className="w-3 h-3" />
                  参加選手 必須設定
                </span>
                {registeredPlayer ? (
                  <span className="inline-flex items-center gap-1 text-[11px] font-black bg-emerald-100 text-emerald-900 border border-emerald-300 px-2.5 py-0.5 rounded-full">
                    <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                    現在 No.{registeredPlayer.bibNumber} {registeredPlayer.name}{' '}
                    選手で設定中
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-[11px] font-bold bg-white text-amber-900 border border-amber-300 px-2.5 py-0.5 rounded-full">
                    <Smartphone className="w-3 h-3 text-amber-600" />
                    スマホへの招集プッシュ通知対応
                  </span>
                )}
              </div>

              <h2 className="text-lg sm:text-xl font-black text-slate-950">
                招集通知の設定・リアルタイム待機状況確認
              </h2>
              <p className="text-xs text-slate-700 font-medium leading-relaxed">
                あなたの選手名を選択しておくと、運営本部があなたの組の「招集ボタン」を押した際にお手元のスマートフォンへプッシュ通知が届きます。現在の「行射中」「控え待機中」「招集中」の組もリアルタイムで確認できます。
              </p>
            </div>

            <div className="flex flex-col sm:flex-row md:flex-col gap-2.5 shrink-0">
              <Button
                type="button"
                onClick={() => router.push('/standby')}
                className="w-full md:w-64 h-12 bg-amber-500 hover:bg-amber-600 text-slate-950 font-black text-xs sm:text-sm px-5 rounded-xl shadow-xs flex items-center justify-center gap-2"
              >
                <BellRing className="w-4 h-4 shrink-0" />
                <span>招集通知の設定・待機確認はこちら</span>
                <ArrowRight className="w-4 h-4 shrink-0" />
              </Button>

              <Button
                type="button"
                variant="outline"
                onClick={() => router.push('/results')}
                className="w-full md:w-64 h-10 bg-white hover:bg-slate-50 border-slate-300 text-slate-900 font-bold text-xs px-4 rounded-xl flex items-center justify-center gap-1.5"
              >
                <Target className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                <span>立順・リアルタイム成績速報を見る</span>
                <ArrowRight className="w-3.5 h-3.5 shrink-0" />
              </Button>
            </div>
          </div>
        </div>

        {/* 3. 新規参加エントリー ＆ お問い合わせフォーム */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="bg-white border border-slate-200/80 rounded-2xl p-6 space-y-3 shadow-sm hover:shadow-md transition-shadow">
            <div className="w-10 h-10 rounded-xl bg-slate-100 text-slate-900 flex items-center justify-center font-bold">
              <Users className="w-5 h-5" />
            </div>
            <h3 className="font-black text-slate-900 text-base">
              新規参加エントリー
            </h3>
            <p className="text-xs text-slate-500 leading-relaxed">
              大会への参加申し込みを行います。代表者情報および選手情報を入力してエントリーを完了させてください。
            </p>
            <Button
              type="button"
              onClick={() => router.push('/entry')}
              className="w-full mt-2 bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs py-2.5 rounded-xl"
            >
              エントリーフォームへ進む{' '}
              <ArrowRight className="w-3.5 h-3.5 ml-1" />
            </Button>
          </div>

          <div className="bg-white border border-slate-200/80 rounded-2xl p-6 space-y-3 shadow-sm hover:shadow-md transition-shadow">
            <div className="w-10 h-10 rounded-xl bg-blue-50 text-blue-700 flex items-center justify-center font-bold">
              <Mail className="w-5 h-5" />
            </div>
            <h3 className="font-black text-slate-900 text-base">
              お問い合わせ
            </h3>
            <p className="text-xs text-slate-500 leading-relaxed">
              大会要項・エントリー・参加費送金・当日の運営等に関するご質問は、お問い合わせフォームより運営事務局までご連絡ください。
            </p>
            <Button
              type="button"
              variant="outline"
              onClick={() => router.push('/contact')}
              className="w-full mt-2 border-slate-200 bg-white hover:bg-slate-50 text-slate-800 font-bold text-xs py-2.5 rounded-xl"
            >
              お問い合わせフォームへ進む{' '}
              <ArrowRight className="w-3.5 h-3.5 ml-1" />
            </Button>
          </div>
        </div>
      </div>
    </main>
  );
}
