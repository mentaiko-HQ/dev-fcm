/**
 * 【大会基本設定 リアルタイム購読クライアントフック】
 *
 * 役割:
 * - Firestore の `matches/{matchId}` をリアルタイム購読し、管理画面で変更された
 *   大会名・開催日・会場・参加費・PayPay ID・連絡先メール等を全クライアント画面へ即時反映する。
 *
 * フェイルセーフ設計:
 * - Firebase 未設定やドキュメント未作成時でも DEFAULT_TOURNAMENT_SETTINGS を即座に返却し描画崩れを防止。
 */

'use client';

import { useEffect, useState } from 'react';
import { doc, onSnapshot } from 'firebase/firestore';
import { db, isFirebaseConfigured, isFirestoreAvailable } from '@/lib/firebase';
import {
  DEFAULT_MATCH_ID,
  DEFAULT_TOURNAMENT_SETTINGS,
  TournamentSettings,
  normalizeTournamentSettings,
} from '@/lib/tournamentConfig';

export interface UseTournamentSettingsResult {
  settings: TournamentSettings;
  isLoading: boolean;
}

export function useTournamentSettings(
  matchId: string = DEFAULT_MATCH_ID,
): UseTournamentSettingsResult {
  const isDbReady = isFirebaseConfigured && isFirestoreAvailable(db);
  const [settings, setSettings] = useState<TournamentSettings>(() => ({
    ...DEFAULT_TOURNAMENT_SETTINGS,
    matchId,
  }));
  const [isLoading, setIsLoading] = useState<boolean>(() => isDbReady);

  useEffect(() => {
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) {
      return;
    }

    const matchDocRef = doc(db, 'matches', matchId);
    const unsubscribe = onSnapshot(
      matchDocRef,
      (snap) => {
        if (snap.exists()) {
          setSettings(
            normalizeTournamentSettings(
              snap.data() as Record<string, unknown>,
              matchId,
            ),
          );
        } else {
          setSettings({ ...DEFAULT_TOURNAMENT_SETTINGS, matchId });
        }
        setIsLoading(false);
      },
      (error) => {
        console.error(
          '【useTournamentSettings】大会基本設定の購読失敗:',
          error,
        );
        setIsLoading(false);
      },
    );

    return () => unsubscribe();
  }, [matchId]);

  return { settings, isLoading };
}
