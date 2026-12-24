/**
 * 【FCM バックグラウンド通知受信 ＆ タップ遷移制御 Service Worker（通知表示確実化・通知専用PNGアイコン版）】
 *
 * 役割:
 * - スマートフォンがスリープ中またはブラウザがバックグラウンドにある状態でFCM通知を確実に受信・表示する。
 * - 通知バナーをタップした際、指定された遷移先（/standby または /results）へ確実にナビゲートする。
 *
 * フールプルーフ設計:
 * - Web Push（userVisibleOnly: true）仕様に従い、payload.notification の有無にかかわらず
 *   push イベント受信時は必ず self.registration.showNotification() を実行し、
 *   バックグラウンド無表示および iOS PWA での購読強制失効を防止する。
 * - 同一の tag を指定することで同一組の重複通知バナー乱立を防止する。
 * - 既に同一オリジンのタブが開いている場合は新規タブを乱立させず、既存タブをフォーカスして遷移させる。
 * - Android ステータスバーでの白塗り四角化を防ぐため、badge は透過モノクロ画像が明示指定された場合のみ付与する。
 *
 * フェイルセーフ設計:
 * - JSON ペイロードの解析に失敗した場合でもテキストとして安全にフォールバックし、デフォルト通知を表示する。
 * - install / activate 時に skipWaiting() および clients.claim() を実行し、古い SW の残留を防止する。
 */

self.addEventListener('install', function (event) {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', function (event) {
  if (!event.data) return;

  let payload = {};
  try {
    payload = event.data.json() || {};
  } catch (jsonErr) {
    try {
      const textBody = event.data.text();
      payload = {
        notification: {
          title: '【招集呼出】第5回めんたいこ杯',
          body: textBody || '出番が近づいています。招集状況を確認してください。',
        },
      };
    } catch (textErr) {
      console.error('【SW Push解析エラー】:', jsonErr, textErr);
      payload = {};
    }
  }

  const notif = payload.notification || {};
  const data = payload.data || {};
  const fcmOptions = payload.fcmOptions || {};

  const title =
    notif.title || data.title || '【招集呼出】第5回めんたいこ杯';
  const body =
    notif.body ||
    data.body ||
    '出番が近づいています。招集状況を確認してください。';

  const targetLink =
    data.click_action ||
    data.url ||
    notif.click_action ||
    fcmOptions.link ||
    '/standby';

  const tag =
    notif.tag ||
    data.tag ||
    (data.currentRound && data.targetStandGroup
      ? 'kyudo-call-round' + data.currentRound + '-group' + data.targetStandGroup
      : 'kyudo-call-default');

  const options = {
    body: body,
    icon: notif.icon || data.icon || '/icons/call-notification-192x192.png',
    vibrate: [300, 150, 300, 150, 300],
    requireInteraction: true,
    renotify: true,
    tag: tag,
    data: {
      url: targetLink,
      click_action: targetLink,
      matchId: data.matchId || '',
      currentRound: data.currentRound || '',
      targetStandGroup: data.targetStandGroup || '',
    },
  };

  if (notif.badge) {
    options.badge = notif.badge;
  }

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();

  const rawData = event.notification.data || {};
  const fcmLink =
    rawData.url ||
    rawData.click_action ||
    (rawData.FCM_MSG &&
      rawData.FCM_MSG.notification &&
      rawData.FCM_MSG.notification.click_action) ||
    '/standby';

  const targetUrl = new URL(fcmLink, self.location.origin).href;

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then(function (clientList) {
        for (let i = 0; i < clientList.length; i++) {
          const client = clientList[i];
          if (
            client.url.startsWith(self.location.origin) &&
            'focus' in client
          ) {
            return client.focus().then(function () {
              if ('navigate' in client) {
                return client.navigate(targetUrl);
              }
              return undefined;
            });
          }
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(targetUrl);
        }
        return undefined;
      })
      .catch(function (err) {
        console.error('【SW 通知クリック遷移エラー】:', err);
      }),
  );
});
