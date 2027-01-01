/**
 * 【運営管理用: スタッフアカウント・管理者権限管理パネル（方針2：非エンジニア向け権限引継ぎ）】
 * src/components/admin/StaffAccountManagementPanel.tsx
 *
 * 役割:
 * - Firestore `users` コレクション上の運営管理者アカウント（role === 'admin' / isAdmin === true）および
 *   権限停止済みスタッフアカウントの一覧表示。
 * - セカンダリ Firebase App（createStaffAuthUser）を利用した、現在の管理者セッションを切断しない
 *   新規スタッフアカウントの発行と自動権限付与。
 * - 退任・交代スタッフの管理者権限停止・再付与、およびパスワード再設定メール送信。
 * - 既に Firebase Authentication に存在するユーザー UID への手動権限付与（救済フォーム）。
 *
 * フールプルーフ設計（事故防止）:
 * - 特権管理者（SUPER_ADMIN_UID）・ログイン中の自分自身・有効管理者が1名以下の場合は権限停止を完全遮断。
 * - 権限停止ボタンは即時実行せず、インライン確認（本当に停止する／キャンセル）の2段階操作を必須化。
 * - 一般選手用の匿名FCM登録ドキュメント（メール・ロール未設定）はスタッフ一覧から除外し誤操作を防止。
 * - 新規発行時の初期パスワードには強度チェック（6文字以上）と自動生成ボタンを搭載。
 *
 * フェイルセーフ設計（障害時の安全縮退）:
 * - Firebase Auth 作成成功後に Firestore 書き込みが失敗した場合でも、作成した UID を画面へ明示し
 *   「既存UIDから権限付与」で即座にリカバリできるよう案内する。
 */

'use client';

import React, { useEffect, useMemo, useState } from 'react';
import {
  collection,
  doc,
  onSnapshot,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore';
import { db, isFirebaseConfigured, isFirestoreAvailable } from '@/lib/firebase';
import {
  SUPER_ADMIN_UID,
  SessionStatus,
  createStaffAuthUser,
  sendStaffPasswordReset,
  subscribeAdminSession,
} from '@/lib/auth';
import { Button } from '@/components/ui/button';
import {
  Users,
  UserPlus,
  ShieldCheck,
  ShieldOff,
  ShieldAlert,
  KeyRound,
  Mail,
  Eye,
  EyeOff,
  Copy,
  Check,
  RefreshCw,
  Loader2,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Lock,
} from 'lucide-react';

interface StaffAccountRecord {
  uid: string;
  email: string;
  displayName: string;
  role: string;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  isActiveAdmin: boolean;
  createdAt: number | null;
  revokedAt: number | null;
  createdBy: string;
}

interface CreatedCredentialInfo {
  uid: string;
  displayName: string;
  email: string;
  initialPassword: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function generateSecurePassword(length: number = 12): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%';
  let result = '';
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.getRandomValues === 'function'
  ) {
    const buf = new Uint32Array(length);
    crypto.getRandomValues(buf);
    for (let i = 0; i < length; i++) {
      result += chars[buf[i] % chars.length];
    }
  } else {
    for (let i = 0; i < length; i++) {
      result += chars[Math.floor(Math.random() * chars.length)];
    }
  }
  return result;
}

function formatDateTime(ms: number | null): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleString('ja-JP');
}

export function StaffAccountManagementPanel() {
  const isDbReady = isFirebaseConfigured && isFirestoreAvailable(db);

  // 現在のログイン管理者セッション
  const [session, setSession] = useState<SessionStatus>({
    isAuthenticated: false,
    isAdmin: false,
    uid: null,
    email: null,
    isLoading: true,
    errorMessage: null,
  });

  // Firestore users 一覧
  const [staffAccounts, setStaffAccounts] = useState<StaffAccountRecord[]>([]);
  const [anonymousPlayerDocCount, setAnonymousPlayerDocCount] =
    useState<number>(0);
  const [isLoadingList, setIsLoadingList] = useState<boolean>(() => isDbReady);

  // 新規スタッフ発行フォーム
  const [newDisplayName, setNewDisplayName] = useState<string>('');
  const [newEmail, setNewEmail] = useState<string>('');
  const [newPassword, setNewPassword] = useState<string>('');
  const [showNewPassword, setShowNewPassword] = useState<boolean>(false);
  const [isCreating, setIsCreating] = useState<boolean>(false);
  const [createdInfo, setCreatedInfo] = useState<CreatedCredentialInfo | null>(
    null,
  );
  const [isCopiedCredential, setIsCopiedCredential] = useState<boolean>(false);

  // 既存 UID 手動権限付与フォーム（救済用）
  const [isManualUidOpen, setIsManualUidOpen] = useState<boolean>(false);
  const [manualUid, setManualUid] = useState<string>('');
  const [manualDisplayName, setManualDisplayName] = useState<string>('');
  const [manualEmail, setManualEmail] = useState<string>('');
  const [isGrantingManual, setIsGrantingManual] = useState<boolean>(false);

  // 行アクション制御
  const [pendingRevokeUid, setPendingRevokeUid] = useState<string | null>(null);
  const [processingUid, setProcessingUid] = useState<string | null>(null);

  // フィードバックメッセージ
  const [statusMessage, setStatusMessage] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // 現在のログイン管理者セッション購読
  useEffect(() => {
    const unsubscribe = subscribeAdminSession((nextSession) => {
      setSession(nextSession);
    });
    return () => unsubscribe();
  }, []);

  // Firestore users コレクション購読（スタッフ系ドキュメントのみ抽出）
  useEffect(() => {
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) {
      return;
    }

    const unsubscribe = onSnapshot(
      collection(db, 'users'),
      (snapshot) => {
        const staffs: StaffAccountRecord[] = [];
        let playerOnlyCount = 0;

        snapshot.forEach((docSnap) => {
          const data = docSnap.data() as Record<string, unknown>;
          const uid = docSnap.id;
          const role = typeof data.role === 'string' ? data.role : '';
          const isAdminFlag = data.isAdmin === true;
          const isStaffFlag = data.isStaffAccount === true;
          const email = typeof data.email === 'string' ? data.email.trim() : '';
          const isSuper = uid === SUPER_ADMIN_UID;

          const isStaffDocument =
            isSuper ||
            role === 'admin' ||
            role === 'staff_revoked' ||
            isAdminFlag ||
            isStaffFlag ||
            email.length > 0;

          if (!isStaffDocument) {
            playerOnlyCount += 1;
            return;
          }

          const isActiveAdmin = isSuper || role === 'admin' || isAdminFlag;

          staffs.push({
            uid,
            email,
            displayName:
              typeof data.displayName === 'string' && data.displayName.trim()
                ? data.displayName.trim()
                : isSuper
                  ? '初期特権管理者'
                  : '名称未設定',
            role: role || (isSuper ? 'admin' : ''),
            isAdmin: isAdminFlag,
            isSuperAdmin: isSuper,
            isActiveAdmin,
            createdAt:
              typeof data.createdAt === 'number' ? data.createdAt : null,
            revokedAt:
              typeof data.revokedAt === 'number' ? data.revokedAt : null,
            createdBy: typeof data.createdBy === 'string' ? data.createdBy : '',
          });
        });

        // 有効管理者（特権優先）→ 停止済みの順に整列
        staffs.sort((a, b) => {
          if (a.isSuperAdmin !== b.isSuperAdmin) return a.isSuperAdmin ? -1 : 1;
          if (a.isActiveAdmin !== b.isActiveAdmin) {
            return a.isActiveAdmin ? -1 : 1;
          }
          return (a.email || a.uid).localeCompare(b.email || b.uid);
        });

        setStaffAccounts(staffs);
        setAnonymousPlayerDocCount(playerOnlyCount);
        setIsLoadingList(false);
      },
      (error) => {
        console.error('【StaffAccountManagementPanel】users購読エラー:', error);
        setStatusMessage({
          type: 'error',
          text: 'スタッフアカウント一覧の取得に失敗しました。管理者権限または通信状態を確認してください。',
        });
        setIsLoadingList(false);
      },
    );

    return () => unsubscribe();
  }, [isDbReady]);

  const activeAdminCount = useMemo(
    () => staffAccounts.filter((s) => s.isActiveAdmin).length,
    [staffAccounts],
  );

  const handleGeneratePassword = () => {
    setNewPassword(generateSecurePassword(12));
    setShowNewPassword(true);
  };

  /**
   * 新規スタッフアカウント発行（Auth作成 ＋ Firestore users/{uid} へ管理者権限付与）
   */
  const handleCreateStaff = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMessage(null);
    setCreatedInfo(null);

    const trimmedName = newDisplayName.trim();
    const trimmedEmail = newEmail.trim();
    const trimmedPassword = newPassword.trim();

    if (!trimmedName) {
      setStatusMessage({
        type: 'error',
        text: 'スタッフの表示名（氏名・担当係など）を入力してください。',
      });
      return;
    }
    if (!EMAIL_PATTERN.test(trimmedEmail)) {
      setStatusMessage({
        type: 'error',
        text: '正しいメールアドレス形式で入力してください。',
      });
      return;
    }
    if (trimmedPassword.length < 6) {
      setStatusMessage({
        type: 'error',
        text: '初期パスワードは 6 文字以上で設定してください。',
      });
      return;
    }
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) {
      setStatusMessage({
        type: 'error',
        text: 'Firebase が未接続のためスタッフを作成できません。',
      });
      return;
    }

    setIsCreating(true);
    let createdUidForRecovery: string | null = null;

    try {
      const created = await createStaffAuthUser(trimmedEmail, trimmedPassword);
      createdUidForRecovery = created.uid;

      await setDoc(
        doc(db, 'users', created.uid),
        {
          uid: created.uid,
          email: created.email,
          displayName: trimmedName,
          role: 'admin',
          isAdmin: true,
          isStaffAccount: true,
          createdAt: Date.now(),
          createdBy: session.email || session.uid || 'admin',
          revokedAt: null,
          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );

      setCreatedInfo({
        uid: created.uid,
        displayName: trimmedName,
        email: created.email,
        initialPassword: trimmedPassword,
      });
      setNewDisplayName('');
      setNewEmail('');
      setNewPassword('');
      setIsCopiedCredential(false);

      setStatusMessage({
        type: 'success',
        text: `${trimmedName}（${created.email}）の運営スタッフアカウントを発行し、管理者権限を付与しました。`,
      });
    } catch (error: unknown) {
      const baseMsg =
        error instanceof Error
          ? error.message
          : 'スタッフアカウント発行中にエラーが発生しました。';

      if (createdUidForRecovery) {
        setManualUid(createdUidForRecovery);
        setManualDisplayName(trimmedName);
        setManualEmail(trimmedEmail);
        setIsManualUidOpen(true);
        setStatusMessage({
          type: 'error',
          text: `認証アカウント（UID: ${createdUidForRecovery}）は作成されましたが、権限書込に失敗しました。下の「既存UIDから権限付与」で再度実行してください。（詳細: ${baseMsg}）`,
        });
      } else {
        setStatusMessage({ type: 'error', text: baseMsg });
      }
    } finally {
      setIsCreating(false);
    }
  };

  /**
   * 発行直後のログイン情報クリップボードコピー
   */
  const handleCopyCreatedCredential = async () => {
    if (!createdInfo) return;
    const loginUrl =
      typeof window !== 'undefined' && window.location?.origin
        ? `${window.location.origin}/admin/login`
        : '/admin/login';

    const shareText = [
      `【弓道大会運営システム 運営スタッフログイン情報】`,
      `対象者: ${createdInfo.displayName}`,
      `ログインURL: ${loginUrl}`,
      `メールアドレス: ${createdInfo.email}`,
      `初期パスワード: ${createdInfo.initialPassword}`,
      `※運営端末では選手用待機画面(/standby)を開かないようご注意ください。`,
    ].join('\n');

    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(shareText);
      } else {
        const ta = document.createElement('textarea');
        ta.value = shareText;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setIsCopiedCredential(true);
      window.setTimeout(() => setIsCopiedCredential(false), 3000);
    } catch {
      setStatusMessage({
        type: 'error',
        text: 'クリップボードへの自動コピーに失敗しました。画面の情報を手動でコピーしてください。',
      });
    }
  };

  /**
   * 既存 Firebase Auth UID への手動管理者権限付与
   */
  const handleGrantManualUid = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMessage(null);

    const trimmedUid = manualUid.trim();
    const trimmedName = manualDisplayName.trim();
    const trimmedEmail = manualEmail.trim();

    if (!trimmedUid) {
      setStatusMessage({
        type: 'error',
        text: '権限を付与するユーザーの UID を入力してください。',
      });
      return;
    }
    if (trimmedEmail && !EMAIL_PATTERN.test(trimmedEmail)) {
      setStatusMessage({
        type: 'error',
        text: 'メールアドレスの形式が正しくありません。',
      });
      return;
    }
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) {
      setStatusMessage({
        type: 'error',
        text: 'Firebase が未接続のため権限を付与できません。',
      });
      return;
    }

    setIsGrantingManual(true);

    try {
      await setDoc(
        doc(db, 'users', trimmedUid),
        {
          uid: trimmedUid,
          displayName: trimmedName || '運営スタッフ',
          ...(trimmedEmail ? { email: trimmedEmail } : {}),
          role: 'admin',
          isAdmin: true,
          isStaffAccount: true,
          revokedAt: null,
          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );

      setManualUid('');
      setManualDisplayName('');
      setManualEmail('');
      setStatusMessage({
        type: 'success',
        text: `UID: ${trimmedUid} へ運営管理者権限を付与しました。`,
      });
    } catch (error: unknown) {
      console.error('【手動権限付与エラー】:', error);
      setStatusMessage({
        type: 'error',
        text:
          error instanceof Error
            ? `権限付与に失敗しました: ${error.message}`
            : '権限付与中にエラーが発生しました。',
      });
    } finally {
      setIsGrantingManual(false);
    }
  };

  /**
   * スタッフ権限の停止（無効化）
   */
  const handleRevokeStaff = async (target: StaffAccountRecord) => {
    setStatusMessage(null);

    if (target.isSuperAdmin) {
      setStatusMessage({
        type: 'error',
        text: '初期特権管理者の権限は画面から停止できません。',
      });
      setPendingRevokeUid(null);
      return;
    }
    if (session.uid && target.uid === session.uid) {
      setStatusMessage({
        type: 'error',
        text: '現在ログイン中の自分自身の管理者権限は停止できません。',
      });
      setPendingRevokeUid(null);
      return;
    }
    if (activeAdminCount <= 1) {
      setStatusMessage({
        type: 'error',
        text: '有効な管理者が1名以下のため権限停止をブロックしました。先に後任アカウントを発行してください。',
      });
      setPendingRevokeUid(null);
      return;
    }
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) return;

    setProcessingUid(target.uid);
    try {
      await setDoc(
        doc(db, 'users', target.uid),
        {
          role: 'staff_revoked',
          isAdmin: false,
          isStaffAccount: true,
          revokedAt: Date.now(),
          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );
      setPendingRevokeUid(null);
      setStatusMessage({
        type: 'success',
        text: `${target.displayName}（${target.email || target.uid}）の管理者権限を停止しました。`,
      });
    } catch (error: unknown) {
      console.error('【権限停止エラー】:', error);
      setStatusMessage({
        type: 'error',
        text:
          error instanceof Error
            ? `権限停止に失敗しました: ${error.message}`
            : '権限停止処理に失敗しました。',
      });
    } finally {
      setProcessingUid(null);
    }
  };

  /**
   * 停止済みスタッフへの管理者権限再付与
   */
  const handleRestoreStaff = async (target: StaffAccountRecord) => {
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) return;
    setStatusMessage(null);
    setProcessingUid(target.uid);

    try {
      await setDoc(
        doc(db, 'users', target.uid),
        {
          role: 'admin',
          isAdmin: true,
          isStaffAccount: true,
          revokedAt: null,
          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );
      setStatusMessage({
        type: 'success',
        text: `${target.displayName}（${target.email || target.uid}）の管理者権限を再有効化しました。`,
      });
    } catch (error: unknown) {
      console.error('【権限再付与エラー】:', error);
      setStatusMessage({
        type: 'error',
        text:
          error instanceof Error
            ? `権限再付与に失敗しました: ${error.message}`
            : '権限再付与処理に失敗しました。',
      });
    } finally {
      setProcessingUid(null);
    }
  };

  /**
   * パスワード再設定メール送信
   */
  const handleSendResetEmail = async (target: StaffAccountRecord) => {
    if (!target.email) {
      setStatusMessage({
        type: 'error',
        text: 'メールアドレスが未登録のため再設定メールを送信できません。',
      });
      return;
    }
    setStatusMessage(null);
    setProcessingUid(target.uid);

    try {
      await sendStaffPasswordReset(target.email);
      setStatusMessage({
        type: 'success',
        text: `${target.email} 宛にパスワード再設定メールを送信しました。`,
      });
    } catch (error: unknown) {
      setStatusMessage({
        type: 'error',
        text:
          error instanceof Error
            ? error.message
            : 'パスワード再設定メールの送信に失敗しました。',
      });
    } finally {
      setProcessingUid(null);
    }
  };

  return (
    <div className="w-full bg-white border border-slate-200 rounded-xl p-5 shadow-xs space-y-5 text-xs">
      {/* ヘッダー */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-100 pb-3">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-black text-slate-900 text-base flex items-center gap-2">
              <Users className="w-5 h-5 text-slate-700" />
              運営スタッフアカウント・管理者権限管理
            </h3>
            <span className="text-[11px] font-mono font-bold bg-emerald-50 text-emerald-900 border border-emerald-200 px-2 py-0.5 rounded-full">
              有効管理者: {activeAdminCount} 名
            </span>
          </div>
          <p className="text-xs text-slate-500">
            新しい運営スタッフのログインアカウント発行、パスワード再設定、退任スタッフの権限停止を管理画面から完結できます。
          </p>
        </div>

        <div className="text-[11px] text-slate-500 font-mono">
          現在のログイン: {session.email || session.uid || '確認中'}
        </div>
      </div>

      {/* ステータス通知 */}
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

      {/* 新規スタッフ発行フォーム */}
      <form
        onSubmit={handleCreateStaff}
        className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-4"
      >
        <div className="flex items-center justify-between border-b border-slate-200 pb-2">
          <h4 className="font-black text-slate-900 text-xs flex items-center gap-1.5">
            <UserPlus className="w-4 h-4 text-slate-700" />
            新規運営スタッフアカウント発行（管理者権限を自動付与）
          </h4>
          <span className="text-[10px] text-slate-500 font-medium">
            ※現在のログイン状態は維持されます
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div className="space-y-1">
            <label className="font-bold text-slate-800 block">
              表示名・役割メモ <span className="text-red-600">*</span>
            </label>
            <input
              type="text"
              required
              value={newDisplayName}
              onChange={(e) => setNewDisplayName(e.target.value)}
              placeholder="例: 山田 太郎（記録担当）"
              className="w-full p-2.5 border border-slate-300 rounded-lg bg-white focus:border-slate-900 outline-none font-bold text-slate-900"
            />
          </div>

          <div className="space-y-1">
            <label className="font-bold text-slate-800 block">
              ログイン用メールアドレス <span className="text-red-600">*</span>
            </label>
            <input
              type="email"
              required
              value={newEmail}
              onChange={(e) => setNewEmail(e.target.value)}
              placeholder="staff@example.com"
              className="w-full p-2.5 border border-slate-300 rounded-lg bg-white focus:border-slate-900 outline-none font-mono text-slate-900"
            />
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <label className="font-bold text-slate-800">
                初期パスワード（6文字以上）{' '}
                <span className="text-red-600">*</span>
              </label>
              <button
                type="button"
                onClick={handleGeneratePassword}
                className="text-[10px] font-bold text-indigo-700 hover:underline flex items-center gap-0.5"
              >
                <RefreshCw className="w-3 h-3" />
                自動生成
              </button>
            </div>
            <div className="relative">
              <input
                type={showNewPassword ? 'text' : 'password'}
                required
                minLength={6}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="半角英数字6文字以上"
                className="w-full p-2.5 pr-9 border border-slate-300 rounded-lg bg-white focus:border-slate-900 outline-none font-mono text-slate-900"
              />
              <button
                type="button"
                onClick={() => setShowNewPassword((prev) => !prev)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-800"
                title={
                  showNewPassword ? 'パスワードを隠す' : 'パスワードを表示'
                }
              >
                {showNewPassword ? (
                  <EyeOff className="w-4 h-4" />
                ) : (
                  <Eye className="w-4 h-4" />
                )}
              </button>
            </div>
          </div>
        </div>

        <div className="flex justify-end">
          <Button
            type="submit"
            size="sm"
            disabled={isCreating}
            className="h-9 px-4 bg-slate-900 hover:bg-slate-800 text-white font-black text-xs rounded-lg shadow-xs disabled:opacity-40"
          >
            {isCreating ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" />
                アカウント発行中...
              </>
            ) : (
              <>
                <UserPlus className="w-3.5 h-3.5 mr-1.5 text-amber-400" />
                スタッフアカウントを発行する
              </>
            )}
          </Button>
        </div>

        {/* 発行直後のログイン情報共有ボックス */}
        {createdInfo && (
          <div className="p-4 bg-emerald-50 border border-emerald-300 rounded-lg space-y-2 text-emerald-950">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <span className="font-black text-xs flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4 text-emerald-700" />
                発行完了：以下のログイン情報を担当者へ共有してください（初期パスワードは再表示されません）
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleCopyCreatedCredential()}
                className="h-7 px-2.5 text-[11px] font-bold bg-white border-emerald-400 text-emerald-950 shrink-0"
              >
                {isCopiedCredential ? (
                  <>
                    <Check className="w-3.5 h-3.5 mr-1 text-emerald-700" />
                    コピーしました
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5 mr-1" />
                    ログイン案内をコピー
                  </>
                )}
              </Button>
            </div>
            <div className="bg-white border border-emerald-200 rounded p-2.5 font-mono text-[11px] space-y-0.5 select-all">
              <div>対象者: {createdInfo.displayName}</div>
              <div>メール: {createdInfo.email}</div>
              <div>初期パスワード: {createdInfo.initialPassword}</div>
              <div>UID: {createdInfo.uid}</div>
            </div>
          </div>
        )}
      </form>

      {/* 登録済みスタッフ一覧テーブル */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="font-black text-slate-800 text-xs flex items-center gap-1.5">
            <ShieldCheck className="w-4 h-4 text-emerald-600" />
            登録済み運営スタッフ一覧（{staffAccounts.length} 件）
          </h4>
          {anonymousPlayerDocCount > 0 && (
            <span className="text-[11px] text-slate-400">
              ※一般選手用の匿名通知レコード（{anonymousPlayerDocCount}{' '}
              件）は一覧から自動除外しています
            </span>
          )}
        </div>

        {isLoadingList ? (
          <div className="p-6 text-center text-slate-500 flex items-center justify-center gap-2 border border-slate-200 rounded-xl">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>スタッフ一覧を読み込み中...</span>
          </div>
        ) : staffAccounts.length === 0 ? (
          <div className="p-8 text-center text-slate-400 border border-dashed border-slate-300 rounded-xl">
            Firestore の users
            コレクションに運営スタッフの登録がまだありません。上のフォームから発行してください。
          </div>
        ) : (
          <div className="overflow-x-auto border border-slate-200 rounded-xl">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-700 text-left">
                  <th className="py-2.5 px-3 font-black">表示名</th>
                  <th className="py-2.5 px-3 font-black">
                    メールアドレス / UID
                  </th>
                  <th className="py-2.5 px-3 font-black">権限状態</th>
                  <th className="py-2.5 px-3 font-black">登録日時</th>
                  <th className="py-2.5 px-3 font-black text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {staffAccounts.map((staff) => {
                  const isSelf = Boolean(
                    session.uid && staff.uid === session.uid,
                  );
                  const isBusy = processingUid === staff.uid;
                  const isConfirmingRevoke = pendingRevokeUid === staff.uid;
                  const cannotRevoke =
                    staff.isSuperAdmin || isSelf || activeAdminCount <= 1;

                  return (
                    <tr
                      key={staff.uid}
                      className={
                        staff.isActiveAdmin
                          ? 'hover:bg-slate-50/70'
                          : 'bg-slate-50/80 text-slate-500'
                      }
                    >
                      <td className="py-2.5 px-3 font-bold text-slate-900">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span>{staff.displayName}</span>
                          {isSelf && (
                            <span className="text-[10px] font-bold bg-indigo-100 text-indigo-800 px-1.5 py-0.5 rounded">
                              自分
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="py-2.5 px-3">
                        <div className="font-mono text-slate-800 flex items-center gap-1">
                          <Mail className="w-3 h-3 text-slate-400 shrink-0" />
                          <span>{staff.email || '（メール未記録）'}</span>
                        </div>
                        <div className="font-mono text-[10px] text-slate-400 mt-0.5">
                          UID: {staff.uid}
                        </div>
                      </td>

                      <td className="py-2.5 px-3">
                        {staff.isSuperAdmin ? (
                          <span className="inline-flex items-center gap-1 text-[10px] font-black bg-slate-900 text-amber-300 px-2 py-0.5 rounded-full">
                            <ShieldAlert className="w-3 h-3" />
                            初期特権管理者（保護）
                          </span>
                        ) : staff.isActiveAdmin ? (
                          <span className="inline-flex items-center gap-1 text-[10px] font-black bg-emerald-100 text-emerald-900 border border-emerald-300 px-2 py-0.5 rounded-full">
                            <ShieldCheck className="w-3 h-3" />
                            運営管理者（有効）
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[10px] font-bold bg-slate-200 text-slate-700 px-2 py-0.5 rounded-full">
                            <ShieldOff className="w-3 h-3" />
                            権限停止中
                          </span>
                        )}
                      </td>

                      <td className="py-2.5 px-3 font-mono text-[11px] text-slate-600">
                        <div>{formatDateTime(staff.createdAt)}</div>
                        {staff.revokedAt && !staff.isActiveAdmin && (
                          <div className="text-[10px] text-red-600">
                            停止: {formatDateTime(staff.revokedAt)}
                          </div>
                        )}
                      </td>

                      <td className="py-2.5 px-3 text-right">
                        <div className="flex flex-wrap items-center justify-end gap-1.5">
                          {staff.email && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={isBusy}
                              onClick={() => void handleSendResetEmail(staff)}
                              className="h-7 px-2.5 text-[11px] font-bold border-slate-300 text-slate-700"
                              title="パスワード再設定メールを送信"
                            >
                              <KeyRound className="w-3 h-3 mr-1" />
                              PW再設定
                            </Button>
                          )}

                          {staff.isActiveAdmin ? (
                            cannotRevoke ? (
                              <span
                                className="inline-flex items-center gap-1 text-[10px] text-slate-400 font-bold px-2 py-1"
                                title={
                                  staff.isSuperAdmin
                                    ? '初期特権管理者は停止不可'
                                    : isSelf
                                      ? 'ログイン中の自分自身は停止不可'
                                      : '有効な最後の管理者は停止不可'
                                }
                              >
                                <Lock className="w-3 h-3" />
                                保護中
                              </span>
                            ) : isConfirmingRevoke ? (
                              <div className="inline-flex items-center gap-1 bg-red-50 border border-red-300 rounded-lg p-1">
                                <Button
                                  type="button"
                                  size="sm"
                                  disabled={isBusy}
                                  onClick={() => void handleRevokeStaff(staff)}
                                  className="h-6 px-2 text-[10px] font-black bg-red-600 hover:bg-red-700 text-white"
                                >
                                  {isBusy ? (
                                    <Loader2 className="w-3 h-3 animate-spin" />
                                  ) : (
                                    '停止確定'
                                  )}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  disabled={isBusy}
                                  onClick={() => setPendingRevokeUid(null)}
                                  className="h-6 px-2 text-[10px] font-bold text-slate-600"
                                >
                                  中止
                                </Button>
                              </div>
                            ) : (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={isBusy}
                                onClick={() => setPendingRevokeUid(staff.uid)}
                                className="h-7 px-2.5 text-[11px] font-bold border-red-200 bg-red-50/60 text-red-700 hover:bg-red-100"
                              >
                                <ShieldOff className="w-3 h-3 mr-1" />
                                権限停止
                              </Button>
                            )
                          ) : (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={isBusy}
                              onClick={() => void handleRestoreStaff(staff)}
                              className="h-7 px-2.5 text-[11px] font-bold border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
                            >
                              {isBusy ? (
                                <Loader2 className="w-3 h-3 animate-spin mr-1" />
                              ) : (
                                <ShieldCheck className="w-3 h-3 mr-1" />
                              )}
                              権限を再付与
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 救済用：既存 Firebase Auth UID からの手動権限付与（折りたたみ） */}
      <div className="border border-slate-200 rounded-xl overflow-hidden">
        <button
          type="button"
          onClick={() => setIsManualUidOpen((prev) => !prev)}
          className="w-full px-4 py-2.5 bg-slate-50 hover:bg-slate-100 flex items-center justify-between text-xs font-bold text-slate-700 transition-colors"
        >
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
            既存アカウント（登録済みメールアドレス）へ UID
            指定で権限付与する場合
          </span>
          {isManualUidOpen ? (
            <ChevronUp className="w-4 h-4 text-slate-500" />
          ) : (
            <ChevronDown className="w-4 h-4 text-slate-500" />
          )}
        </button>

        {isManualUidOpen && (
          <form
            onSubmit={handleGrantManualUid}
            className="p-4 bg-white border-t border-slate-200 space-y-3"
          >
            <p className="text-[11px] text-slate-600">
              Firebase Authentication
              に既に存在するアカウントへ管理者権限を付与したい場合は、Firebase
              Console の Authentication 画面から対象ユーザーの UID
              をコピーして登録してください。
            </p>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="space-y-1">
                <label className="font-bold text-slate-800 block">
                  対象 UID <span className="text-red-600">*</span>
                </label>
                <input
                  type="text"
                  required
                  value={manualUid}
                  onChange={(e) => setManualUid(e.target.value)}
                  placeholder="例: xYz123AbC..."
                  className="w-full p-2 border border-slate-300 rounded-lg font-mono text-slate-900 outline-none focus:border-slate-900"
                />
              </div>
              <div className="space-y-1">
                <label className="font-bold text-slate-800 block">
                  表示名メモ
                </label>
                <input
                  type="text"
                  value={manualDisplayName}
                  onChange={(e) => setManualDisplayName(e.target.value)}
                  placeholder="例: 佐藤 次郎（受付担当）"
                  className="w-full p-2 border border-slate-300 rounded-lg text-slate-900 outline-none focus:border-slate-900"
                />
              </div>
              <div className="space-y-1">
                <label className="font-bold text-slate-800 block">
                  メールアドレス（任意）
                </label>
                <input
                  type="email"
                  value={manualEmail}
                  onChange={(e) => setManualEmail(e.target.value)}
                  placeholder="staff@example.com"
                  className="w-full p-2 border border-slate-300 rounded-lg font-mono text-slate-900 outline-none focus:border-slate-900"
                />
              </div>
            </div>
            <div className="flex justify-end">
              <Button
                type="submit"
                size="sm"
                disabled={isGrantingManual}
                className="h-8 px-4 bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs rounded-lg"
              >
                {isGrantingManual ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" />
                    付与中...
                  </>
                ) : (
                  <>
                    <ShieldCheck className="w-3.5 h-3.5 mr-1 text-amber-400" />
                    この UID へ管理者権限を付与
                  </>
                )}
              </Button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
