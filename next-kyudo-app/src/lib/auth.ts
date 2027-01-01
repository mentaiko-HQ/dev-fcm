/**
 * 【認証・セッション管理モジュール（匿名セッション明示遮断 ＋ スタッフアカウント発行対応版）】
 * 役割:
 * - Firebase Authenticationを用いたログイン/ログアウト処理。
 * - ログイン状態およびFirestore(usersコレクション)の権限(role)に基づく管理者セッションの監視。
 * - セカンダリFirebase Appを用いた、管理者セッション非破壊での新規スタッフアカウント作成。
 * - スタッフ向けパスワード再設定メール送信。
 *
 * フールプルーフ設計（未認証・権限不足・匿名セッションの入口遮断）:
 * - 一般選手用の匿名セッション（user.isAnonymous === true）を検知した場合、
 *   Firestore照会を行わず即座に非管理者（isAdmin: false）として遮断する。
 * - 【強制突破】特定の開発者UIDをスーパー管理者に指定。Firestoreのルールエラーや設定ミスが起きていても確実にログインさせる。
 * - ログイン・アカウント作成失敗時の生のエラーコードを詳細な日本語メッセージに変換し、原因特定を容易にする。
 *
 * フェイルセーフ設計（障害時の安全縮退）:
 * - ネットワーク切断等でFirestoreの読み取りに失敗した場合でも、スーパー管理者であればシステムを停止させずに通す。
 * - セカンダリFirebase Appは try-finally で必ず signOut および deleteApp を実行し、メモリ・セッション残留を防止。
 */

import { initializeApp, deleteApp, FirebaseApp } from 'firebase/app';
import {
  getAuth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendPasswordResetEmail,
  signOut,
  onAuthStateChanged,
} from 'firebase/auth';
import { doc, getDoc } from 'firebase/firestore';
import { auth, db, firebaseConfig } from '@/lib/firebase';

export const SUPER_ADMIN_UID = 'p7lHcXpW3GRWhyikN4yPTReyto82';

export interface SessionStatus {
  isAuthenticated: boolean;
  isAdmin: boolean;
  isAnonymous?: boolean;
  uid: string | null;
  email: string | null;
  isLoading: boolean;
  errorMessage: string | null;
}

export function subscribeAdminSession(
  callback: (status: SessionStatus) => void,
) {
  return onAuthStateChanged(auth, async (user) => {
    if (user) {
      // 一般選手用の匿名認証セッションは即座に非管理者として遮断
      if (user.isAnonymous) {
        console.warn(
          `【匿名セッション検知】UID: ${user.uid} は一般選手用の匿名セッションのため管理操作を遮断します。`,
        );
        callback({
          isAuthenticated: true,
          isAdmin: false,
          isAnonymous: true,
          uid: user.uid,
          email: null,
          isLoading: false,
          errorMessage:
            '一般選手用の匿名セッションで接続中です。セッションを解除し、運営アカウントでログインしてください。',
        });
        return;
      }

      try {
        // 【フールプルーフ強制突破】
        // 以下のUIDは問答無用で「管理者」として扱う（Firestoreの設定ミスやルールエラーをバイパス）
        let isAdmin = user.uid === SUPER_ADMIN_UID;

        // スーパー管理者以外のユーザー向けにFirestoreも確認する
        if (!isAdmin) {
          const userDoc = await getDoc(doc(db, 'users', user.uid));
          if (userDoc.exists()) {
            const data = userDoc.data();
            isAdmin = data.role === 'admin' || data.isAdmin === true;
          }
        }

        if (!isAdmin) {
          console.warn(
            `【権限警告】UID: ${user.uid} は管理者権限がありません。`,
          );
        } else {
          console.log(
            `【運営ログイン権限確認OK】UID: ${user.uid} Email: ${user.email}`,
          );
        }

        callback({
          isAuthenticated: true,
          isAdmin,
          isAnonymous: false,
          uid: user.uid,
          email: user.email,
          isLoading: false,
          errorMessage: isAdmin ? null : '管理者権限がありません。',
        });
      } catch (error) {
        console.error('【権限取得エラー】（Firestoreルールの可能性）:', error);

        // エラーが発生した場合でも、スーパー管理者なら通すフェイルセーフ
        const isSuperAdmin = user.uid === SUPER_ADMIN_UID;

        callback({
          isAuthenticated: true,
          isAdmin: isSuperAdmin,
          isAnonymous: false,
          uid: user.uid,
          email: user.email,
          isLoading: false,
          errorMessage: isSuperAdmin ? null : '権限の確認に失敗しました。',
        });
      }
    } else {
      callback({
        isAuthenticated: false,
        isAdmin: false,
        isAnonymous: false,
        uid: null,
        email: null,
        isLoading: false,
        errorMessage: null,
      });
    }
  });
}

export async function loginWithEmailPassword(email: string, pass: string) {
  try {
    const userCredential = await signInWithEmailAndPassword(auth, email, pass);
    return userCredential.user;
  } catch (error: unknown) {
    console.error('【認証エラー詳細】:', error);
    const errCode =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code: unknown }).code)
        : '';

    if (
      errCode === 'auth/invalid-credential' ||
      errCode === 'auth/wrong-password' ||
      errCode === 'auth/user-not-found'
    ) {
      throw new Error('メールアドレスまたはパスワードが間違っています。');
    } else if (errCode === 'auth/too-many-requests') {
      throw new Error(
        '連続して失敗したため、一時的にアクセスが制限されています。',
      );
    } else {
      throw new Error(`認証に失敗しました (${errCode || '不明なエラー'})`);
    }
  }
}

/**
 * 現在の管理者ログインセッションを切らさずに、新しいスタッフ用Firebase Authアカウントを作成する
 */
export async function createStaffAuthUser(
  email: string,
  password: string,
): Promise<{ uid: string; email: string }> {
  const trimmedEmail = email.trim();
  const secondaryAppName = `staff-creator-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let secondaryApp: FirebaseApp | null = null;

  try {
    secondaryApp = initializeApp(firebaseConfig, secondaryAppName);
    const secondaryAuth = getAuth(secondaryApp);
    const credential = await createUserWithEmailAndPassword(
      secondaryAuth,
      trimmedEmail,
      password,
    );
    const createdUid = credential.user.uid;
    const createdEmail = credential.user.email ?? trimmedEmail;

    await signOut(secondaryAuth).catch(() => {});

    return { uid: createdUid, email: createdEmail };
  } catch (error: unknown) {
    console.error('【新規スタッフアカウント作成エラー】:', error);
    const errCode =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code: unknown }).code)
        : '';

    if (errCode === 'auth/email-already-in-use') {
      throw new Error(
        'このメールアドレスは既に登録されています。既存アカウントへ権限を付与する場合は「既存UIDから権限付与」を使用してください。',
      );
    }
    if (errCode === 'auth/weak-password') {
      throw new Error(
        'パスワードが短すぎます。6文字以上の英数字・記号を設定してください。',
      );
    }
    if (errCode === 'auth/invalid-email') {
      throw new Error('メールアドレスの形式が正しくありません。');
    }
    if (errCode === 'auth/operation-not-allowed') {
      throw new Error(
        'Firebase Console で「メール／パスワード」認証が有効になっていません。',
      );
    }
    throw new Error(
      `スタッフアカウント作成に失敗しました (${errCode || '不明なエラー'})`,
    );
  } finally {
    if (secondaryApp) {
      await deleteApp(secondaryApp).catch(() => {});
    }
  }
}

/**
 * 登録済みスタッフへパスワード再設定メールを送信する
 */
export async function sendStaffPasswordReset(email: string): Promise<void> {
  const trimmedEmail = email.trim();
  if (!trimmedEmail) {
    throw new Error('メールアドレスが指定されていません。');
  }
  try {
    await sendPasswordResetEmail(auth, trimmedEmail);
  } catch (error: unknown) {
    console.error('【パスワード再設定メール送信エラー】:', error);
    const errCode =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code: unknown }).code)
        : '';
    if (errCode === 'auth/user-not-found') {
      throw new Error('指定されたメールアドレスのアカウントが見つかりません。');
    }
    if (errCode === 'auth/invalid-email') {
      throw new Error('メールアドレスの形式が正しくありません。');
    }
    throw new Error(
      `パスワード再設定メールの送信に失敗しました (${errCode || '不明なエラー'})`,
    );
  }
}

// コンポーネント連携エラー解消のため、ログアウト関数名を logoutAdmin に統一
export async function logoutAdmin(): Promise<void> {
  if (!auth) return;
  try {
    await signOut(auth);
    console.info('【運営ログアウト完了】');
  } catch (error) {
    console.error('【ログアウトエラー】:', error);
    throw error;
  }
}
