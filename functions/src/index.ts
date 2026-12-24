/**
 * 【主要機能要件3: 大会進行・順送り招集に応じたFCMプッシュ通知自動送信 (Cloud Functions v2・厳密立抽出/空組・終盤送り・誤爆防止・通知専用PNGアイコン版)】
 *
 * 役割:
 * 1. 既存の関数名 `onMatchProgressUpdated` (matches/{matchId} の onDocumentWritten) を完全維持。
 * 2. 「組別 順送り招集ボタン（activeCallGroup の更新）」と、
 *    従来の「進行インクリメント（currentStandGroup + 2 の自動呼出）」の双方を自動判別して処理。
 * 3. 「1組＝2立（第 2N-1 立・第 2N 立）」構造に厳密準拠し、対象組の2つの立（firstStand / secondStand）に
 *    割り当てられた有効出場選手のみを抽出して FCM マルチキャスト一括送信を実行。
 * 4. 送信実績を `matches/{matchId}/call_logs` サブコレクションへ自動記録・同期。
 *
 * フールプルーフ設計（事故前・対人間）:
 * - 誤爆防止1: 従来の `assignedStand === targetGroupNumber` 条件を削除し、`firstStand` / `secondStand` のみに厳密限定。
 *   これにより第2組招集時の第2立誤爆や、終盤進行送り時の終了済み立への再通知を完全遮断。
 * - 誤爆防止2: 所属団体一致（matchedByTeam）を削除し、個人選手紐付け（selectedEntryId / participantId）を主経路に厳格化。
 *   個人戦で同支部・無所属の別組選手へ毎回通知が飛ぶ事故を完全防止。
 * - 誤爆防止3: 0名空組通過や終盤進行送り（targetPlayerCount === 0）は即座に通知スキップ。
 * - 誤押下キャンセル（同一ステージ内で activeCallGroup が減少した場合）および招集解除（null）は重複通知防止のため即時リターン。
 * - 棄権選手（ABSENT / WITHDRAWN）は通知対象から除外（selectedEntryId 紐付け済み棄権選手が古い users.standAssignments で誤抽出されることも遮断）。
 *
 * フェイルセーフ設計（事故後・対故障）:
 * - 失効・無効トークン（invalid-registration-token / registration-token-not-registered）を検知した場合は、
 *   users ドキュメントから該当トークンを自動削除（自己修復バッチ処理）。
 * - 万が一の例外発生時も Cloud Functions をクラッシュさせず構造化エラーログを出力。
 */

import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import * as admin from 'firebase-admin';

if (admin.apps.length === 0) {
  admin.initializeApp();
}

const db = admin.firestore();
const messaging = admin.messaging();

const STANDS_PER_GROUP = 2;
const NOTIFICATION_ICON_PATH = '/icons/call-notification-192x192.png';

interface MatchData {
  matchId?: string;
  title?: string;
  currentRound?: 1 | 2 | 3;
  currentStandGroup?: number;
  currentStandNumber?: number;
  totalStandGroups?: number;
  activeCallRound?: 1 | 2 | 3 | null;
  activeCallGroup?: number | null;
  lastCalledAt?: number;
  status?: string;
}

interface TokenTargetInfo {
  token: string;
  userRef: FirebaseFirestore.DocumentReference;
  name: string;
}

/**
 * 組番号 (1, 2, 3...) から、その組に含まれる2つの立番号 [前半立, 後半立] を算出する
 * 例: 第1組 -> [1, 2] (第1立・第2立), 第2組 -> [3, 4] (第3立・第4立)
 */
function getStandNumbersByGroup(groupNumber: number): [number, number] {
  const safeGroup = Math.max(1, Math.floor(groupNumber));
  const firstStand = (safeGroup - 1) * STANDS_PER_GROUP + 1;
  const secondStand = safeGroup * STANDS_PER_GROUP;
  return [firstStand, secondStand];
}

/**
 * ステージ番号から表示ラベルを取得する
 */
function getRoundLabel(round: 1 | 2 | 3): string {
  switch (round) {
    case 1:
      return '第1ステージ(午前・一手)';
    case 2:
      return '第2ステージ(午後・一手)';
    case 3:
      return '第3ステージ(午後・四矢)';
    default:
      return `第${round}ステージ`;
  }
}

/**
 * standAssignments オブジェクトから指定ステージの立番号を安全に取得する
 * 第3ステージは第2ステージ（午後立）と共有される仕様に準拠
 */
function resolveAssignedStandNumber(
  assignments: Record<string, { standGroup?: unknown }> | undefined,
  round: 1 | 2 | 3,
): number | null {
  if (!assignments || typeof assignments !== 'object') return null;

  const roundKey = String(round);
  const fallbackKey = round === 3 ? '2' : round === 2 ? '3' : null;

  const rawPrimary = assignments[roundKey]?.standGroup;
  const primaryNum = Number(rawPrimary);
  if (Number.isFinite(primaryNum) && primaryNum >= 1) {
    return Math.floor(primaryNum);
  }

  if (fallbackKey) {
    const rawFallback = assignments[fallbackKey]?.standGroup;
    const fallbackNum = Number(rawFallback);
    if (Number.isFinite(fallbackNum) && fallbackNum >= 1) {
      return Math.floor(fallbackNum);
    }
  }

  return null;
}

export const onMatchProgressUpdated = onDocumentWritten(
  {
    document: 'matches/{matchId}',
    region: 'asia-northeast1',
    maxInstances: 10,
  },
  async (event) => {
    const beforeData = event.data?.before?.data() as MatchData | undefined;
    const afterData = event.data?.after?.data() as MatchData | undefined;

    if (!afterData) {
      console.log(
        '【ログ】matchesドキュメントが削除されたため処理を終了します。',
      );
      return;
    }

    const matchId = event.params.matchId;

    // -------------------------------------------------------------
    // 1. トリガー種別の判定（A: 順送り招集ボタン押下 / B: 従来の進行インクリメント）
    // -------------------------------------------------------------
    const beforeActiveCallGroup =
      typeof beforeData?.activeCallGroup === 'number'
        ? beforeData.activeCallGroup
        : null;
    const afterActiveCallGroup =
      typeof afterData?.activeCallGroup === 'number'
        ? afterData.activeCallGroup
        : null;

    const beforeActiveCallRound =
      beforeData?.activeCallRound === 1 ||
      beforeData?.activeCallRound === 2 ||
      beforeData?.activeCallRound === 3
        ? beforeData.activeCallRound
        : null;
    const afterActiveCallRound =
      afterData?.activeCallRound === 1 ||
      afterData?.activeCallRound === 2 ||
      afterData?.activeCallRound === 3
        ? afterData.activeCallRound
        : null;

    const beforeGroup =
      typeof beforeData?.currentStandGroup === 'number'
        ? beforeData.currentStandGroup
        : 0;
    const afterGroup =
      typeof afterData?.currentStandGroup === 'number'
        ? afterData.currentStandGroup
        : 0;

    let targetGroupNumber: number | null = null;
    let targetRound: 1 | 2 | 3 =
      afterData.currentRound === 1 ||
      afterData.currentRound === 2 ||
      afterData.currentRound === 3
        ? afterData.currentRound
        : 1;
    let isExplicitGroupCall = false;

    // ケースA-解除: 「全招集解除」または「第1組の誤押下キャンセル」により activeCallGroup が null に戻った場合は通知せず終了
    if (beforeActiveCallGroup !== null && afterActiveCallGroup === null) {
      console.log(
        `【招集解除検知】第${beforeActiveCallGroup}組 の招集状態が解除されました（通知スキップ）。`,
      );
      return;
    }

    // ケースA-キャンセル（フールプルーフ）:
    // 同一ステージ内で「誤押下キャンセル（Undo）」により activeCallGroup が減少した場合は重複通知を遮断
    if (
      beforeActiveCallGroup !== null &&
      afterActiveCallGroup !== null &&
      beforeActiveCallRound === afterActiveCallRound &&
      afterActiveCallGroup < beforeActiveCallGroup
    ) {
      console.log(
        `【誤押下キャンセル検知】第${beforeActiveCallGroup}組 から 第${afterActiveCallGroup}組 へロールバックされました（重複通知防止のためスキップ）。`,
      );
      return;
    }

    // ケースA-進行: 管理画面で「第N組を招集する」ボタンが押され、activeCallGroup が新規設定または前進した場合
    if (
      afterActiveCallGroup !== null &&
      afterActiveCallGroup > 0 &&
      (beforeActiveCallGroup === null ||
        afterActiveCallRound !== beforeActiveCallRound ||
        afterActiveCallGroup > beforeActiveCallGroup)
    ) {
      targetGroupNumber = afterActiveCallGroup;
      if (afterActiveCallRound !== null) {
        targetRound = afterActiveCallRound;
      }
      isExplicitGroupCall = true;
      console.log(
        `【招集ボタン検知】${getRoundLabel(targetRound)} 第${targetGroupNumber}組 が招集中に設定されました。`,
      );
    }
    // ケースB: 従来の進行インクリメント（activeCallGroup 未使用時に currentStandGroup が増加し、2組先を自動呼出する場合）
    else if (afterActiveCallGroup === null && afterGroup > beforeGroup) {
      const candidateGroup = afterGroup + 2;
      const totalGroups =
        typeof afterData.totalStandGroups === 'number'
          ? afterData.totalStandGroups
          : 999;

      if (candidateGroup > totalGroups) {
        console.log(
          `【スキップ】呼出対象組（第${candidateGroup}組）が総組数（全${totalGroups}組）を超過しています。`,
        );
        return;
      }
      targetGroupNumber = candidateGroup;
      console.log(
        `【自動進行検知】${getRoundLabel(targetRound)} 現在: 第${afterGroup}組 -> 2組先呼出対象: 第${targetGroupNumber}組`,
      );
    } else {
      // 招集状態にも進行組にも変化がない場合は早期リターン（テロップ更新・ステージ表示切替等）
      console.log(
        `【スキップ】招集組・進行組の変化なし（activeCallGroup: ${afterActiveCallGroup}, currentStandGroup: ${afterGroup}）`,
      );
      return;
    }

    if (!targetGroupNumber) return;

    // 第 N 組に対応する前半立 (2N-1) と後半立 (2N) を算出
    const [firstStand, secondStand] = getStandNumbersByGroup(targetGroupNumber);
    const roundLabel = getRoundLabel(targetRound);
    const notificationTag = `kyudo-call-round${targetRound}-group${targetGroupNumber}`;

    try {
      // -------------------------------------------------------------
      // 2. 対象選手および FCM トークンの厳密抽出（1組＝2立・個人紐付け優先）
      // -------------------------------------------------------------
      const entriesSnapshot = await db.collection('entries').get();
      const targetEntryIds = new Set<string>();
      const excludedEntryIds = new Set<string>();
      let targetPlayerCount = 0;

      entriesSnapshot.forEach((docSnap) => {
        const eData = docSnap.data();
        if (
          eData.checkInStatus === 'ABSENT' ||
          eData.qualificationStatus === 'WITHDRAWN'
        ) {
          excludedEntryIds.add(docSnap.id);
          return;
        }

        const assignedStand = resolveAssignedStandNumber(
          eData.standAssignments as
            | Record<string, { standGroup?: unknown }>
            | undefined,
          targetRound,
        );

        // 1組＝2立（firstStand または secondStand）に厳密一致する選手のみ抽出
        if (assignedStand === firstStand || assignedStand === secondStand) {
          targetPlayerCount++;
          targetEntryIds.add(docSnap.id);
        }
      });

      // 0名空組または終盤進行送り（実在組超過）の場合は送信せず終了
      if (targetPlayerCount === 0) {
        console.log(
          `【スキップ】${roundLabel} 第${targetGroupNumber}組（第${firstStand}・${secondStand}立）の有効出場選手は0名です（空組・終盤送りのため通知なし）。`,
        );
        return;
      }

      // users コレクションから対象選手のトークンを収集（重複排除）
      const usersSnapshot = await db.collection('users').get();
      const tokenMap = new Map<string, TokenTargetInfo>();

      usersSnapshot.forEach((userDoc) => {
        const userData = userDoc.data();
        const rawToken =
          typeof userData.fcmToken === 'string' ? userData.fcmToken.trim() : '';
        if (!rawToken) return;

        const linkedEntryId = String(
          userData.selectedEntryId || userData.participantId || '',
        ).trim();

        // 経路1（主経路）: 個人選手IDが紐付けられている場合、entries 側の最新立順・棄権状態で厳密判定
        if (linkedEntryId.length > 0) {
          if (excludedEntryIds.has(linkedEntryId)) {
            return;
          }
          if (!targetEntryIds.has(linkedEntryId)) {
            return;
          }
        } else {
          // 経路2（レガシー互換）: selectedEntryId 未設定端末のみ users.standAssignments の厳密立番号一致で判定
          const userStand = resolveAssignedStandNumber(
            userData.standAssignments as
              | Record<string, { standGroup?: unknown }>
              | undefined,
            targetRound,
          );
          if (userStand !== firstStand && userStand !== secondStand) {
            return;
          }
        }

        if (!tokenMap.has(rawToken)) {
          tokenMap.set(rawToken, {
            token: rawToken,
            userRef: userDoc.ref,
            name:
              typeof userData.playerName === 'string'
                ? userData.playerName
                : '選手',
          });
        }
      });

      const validTokensWithRefs = Array.from(tokenMap.values());
      const notificationTitle = isExplicitGroupCall
        ? `【招集呼出】第${targetGroupNumber}組（第${firstStand}・${secondStand}立）`
        : `【招集呼出】まもなく第${targetGroupNumber}組（第${firstStand}・${secondStand}立）の入場です`;

      const notificationBody = isExplicitGroupCall
        ? `${roundLabel} 第${targetGroupNumber}組（第${firstStand}立・第${secondStand}立）の選手は控席・招集所へ速やかにお集まりください。`
        : `現在、第${afterGroup}組が進行中です。${roundLabel} 第${targetGroupNumber}組（第${firstStand}立・第${secondStand}立）の選手は控席・招集所へお集まりください。`;

      // トークンが0件の場合のハンドリング
      if (validTokensWithRefs.length === 0) {
        console.log(
          `【ログ】${roundLabel} 第${targetGroupNumber}組（第${firstStand}・${secondStand}立 / 対象${targetPlayerCount}名）に該当する登録FCMトークンがありません。`,
        );
        return;
      }

      const tokens = validTokensWithRefs.map((item) => item.token);

      // -------------------------------------------------------------
      // 3. FCM マルチキャストメッセージ構築（高優先度・バイブレーション・音声設定）
      // -------------------------------------------------------------
      const multicastMessage: admin.messaging.MulticastMessage = {
        tokens,
        notification: {
          title: notificationTitle,
          body: notificationBody,
        },
        data: {
          title: notificationTitle,
          body: notificationBody,
          icon: NOTIFICATION_ICON_PATH,
          tag: notificationTag,
          matchId: String(matchId),
          targetStandGroup: String(targetGroupNumber),
          firstStand: String(firstStand),
          secondStand: String(secondStand),
          currentRound: String(targetRound),
          click_action: '/standby',
          url: '/standby',
        },
        webpush: {
          headers: {
            Urgency: 'high',
          },
          notification: {
            title: notificationTitle,
            body: notificationBody,
            icon: NOTIFICATION_ICON_PATH,
            vibrate: [300, 150, 300, 150, 300],
            silent: false,
            requireInteraction: true,
            renotify: true,
            tag: notificationTag,
          },
          fcmOptions: {
            link: '/standby',
          },
        },
        android: {
          priority: 'high',
          notification: {
            sound: 'default',
            channelId: 'kyudo_call_high_priority_channel',
            defaultSound: true,
            defaultVibrateTimings: false,
            vibrateTimingsMillis: [0, 300, 150, 300, 150, 300],
            priority: 'high',
            visibility: 'public',
          },
        },
        apns: {
          headers: {
            'apns-priority': '10',
          },
          payload: {
            aps: {
              sound: 'default',
              badge: 1,
              contentAvailable: true,
            },
          },
        },
      };

      // -------------------------------------------------------------
      // 4. 一括送信実行
      // -------------------------------------------------------------
      const response = await messaging.sendEachForMulticast(multicastMessage);
      console.log(
        `【FCM結果】成功: ${response.successCount} 件, 失敗: ${response.failureCount} 件 (対象: 第${targetGroupNumber}組 / 第${firstStand}・${secondStand}立 / 選手${targetPlayerCount}名)`,
      );

      // -------------------------------------------------------------
      // 5. 【フェイルセーフ】無効・失効トークンの自動自己修復バッチ処理
      // -------------------------------------------------------------
      if (response.failureCount > 0) {
        const batch = db.batch();
        let invalidCount = 0;

        response.responses.forEach((resp, idx) => {
          if (!resp.success && resp.error) {
            const errorCode = resp.error.code;
            if (
              errorCode === 'messaging/invalid-registration-token' ||
              errorCode === 'messaging/registration-token-not-registered'
            ) {
              const userRef = validTokensWithRefs[idx].userRef;
              batch.update(userRef, {
                fcmToken: admin.firestore.FieldValue.delete(),
                tokenCleanedAt: admin.firestore.FieldValue.serverTimestamp(),
              });
              invalidCount++;
            }
          }
        });

        if (invalidCount > 0) {
          await batch.commit();
          console.log(
            `【自己修復】無効トークン ${invalidCount} 件をFirestoreから削除しました。`,
          );
        }
      }

      // -------------------------------------------------------------
      // 6. 直近の call_logs ドキュメントの送信実績を実測値で更新（または新規作成）
      // -------------------------------------------------------------
      const recentLogsSnap = await db
        .collection('matches')
        .doc(matchId)
        .collection('call_logs')
        .orderBy('createdAt', 'desc')
        .limit(3)
        .get();

      const matchingLogDoc = recentLogsSnap.docs.find((d) => {
        const dData = d.data();
        return (
          Number(dData.round) === targetRound &&
          Number(dData.standGroup) === targetGroupNumber &&
          Date.now() - Number(dData.createdAt || 0) < 30000
        );
      });

      const finalStatus =
        response.failureCount === 0
          ? 'SUCCESS'
          : response.successCount > 0
            ? 'PARTIAL'
            : 'FAILED';

      if (matchingLogDoc) {
        await matchingLogDoc.ref.update({
          targetPlayerCount,
          tokensFoundCount: tokens.length,
          sentSuccessCount: response.successCount,
          sentFailureCount: response.failureCount,
          status: finalStatus,
          fcmDispatched: true,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      } else {
        await db
          .collection('matches')
          .doc(matchId)
          .collection('call_logs')
          .add({
            matchId,
            round: targetRound,
            standGroup: targetGroupNumber,
            firstStandNumber: firstStand,
            secondStandNumber: secondStand,
            title: notificationTitle,
            body: notificationBody,
            targetPlayerCount,
            tokensFoundCount: tokens.length,
            sentSuccessCount: response.successCount,
            sentFailureCount: response.failureCount,
            status: finalStatus,
            triggerType: isExplicitGroupCall
              ? 'MANUAL_GROUP_CALL'
              : 'AUTO_PROGRESS',
            errorDetail: null,
            fcmDispatched: true,
            createdAt: Date.now(),
          });
      }
    } catch (error) {
      console.error(
        '【例外ログ】選手呼出通知処理中にエラーが発生しました:',
        error,
      );
    }
  },
);
