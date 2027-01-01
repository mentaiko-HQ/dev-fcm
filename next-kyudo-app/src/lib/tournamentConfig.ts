/**
 * 【大会基本設定 共通定義・正規化・サーバーサイド取得モジュール（方針2基盤）】
 *
 * 役割:
 * - 全画面・全APIで参照する大会識別ID（DEFAULT_MATCH_ID）を単一定数へ一本化。
 * - 大会名・開催日・会場・主催者表記・参加費・PayPay ID・事務局連絡先メール・
 *   メール差出人表示名・サイネージURLの型定義およびフォールバック既定値を管理。
 * - Next.js Route Handler（メール送信API等）から firebase-admin なしで
 *   Firestore（matches/{matchId}）の最新設定を取得する REST 取得関数を提供。
 *
 * フェイルセーフ設計:
 * - Firestore 未接続・ドキュメント未作成・フィールド欠損時は DEFAULT_TOURNAMENT_SETTINGS へ自動フォールバック。
 * - サーバーサイド取得には5秒タイムアウトを設定し、ネットワーク遅延によるAPIハングを防止。
 */

export const DEFAULT_MATCH_ID = 'match_2026_mentaiko';

export interface TournamentSettings {
  matchId: string;
  title: string;
  date: string;
  venue: string;
  organizerName: string;
  entryFeePerPerson: number;
  paypayId: string;
  contactEmail: string;
  emailSenderName: string;
  signageUrl: string;
}

export const DEFAULT_TOURNAMENT_SETTINGS: TournamentSettings = {
  matchId: DEFAULT_MATCH_ID,
  title: '第5回めんたいこ杯争奪弓道大会',
  date: '2027-01-24',
  venue: '福岡市総合体育館内 弓道場',
  organizerName: 'めんたいこ杯 運営委員会',
  entryFeePerPerson: 1500,
  paypayId: 'hayapaaaay',
  contactEmail: 'mentaiko.trophy.hq@gmail.com',
  emailSenderName: '第5回めんたいこ杯運営事務局',
  signageUrl: 'https://5th.mentaikotrophy-hq.com/signage',
};

function sanitizeNonEmptyString(val: unknown, fallback: string): string {
  if (typeof val === 'string' && val.trim().length > 0) {
    return val.trim();
  }
  return fallback;
}

function sanitizeOptionalString(val: unknown, fallback: string): string {
  if (typeof val === 'string') {
    return val.trim();
  }
  return fallback;
}

function sanitizeEntryFee(val: unknown, fallback: number): number {
  const num =
    typeof val === 'number' ? val : typeof val === 'string' ? Number(val) : NaN;
  if (Number.isFinite(num) && num >= 0) {
    return Math.floor(num);
  }
  return fallback;
}

/**
 * Firestore の任意データ（matches/{matchId}）から安全な TournamentSettings を復元する
 */
export function normalizeTournamentSettings(
  raw: Record<string, unknown> | null | undefined,
  matchId: string = DEFAULT_MATCH_ID,
): TournamentSettings {
  const data = raw ?? {};
  return {
    matchId,
    title: sanitizeNonEmptyString(
      data.title,
      DEFAULT_TOURNAMENT_SETTINGS.title,
    ),
    date: sanitizeNonEmptyString(data.date, DEFAULT_TOURNAMENT_SETTINGS.date),
    venue: sanitizeNonEmptyString(
      data.venue,
      DEFAULT_TOURNAMENT_SETTINGS.venue,
    ),
    organizerName: sanitizeNonEmptyString(
      data.organizerName ?? data.organizerText,
      DEFAULT_TOURNAMENT_SETTINGS.organizerName,
    ),
    entryFeePerPerson: sanitizeEntryFee(
      data.entryFeePerPerson,
      DEFAULT_TOURNAMENT_SETTINGS.entryFeePerPerson,
    ),
    paypayId: sanitizeNonEmptyString(
      data.paypayId,
      DEFAULT_TOURNAMENT_SETTINGS.paypayId,
    ),
    contactEmail: sanitizeNonEmptyString(
      data.contactEmail,
      DEFAULT_TOURNAMENT_SETTINGS.contactEmail,
    ),
    emailSenderName: sanitizeNonEmptyString(
      data.emailSenderName,
      DEFAULT_TOURNAMENT_SETTINGS.emailSenderName,
    ),
    signageUrl: sanitizeOptionalString(
      data.signageUrl,
      DEFAULT_TOURNAMENT_SETTINGS.signageUrl,
    ),
  };
}

/**
 * Firestore REST API のフィールドオブジェクトからプリミティブ値を取り出す
 */
function unwrapFirestoreRestValue(field: unknown): unknown {
  if (!field || typeof field !== 'object') return undefined;
  const obj = field as Record<string, unknown>;
  if ('stringValue' in obj) return obj.stringValue;
  if ('integerValue' in obj) return Number(obj.integerValue);
  if ('doubleValue' in obj) return Number(obj.doubleValue);
  if ('booleanValue' in obj) return Boolean(obj.booleanValue);
  return undefined;
}

/**
 * Next.js サーバーサイド（Route Handler 等）から最新の大会基本設定を取得する
 * matches コレクションは firestore.rules 上で公開読取（allow read: if true）のため REST 経由で取得可能
 */
export async function fetchTournamentSettingsServer(
  matchId: string = DEFAULT_MATCH_ID,
): Promise<TournamentSettings> {
  const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
  const apiKey = process.env.NEXT_PUBLIC_FIREBASE_API_KEY;

  if (!projectId) {
    return { ...DEFAULT_TOURNAMENT_SETTINGS, matchId };
  }

  const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/matches/${encodeURIComponent(matchId)}`;
  const endpoint = apiKey
    ? `${baseUrl}?key=${encodeURIComponent(apiKey)}`
    : baseUrl;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);

  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!res.ok) {
      return { ...DEFAULT_TOURNAMENT_SETTINGS, matchId };
    }

    const json = (await res.json()) as {
      fields?: Record<string, unknown>;
    };

    if (!json.fields || typeof json.fields !== 'object') {
      return { ...DEFAULT_TOURNAMENT_SETTINGS, matchId };
    }

    const plain: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(json.fields)) {
      plain[k] = unwrapFirestoreRestValue(v);
    }

    return normalizeTournamentSettings(plain, matchId);
  } catch (err) {
    clearTimeout(timeoutId);
    console.warn(
      '【fetchTournamentSettingsServer】Firestore取得失敗のため既定値へフォールバック:',
      err,
    );
    return { ...DEFAULT_TOURNAMENT_SETTINGS, matchId };
  }
}
