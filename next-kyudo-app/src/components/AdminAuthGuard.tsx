/**
 * 【管理画面共通 管理者認証ガードコンポーネント】
 *
 * 役割:
 * - /admin 配下の全ページ（/admin/login を除く）に対して管理者セッションを強制検証する。
 * - 未ログイン、一般選手用の匿名セッション（/standby 閲覧後など）、および非管理者アカウントによる
 *   管理画面のマウント・Firestore書き込み操作（Missing or insufficient permissions）を入口で遮断する。
 *
 * フールプルーフ設計:
 * - /admin/login 配下はガード対象外とし、ログインページとの無限リダイレクトを防止。
 * - 匿名セッションまたは権限不足を検知した際は、ワンクリックでセッション解除（logoutAdmin）して
 *   /admin/login へ遷移できる導線を提供。
 *
 * フェイルセーフ設計:
 * - 認証初期化完了（isLoading === false）までは子ページを描画しないことで、
 *   未認証状態での無駄なFirestore購読や誤操作を防止。
 * - ログアウト処理に失敗した場合でもログインページへの遷移を保証。
 */

'use client';

import React, { useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { Loader2, LogOut, ShieldAlert, Lock } from 'lucide-react';
import {
  subscribeAdminSession,
  logoutAdmin,
  type SessionStatus,
} from '@/lib/auth';
import { Button } from '@/components/ui/button';

interface AdminAuthGuardProps {
  children: React.ReactNode;
}

const LOGIN_PATH = '/admin/login';

const INITIAL_SESSION: SessionStatus = {
  isAuthenticated: false,
  isAdmin: false,
  isAnonymous: false,
  uid: null,
  email: null,
  isLoading: true,
  errorMessage: null,
};

export function AdminAuthGuard({ children }: AdminAuthGuardProps) {
  const pathname = usePathname();
  const router = useRouter();
  const isLoginRoute =
    pathname === LOGIN_PATH || pathname.startsWith(`${LOGIN_PATH}/`);

  const [session, setSession] = useState<SessionStatus>(INITIAL_SESSION);
  const [isResetting, setIsResetting] = useState<boolean>(false);

  useEffect(() => {
    if (isLoginRoute) return;

    const unsubscribe = subscribeAdminSession((status) => {
      setSession(status);
    });

    return () => unsubscribe();
  }, [isLoginRoute]);

  useEffect(() => {
    if (isLoginRoute) return;
    if (!session.isLoading && !session.isAuthenticated) {
      router.replace(LOGIN_PATH);
    }
  }, [isLoginRoute, session.isLoading, session.isAuthenticated, router]);

  // ログイン専用ルートはガードを適用せずそのまま表示
  if (isLoginRoute) {
    return <>{children}</>;
  }

  const handleResetAndGoLogin = async () => {
    setIsResetting(true);
    try {
      await logoutAdmin();
    } catch (error) {
      console.error('【ガード セッション解除エラー】:', error);
    } finally {
      router.replace(LOGIN_PATH);
    }
  };

  // 1. 認証状態の初期化待機中
  if (session.isLoading) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] flex flex-col items-center justify-center p-8 text-slate-600 w-full">
        <Loader2 className="w-8 h-8 animate-spin mb-3 text-slate-900" />
        <p className="text-xs font-mono font-bold">
          運営管理者セッションを確認しています...
        </p>
      </div>
    );
  }

  // 2. 未ログイン（/admin/login への自動リダイレクト待機中）
  if (!session.isAuthenticated) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] flex flex-col items-center justify-center p-6 w-full">
        <div className="max-w-md w-full bg-white border border-slate-200 rounded-2xl p-6 shadow-sm text-center space-y-4">
          <div className="mx-auto w-12 h-12 rounded-full bg-slate-100 flex items-center justify-center">
            <Lock className="w-6 h-6 text-slate-700" />
          </div>
          <div className="space-y-1">
            <h1 className="text-base font-black text-slate-900">
              運営ログインが必要です
            </h1>
            <p className="text-xs text-slate-500">
              ログイン画面へ移動しています。切り替わらない場合は下のボタンを押してください。
            </p>
          </div>
          <Button
            type="button"
            onClick={() => router.replace(LOGIN_PATH)}
            className="w-full bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs h-10 rounded-xl"
          >
            運営ログイン画面へ移動
          </Button>
        </div>
      </div>
    );
  }

  // 3. 匿名セッションまたは管理者権限不足の遮断画面
  if (!session.isAdmin) {
    const isAnon = Boolean(session.isAnonymous);

    return (
      <div className="min-h-screen bg-[#F8FAFC] flex flex-col items-center justify-center p-6 w-full">
        <div className="max-w-md w-full bg-white border border-red-200 rounded-2xl p-6 shadow-sm space-y-4">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-red-50 border border-red-200 flex items-center justify-center shrink-0">
              <ShieldAlert className="w-5 h-5 text-red-600" />
            </div>
            <div className="space-y-1">
              <h1 className="text-base font-black text-slate-900">
                {isAnon
                  ? '一般選手用の匿名セッションを検知しました'
                  : '管理者権限がありません'}
              </h1>
              <p className="text-xs text-slate-600 leading-relaxed">
                {isAnon
                  ? '同じブラウザで選手ポータル（/standby 等）を開いたため匿名認証へ切り替わっています。このままでは入金承認や招集操作が権限エラーになるため、一度セッションを解除して運営アカウントで再ログインしてください。'
                  : session.errorMessage ||
                    '現在ログイン中のアカウントには管理画面へのアクセス権限が付与されていません。運営アカウントでログインし直してください。'}
              </p>
            </div>
          </div>

          <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 text-[11px] font-mono text-slate-600 space-y-1 break-all">
            <div>種別: {isAnon ? '匿名ユーザー（選手セッション）' : '一般ユーザー'}</div>
            {session.email && <div>Email: {session.email}</div>}
            {session.uid && <div>UID: {session.uid}</div>}
          </div>

          <Button
            type="button"
            disabled={isResetting}
            onClick={handleResetAndGoLogin}
            className="w-full bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs h-10 rounded-xl flex items-center justify-center gap-2"
          >
            {isResetting ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                セッションを解除中...
              </>
            ) : (
              <>
                <LogOut className="w-4 h-4" />
                セッションを解除して運営ログインへ進む
              </>
            )}
          </Button>
        </div>
      </div>
    );
  }

  // 4. 管理者認証確認済み
  return <>{children}</>;
}