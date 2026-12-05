/**
 * 【大会お問い合わせフォームページ】
 * /contact パスに対応するページコンポーネント。
 *
 * 役割:
 * - 基本3項目（お名前・メールアドレス・お問い合わせ内容）を入力し、
 *   Next.js API Route（/api/email/send-contact）経由で運営事務局宛通知メールおよび
 *   問い合わせ者宛の自動受付確認メールを送信する。
 *
 * フールプルーフ設計:
 * - 必須項目・メール形式・文字数上限（名前100文字・メール254文字・内容2,000文字）の事前検証。
 * - 軽量スパム対策（不可視ハニーポット項目 + フォーム表示から3秒未満の送信抑止）。
 * - 送信処理中（isSubmitting）の二重送信防止。
 *
 * フェイルセーフ設計:
 * - AbortController による 15秒タイムアウト制御。
 * - 通信障害・タイムアウト・サーバーエラー時は入力内容を消去せず保持し、
 *   事務局メールアドレス（mentaiko.trophy.hq@gmail.com）への直接連絡案内を表示。
 * - 事務局宛通知が成功し自動確認メールのみ失敗した場合は、二重送信防止のため完了画面へ遷移し注意を表示。
 */

'use client';

import React, { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import {
  ArrowLeft,
  Mail,
  Send,
  CheckCircle2,
  AlertCircle,
  Loader2,
  User,
  MessageSquare,
  FileText,
} from 'lucide-react';

const API_TIMEOUT_MS = 15000;
const MIN_ELAPSED_MS = 3000;
const MAX_NAME_LENGTH = 100;
const MAX_EMAIL_LENGTH = 254;
const MAX_MESSAGE_LENGTH = 2000;
const FALLBACK_CONTACT_EMAIL = 'mentaiko.trophy.hq@gmail.com';
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface SubmittedContactData {
  name: string;
  email: string;
  message: string;
}

interface SendContactApiResponse {
  success?: boolean;
  autoReplySent?: boolean;
  message?: string;
  errorDetail?: string | null;
  detail?: string;
}

export default function ContactPage() {
  const router = useRouter();
  const openedAtRef = useRef<number>(0);

  useEffect(() => {
    openedAtRef.current = Date.now();
  }, []);

  const [name, setName] = useState<string>('');
  const [email, setEmail] = useState<string>('');
  const [message, setMessage] = useState<string>('');
  // スパム対策用ハニーポット（通常ユーザーには非表示）
  const [website, setWebsite] = useState<string>('');

  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [isSuccess, setIsSuccess] = useState<boolean>(false);
  const [autoReplySent, setAutoReplySent] = useState<boolean>(true);
  const [submittedData, setSubmittedData] =
    useState<SubmittedContactData | null>(null);
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [showDirectEmailFallback, setShowDirectEmailFallback] =
    useState<boolean>(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;

    const trimmedName = name.trim();
    const trimmedEmail = email.trim();
    const trimmedMessage = message.trim();

    if (!trimmedName) {
      setErrorMessage('お名前を入力してください。');
      setShowDirectEmailFallback(false);
      return;
    }
    if (trimmedName.length > MAX_NAME_LENGTH) {
      setErrorMessage(`お名前は ${MAX_NAME_LENGTH} 文字以内で入力してください。`);
      setShowDirectEmailFallback(false);
      return;
    }

    if (
      !trimmedEmail ||
      trimmedEmail.length > MAX_EMAIL_LENGTH ||
      !EMAIL_REGEX.test(trimmedEmail)
    ) {
      setErrorMessage('有効なメールアドレスを入力してください。');
      setShowDirectEmailFallback(false);
      return;
    }

    if (!trimmedMessage) {
      setErrorMessage('お問い合わせ内容を入力してください。');
      setShowDirectEmailFallback(false);
      return;
    }
    if (trimmedMessage.length > MAX_MESSAGE_LENGTH) {
      setErrorMessage(
        `お問い合わせ内容は ${MAX_MESSAGE_LENGTH} 文字以内で入力してください。`,
      );
      setShowDirectEmailFallback(false);
      return;
    }

    const elapsedMs =
      openedAtRef.current > 0 ? Date.now() - openedAtRef.current : 0;
    if (elapsedMs < MIN_ELAPSED_MS) {
      setErrorMessage(
        '送信操作が早すぎます。入力内容をご確認の上、数秒置いてから再度送信してください。',
      );
      setShowDirectEmailFallback(false);
      return;
    }

    setIsSubmitting(true);
    setErrorMessage('');
    setShowDirectEmailFallback(false);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), API_TIMEOUT_MS);

    try {
      const response = await fetch('/api/email/send-contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          name: trimmedName,
          email: trimmedEmail,
          message: trimmedMessage,
          website,
          elapsedMs,
        }),
      });

      clearTimeout(timeoutId);

      let result: SendContactApiResponse = {};
      try {
        result = (await response.json()) as SendContactApiResponse;
      } catch {
        // JSON解析不能時はステータスコードでフォールバック処理
      }

      if (!response.ok) {
        const detail =
          result.detail ||
          `メール送信サーバーエラーが発生しました（HTTP ${response.status}）。`;
        setErrorMessage(detail);
        setShowDirectEmailFallback(response.status >= 500 || response.status === 404);
        return;
      }

      if (!result.success) {
        setErrorMessage(
          result.message || 'お問い合わせメールの送信に失敗しました。',
        );
        setShowDirectEmailFallback(true);
        return;
      }

      setSubmittedData({
        name: trimmedName,
        email: trimmedEmail,
        message: trimmedMessage,
      });
      setAutoReplySent(Boolean(result.autoReplySent));
      setIsSuccess(true);
    } catch (err: unknown) {
      clearTimeout(timeoutId);
      console.error('【お問い合わせ送信通信例外】:', err);
      const isTimeout = err instanceof Error && err.name === 'AbortError';
      setErrorMessage(
        isTimeout
          ? '通信がタイムアウトしました（15秒超過）。入力内容は保持されています。'
          : 'サーバーとの通信に失敗しました。入力内容は保持されています。',
      );
      setShowDirectEmailFallback(true);
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isSuccess && submittedData) {
    return (
      <main className="min-h-screen bg-slate-100 p-4 md:p-8 flex flex-col items-center justify-center">
        <div className="w-full max-w-lg bg-white border border-slate-200 rounded-lg shadow-lg p-6 md:p-8 space-y-6">
          <div className="w-14 h-14 bg-emerald-100 text-emerald-700 rounded-full flex items-center justify-center mx-auto">
            <CheckCircle2 className="w-9 h-9" />
          </div>

          <div className="text-center space-y-1">
            <h1 className="text-xl font-black text-slate-900">
              お問い合わせを受け付けました
            </h1>
            <p className="text-xs text-slate-500">
              第5回めんたいこ杯争奪弓道大会 運営事務局
            </p>
          </div>

          <div
            className={`p-4 rounded-lg text-xs space-y-1.5 leading-relaxed border ${
              autoReplySent
                ? 'bg-blue-50 border-blue-200 text-blue-950'
                : 'bg-amber-50 border-amber-200 text-amber-950'
            }`}
          >
            <p className="font-bold flex items-center gap-1.5">
              <Mail className="w-4 h-4 shrink-0" />
              {autoReplySent
                ? '受付確認メール（控え）を送信しました'
                : 'お問い合わせは受付完了しています（控えメール未達）'}
            </p>
            {autoReplySent ? (
              <p>
                ご入力いただいたメールアドレス（
                <strong className="font-mono text-slate-900">
                  {submittedData.email}
                </strong>
                ）宛てに受付確認メールをお送りしました。内容を確認の上、事務局より折り返しご連絡いたします。
              </p>
            ) : (
              <p>
                事務局へのお問い合わせ送信は正常に完了していますが、控えメールの自動返信に失敗しました。再送信は不要です。数日経過しても返信がない場合は、
                <strong className="font-mono">{FALLBACK_CONTACT_EMAIL}</strong>{' '}
                まで直接ご連絡ください。
              </p>
            )}
          </div>

          <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg space-y-2.5 text-xs">
            <p className="font-bold text-slate-700 border-b border-slate-200 pb-1.5">
              送信内容の控え
            </p>
            <div className="space-y-1">
              <span className="text-[11px] text-slate-500 block">お名前</span>
              <p className="font-bold text-slate-900">{submittedData.name} 様</p>
            </div>
            <div className="space-y-1">
              <span className="text-[11px] text-slate-500 block">
                メールアドレス
              </span>
              <p className="font-mono text-slate-800">{submittedData.email}</p>
            </div>
            <div className="space-y-1">
              <span className="text-[11px] text-slate-500 block">
                お問い合わせ内容
              </span>
              <p className="whitespace-pre-wrap wrap-break-word bg-white border border-slate-200 rounded p-3 text-slate-800 leading-relaxed max-h-48 overflow-y-auto">
                {submittedData.message}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <Button
              type="button"
              variant="outline"
              onClick={() => router.push('/guidelines')}
              className="w-full text-xs font-bold border-slate-300 h-11"
            >
              <FileText className="w-3.5 h-3.5 mr-1.5" />
              大会要項を見る
            </Button>
            <Button
              type="button"
              onClick={() => router.push('/')}
              className="w-full bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs h-11"
            >
              大会ポータルトップへ戻る
            </Button>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-slate-100 p-4 md:p-8 flex flex-col items-center justify-start">
      <div className="w-full max-w-2xl bg-white border border-slate-200 rounded-lg shadow-sm p-6 md:p-8 space-y-6">
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 pb-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold bg-slate-900 text-white px-2.5 py-0.5 rounded inline-flex items-center gap-1">
                <Mail className="w-3.5 h-3.5 text-amber-400" /> お問い合わせ
              </span>
            </div>
            <h1 className="text-xl font-black text-slate-900 pt-1">
              第5回めんたいこ杯争奪弓道大会 お問い合わせフォーム
            </h1>
            <p className="text-xs text-slate-500 leading-relaxed">
              大会要項・エントリー・入金確認・当日の運営等に関するご質問はこちらからお送りください。送信後、ご入力のメールアドレス宛に受付確認メールが自動送信されます。
            </p>
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => router.push('/')}
            className="text-xs font-semibold shrink-0"
          >
            <ArrowLeft className="w-3.5 h-3.5 mr-1" /> トップへ戻る
          </Button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-5 text-xs" noValidate>
          {/* 軽量スパム対策: ハニーポット項目（人間には不可視・キーボードフォーカス不可） */}
          <div
            aria-hidden="true"
            style={{
              position: 'absolute',
              left: '-9999px',
              width: '1px',
              height: '1px',
              overflow: 'hidden',
            }}
          >
            <label htmlFor="contact-website">Website</label>
            <input
              id="contact-website"
              type="text"
              name="website"
              tabIndex={-1}
              autoComplete="off"
              value={website}
              onChange={(e) => setWebsite(e.target.value)}
            />
          </div>

          {/* 1. お名前 */}
          <div>
            <label
              htmlFor="contact-name"
              className="flex items-center gap-1 font-bold text-slate-700 mb-1.5"
            >
              <User className="w-3.5 h-3.5 text-slate-500" />
              お名前 <span className="text-red-600">*</span>
            </label>
            <input
              id="contact-name"
              type="text"
              required
              maxLength={MAX_NAME_LENGTH}
              placeholder="例: 明太太郎"
              value={name}
              disabled={isSubmitting}
              onChange={(e) => {
                setName(e.target.value);
                if (errorMessage) setErrorMessage('');
              }}
              className="w-full p-2.5 text-sm border border-slate-300 rounded-md bg-white focus:ring-2 focus:ring-slate-900 focus:outline-none font-bold text-slate-900 disabled:bg-slate-50"
            />
          </div>

          {/* 2. メールアドレス */}
          <div>
            <label
              htmlFor="contact-email"
              className="flex items-center gap-1 font-bold text-slate-700 mb-1.5"
            >
              <Mail className="w-3.5 h-3.5 text-slate-500" />
              メールアドレス <span className="text-red-600">*</span>
            </label>
            <input
              id="contact-email"
              type="email"
              required
              maxLength={MAX_EMAIL_LENGTH}
              placeholder="example@domain.com"
              value={email}
              disabled={isSubmitting}
              onChange={(e) => {
                setEmail(e.target.value);
                if (errorMessage) setErrorMessage('');
              }}
              className="w-full p-2.5 text-sm border border-slate-300 rounded-md bg-white focus:ring-2 focus:ring-slate-900 focus:outline-none text-slate-900 font-mono disabled:bg-slate-50"
            />
            <p className="text-[11px] text-slate-500 mt-1">
              ※事務局からのご返信および自動受付確認メールの送信先となります。お間違いのないようご入力ください。
            </p>
          </div>

          {/* 3. お問い合わせ内容 */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label
                htmlFor="contact-message"
                className="flex items-center gap-1 font-bold text-slate-700"
              >
                <MessageSquare className="w-3.5 h-3.5 text-slate-500" />
                お問い合わせ内容 <span className="text-red-600">*</span>
              </label>
              <span
                className={`text-[11px] font-mono ${
                  message.length > MAX_MESSAGE_LENGTH
                    ? 'text-red-600 font-bold'
                    : 'text-slate-400'
                }`}
              >
                {message.length} / {MAX_MESSAGE_LENGTH} 文字
              </span>
            </div>
            <textarea
              id="contact-message"
              required
              rows={6}
              maxLength={MAX_MESSAGE_LENGTH}
              placeholder="お問い合わせ内容をご記入ください。"
              value={message}
              disabled={isSubmitting}
              onChange={(e) => {
                setMessage(e.target.value);
                if (errorMessage) setErrorMessage('');
              }}
              className="w-full p-3 text-sm border border-slate-300 rounded-md bg-white focus:ring-2 focus:ring-slate-900 focus:outline-none text-slate-900 leading-relaxed disabled:bg-slate-50"
            />
          </div>

          {/* エラー表示および失敗時フォールバック案内 */}
          {errorMessage && (
            <div className="p-4 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800 space-y-2">
              <div className="font-bold flex items-start gap-1.5">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
                <span>{errorMessage}</span>
              </div>

              {showDirectEmailFallback && (
                <div className="bg-white border border-red-200 rounded p-3 text-slate-700 space-y-1 leading-relaxed">
                  <p className="font-bold text-slate-900">
                    送信がうまくいかない場合のお問い合わせ先
                  </p>
                  <p>
                    お手数ですが、以下の運営事務局メールアドレスまで直接メールをお送りください。
                  </p>
                  <p className="font-mono font-bold text-slate-900 pt-0.5">
                    <a
                      href={`mailto:${FALLBACK_CONTACT_EMAIL}?subject=${encodeURIComponent('【お問い合わせ】第5回めんたいこ杯争奪弓道大会')}`}
                      className="text-blue-700 hover:underline select-all"
                    >
                      {FALLBACK_CONTACT_EMAIL}
                    </a>
                  </p>
                </div>
              )}
            </div>
          )}

          <Button
            type="submit"
            disabled={isSubmitting}
            className="w-full h-12 bg-slate-900 hover:bg-slate-800 text-white font-black text-sm shadow-sm disabled:opacity-40 transition-all"
          >
            {isSubmitting ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin mr-2" />
                送信処理中...
              </>
            ) : (
              <>
                <Send className="w-4 h-4 mr-2 text-amber-400" />
                この内容でお問い合わせを送信する
              </>
            )}
          </Button>
        </form>
      </div>
    </main>
  );
}
