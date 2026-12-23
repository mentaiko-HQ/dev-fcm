/**
 * 【FCM (Firebase Cloud Messaging) トークン取得・フォアグラウンド通知管理ライブラリ（SWアクティブ待機 ＆ VAPID検証版）】
 *
 * 役割:
 * 1. クライアント端末（スマートフォン・PC）が Web Push 通知に対応しているかを安全に判定。
 * 2. ブラウザの通知許可（Notification.requestPermission）を取得し、Service Worker のアクティブ化完了を待ってから FCM トークンを発行。
 * 3. アプリ画面を開いている状態（フォアグラウンド）でのプッシュ通知受信リスナーを提供。
 *
 * フールプルーフ設計（事故前・対人間）:
 * - 通知がブラウザ設定で拒否（denied）されている場合、具体的な設定解除手順を含むステータスメッセージを返却。
 * - iOS Safari（非PWAモード）など Web Push 非対応環境では、例外を投げずに「画面内リアルタイム連動モード」へ誘導。
 * - NEXT_PUBLIC_FIREBASE_VAPID_KEY 未設定時は早期検知し、原因が判別できるメッセージを返却。
 *
 * フェイルセーフ設計（事故後・対故障）:
 * - 初回登録時に Service Worker が installing/waiting のまま getToken() が失敗する競合を回避するため、
 *   タイムアウト付きで active 化（activated）を確実に待機する。
 * - ネットワーク瞬断やブラウザ例外発生時もアプリ全体をクラッシュさせず、token: null と理由メッセージを安全に返却。
 */

import {
  getMessaging,
  getToken,
  onMessage,
  isSupported,
  MessagePayload,
} from 'firebase/messaging';
import { app, isFirebaseConfigured } from '@/lib/firebase';

export interface FcmTokenResult {
  token: string | null;
  permissionStatus: NotificationPermission | 'UNSUPPORTED';
  errorMessage: string | null;
}

const SW_PATH = '/firebase-messaging-sw.js';
const SW_READY_TIMEOUT_MS = 8000;

/**
 * Service Worker を登録し、active 状態になるまで安全に待機する
 */
async function registerAndWaitForServiceWorker(): Promise<ServiceWorkerRegistration> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    throw new Error('このブラウザは Service Worker に対応していません。');
  }

  const registration = await navigator.serviceWorker.register(SW_PATH, {
    scope: '/',
  });

  // 既に active なワーカーが存在する場合は即時返却（バックグラウンド更新は並行実施）
  if (registration.active && registration.active.state === 'activated') {
    void registration.update().catch(() => {});
    return registration;
  }

  const targetWorker =
    registration.installing || registration.waiting || registration.active;

  if (targetWorker) {
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timerId);
        resolve();
      };

      const timerId = window.setTimeout(done, SW_READY_TIMEOUT_MS);

      const handleStateChange = () => {
        if (
          targetWorker.state === 'activated' ||
          targetWorker.state === 'redundant'
        ) {
          targetWorker.removeEventListener('statechange', handleStateChange);
          done();
        }
      };

      targetWorker.addEventListener('statechange', handleStateChange);
      if (
        targetWorker.state === 'activated' ||
        targetWorker.state === 'redundant'
      ) {
        targetWorker.removeEventListener('statechange', handleStateChange);
        done();
      }
    });
  }

  // navigator.serviceWorker.ready もタイムアウト付きで待機して確実性を高める
  const readyRegistration = await Promise.race<ServiceWorkerRegistration>([
    navigator.serviceWorker.ready,
    new Promise<ServiceWorkerRegistration>((resolve) => {
      window.setTimeout(() => resolve(registration), SW_READY_TIMEOUT_MS);
    }),
  ]);

  return readyRegistration || registration;
}

/**
 * 端末のFCMトークンを取得する非同期関数
 */
export async function requestFcmTokenSafely(): Promise<FcmTokenResult> {
  if (typeof window === 'undefined') {
    return {
      token: null,
      permissionStatus: 'UNSUPPORTED',
      errorMessage: 'サーバーサイド環境では実行できません。',
    };
  }

  if (!isFirebaseConfigured || !app) {
    return {
      token: null,
      permissionStatus: 'UNSUPPORTED',
      errorMessage: 'Firebase設定が完了していません。',
    };
  }

  try {
    // 1. ブラウザが Firebase Messaging (Push API / Service Worker) に対応しているか確認
    const supported = await isSupported().catch(() => false);
    if (
      !supported ||
      !('Notification' in window) ||
      !('serviceWorker' in navigator)
    ) {
      return {
        token: null,
        permissionStatus: 'UNSUPPORTED',
        errorMessage:
          'お使いのブラウザはWebプッシュ通知に対応していません（iPhoneの場合はSafariの共有メニューから「ホーム画面に追加」し、ホーム画面のアイコンから開くと通知が有効になります）。画面内のリアルタイム招集表示はそのままご利用いただけます。',
      };
    }

    // 2. VAPID キーの事前検証
    const vapidKey = (process.env.NEXT_PUBLIC_FIREBASE_VAPID_KEY || '').trim();
    if (!vapidKey) {
      console.error(
        '【FCM】環境変数 NEXT_PUBLIC_FIREBASE_VAPID_KEY が未設定です。',
      );
      return {
        token: null,
        permissionStatus: Notification.permission,
        errorMessage:
          'プッシュ通知用の設定キー（VAPIDキー）が未設定のため通知トークンを発行できません。画面内のリアルタイム表示をご利用ください。',
      };
    }

    // 3. 通知権限の確認と要求
    let permission = Notification.permission;
    if (permission === 'default') {
      permission = await Notification.requestPermission();
    }

    if (permission !== 'granted') {
      return {
        token: null,
        permissionStatus: permission,
        errorMessage:
          'ブラウザの通知権限がブロックされています。アドレスバー左側の設定アイコン（または端末の設定）から「通知」を「許可」に変更してください（画面内のリアルタイム表示は有効です）。',
      };
    }

    // 4. Service Worker の登録およびアクティブ化完了待機
    const swRegistration = await registerAndWaitForServiceWorker();

    // 5. FCM トークンの取得
    const messaging = getMessaging(app);
    const currentToken = await getToken(messaging, {
      vapidKey,
      serviceWorkerRegistration: swRegistration,
    });

    if (currentToken) {
      return {
        token: currentToken,
        permissionStatus: 'granted',
        errorMessage: null,
      };
    }

    return {
      token: null,
      permissionStatus: permission,
      errorMessage: 'FCMトークンの発行結果が空でした。再度お試しください。',
    };
  } catch (err: unknown) {
    console.error('【FCMトークン取得例外】:', err);
    return {
      token: null,
      permissionStatus:
        typeof window !== 'undefined' && 'Notification' in window
          ? Notification.permission
          : 'UNSUPPORTED',
      errorMessage:
        'プッシュ通知トークンの取得中にエラーが発生しましたが、画面内のリアルタイム自動更新で招集状況を確認できます。',
    };
  }
}

/**
 * フォアグラウンドでFCMメッセージを受信した際のコールバックを登録する
 */
export async function subscribeForegroundMessages(
  onReceive: (payload: MessagePayload) => void,
): Promise<(() => void) | null> {
  if (typeof window === 'undefined' || !isFirebaseConfigured || !app) {
    return null;
  }

  try {
    const supported = await isSupported().catch(() => false);
    if (!supported) return null;

    const messaging = getMessaging(app);
    const unsubscribe = onMessage(messaging, (payload) => {
      console.log('【FCMフォアグラウンド受信】:', payload);
      onReceive(payload);
    });
    return unsubscribe;
  } catch (err) {
    console.warn('【FCMフォアグラウンド監視設定スキップ】:', err);
    return null;
  }
}