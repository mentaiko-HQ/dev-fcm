/**
 * 【お問い合わせメール送信・自動受付確認メール配信 API Route】
 * POST /api/email/send-contact
 *
 * 役割:
 * - /contact ページからの問い合わせ送信を受け、Resend API 経由で以下2通を配信。
 *   1. 大会運営事務局（既定: mentaiko.trophy.hq@gmail.com）宛ての通知メール（Reply-To: 問い合わせ者）
 *   2. 問い合わせ者宛ての自動受付確認メール（内容控え、Reply-To: 事務局アドレス）
 *
 * フールプルーフ設計:
 * - 必須3項目（お名前・メールアドレス・お問い合わせ内容）の形式・文字数上限バリデーション。
 * - 軽量スパム対策（ハニーポット項目検知、フォーム表示からの最小経過時間3秒チェック）。
 * - HTMLエスケープ処理および改行の安全な <br> 変換により崩れ・インジェクションを防止。
 * - FROM_EMAIL / RESEND_FROM_EMAIL / RESEND_FROM_NAME の多層フォールバックで送信元を解決。
 *
 * フェイルセーフ設計:
 * - 1通目（事務局宛）と2通目（自動確認）の間に 600ms の間隔を設け、Resend レート制限超過を防止。
 * - 事務局宛送信が成功し自動確認メールのみ失敗した場合は、二重送信を防ぐため success: true / autoReplySent: false として応答。
 * - RESEND_API_KEY 未設定時は isSimulation: true, success: false を返却し安全に縮退。
 */

import { NextRequest, NextResponse } from 'next/server';
import { Resend } from 'resend';

export const runtime = 'nodejs';

const DEFAULT_CONTACT_TO_EMAIL = 'mentaiko.trophy.hq@gmail.com';
const MAX_NAME_LENGTH = 100;
const MAX_EMAIL_LENGTH = 254;
const MAX_MESSAGE_LENGTH = 2000;
const MIN_ELAPSED_MS = 3000;
const SECOND_MAIL_DELAY_MS = 600;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface SendContactRequestBody {
  name?: unknown;
  email?: unknown;
  message?: unknown;
  website?: unknown;
  elapsedMs?: unknown;
}

interface SendContactResponseBody {
  success: boolean;
  autoReplySent: boolean;
  message: string;
  isSimulation: boolean;
  errorDetail?: string | null;
  autoReplyErrorDetail?: string | null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveFromEmail(): string {
  const rawFromEmail = (process.env.FROM_EMAIL || '').trim();
  const rawResendFromEmail = (process.env.RESEND_FROM_EMAIL || '').trim();
  const rawResendFromName = (process.env.RESEND_FROM_NAME || '').trim();

  if (rawFromEmail) {
    return rawFromEmail;
  }
  if (rawResendFromEmail) {
    if (rawResendFromName) {
      return `${rawResendFromName} <${rawResendFromEmail}>`;
    }
    return rawResendFromEmail;
  }
  return '第5回めんたいこ杯運営事務局 <info@mentaikotrophy-hq.com>';
}

function resolveContactToEmail(): string {
  const envTo = (process.env.CONTACT_TO_EMAIL || '').trim();
  if (envTo && EMAIL_REGEX.test(envTo)) {
    return envTo;
  }
  return DEFAULT_CONTACT_TO_EMAIL;
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatMessageToHtml(input: string): string {
  return escapeHtml(input).replace(/\r\n|\r|\n/g, '<br>');
}

function formatJstTimestamp(date: Date): string {
  try {
    return new Intl.DateTimeFormat('ja-JP', {
      timeZone: 'Asia/Tokyo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export async function POST(
  request: NextRequest,
): Promise<NextResponse<SendContactResponseBody | { detail: string }>> {
  let body: SendContactRequestBody;

  try {
    body = (await request.json()) as SendContactRequestBody;
  } catch {
    return NextResponse.json(
      { detail: 'リクエストJSONの解析に失敗しました。' },
      { status: 400 },
    );
  }

  // スパム対策1: ハニーポット（不可視項目に値がある場合はメールを送信せず静かに成功応答）
  const honeypot =
    typeof body.website === 'string' ? body.website.trim() : '';
  if (honeypot.length > 0) {
    console.warn('【スパム検知】ハニーポット入力を検出したため送信をスキップしました。');
    return NextResponse.json(
      {
        success: true,
        autoReplySent: true,
        isSimulation: false,
        message: 'お問い合わせを受け付けました。',
      },
      { status: 200 },
    );
  }

  // スパム対策2: フォーム表示からの最小経過時間チェック
  const elapsedMs =
    typeof body.elapsedMs === 'number' && Number.isFinite(body.elapsedMs)
      ? body.elapsedMs
      : Number(body.elapsedMs);
  if (!Number.isFinite(elapsedMs) || elapsedMs < MIN_ELAPSED_MS) {
    return NextResponse.json(
      {
        detail:
          '送信操作が早すぎます。入力内容をご確認の上、数秒置いてから再度送信してください。',
      },
      { status: 400 },
    );
  }

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  const message = typeof body.message === 'string' ? body.message.trim() : '';

  if (!name) {
    return NextResponse.json(
      { detail: 'お名前を入力してください。' },
      { status: 400 },
    );
  }
  if (name.length > MAX_NAME_LENGTH) {
    return NextResponse.json(
      { detail: `お名前は ${MAX_NAME_LENGTH} 文字以内で入力してください。` },
      { status: 400 },
    );
  }

  if (!email || email.length > MAX_EMAIL_LENGTH || !EMAIL_REGEX.test(email)) {
    return NextResponse.json(
      { detail: '有効なメールアドレスを入力してください。' },
      { status: 400 },
    );
  }

  if (!message) {
    return NextResponse.json(
      { detail: 'お問い合わせ内容を入力してください。' },
      { status: 400 },
    );
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return NextResponse.json(
      {
        detail: `お問い合わせ内容は ${MAX_MESSAGE_LENGTH} 文字以内で入力してください。`,
      },
      { status: 400 },
    );
  }

  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const fromEmail = resolveFromEmail();
  const contactToEmail = resolveContactToEmail();

  if (!apiKey || apiKey.startsWith('re_dummy')) {
    const errMsg =
      '環境変数 RESEND_API_KEY が未設定または無効なプレースホルダー値です。';
    console.error(`【設定不備】${errMsg}`);
    return NextResponse.json(
      {
        success: false,
        autoReplySent: false,
        isSimulation: true,
        message: 'メール配信設定が未構成のため送信をスキップしました。',
        errorDetail: errMsg,
      },
      { status: 200 },
    );
  }

  const receivedAtText = formatJstTimestamp(new Date());
  const safeName = escapeHtml(name);
  const safeEmail = escapeHtml(email);
  const safeMessageHtml = formatMessageToHtml(message);
  const safeReceivedAt = escapeHtml(receivedAtText);
  const safeContactTo = escapeHtml(contactToEmail);

  // 1通目: 運営事務局宛て通知メール
  const adminHtmlContent = `
    <!DOCTYPE html>
    <html lang="ja">
    <head>
      <meta charset="UTF-8">
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b; background-color: #f8fafc; margin: 0; padding: 24px; }
        .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); }
        .header { background: #0f172a; color: #ffffff; padding: 24px; text-align: center; }
        .header h1 { margin: 0; font-size: 18px; font-weight: 800; }
        .header p { margin: 6px 0 0 0; color: #f59e0b; font-size: 13px; font-weight: bold; }
        .content { padding: 24px; line-height: 1.6; font-size: 14px; }
        .details { background: #f1f5f9; border-radius: 12px; padding: 16px; margin: 16px 0; font-size: 13px; }
        .details table { width: 100%; border-collapse: collapse; }
        .details td { padding: 6px 0; vertical-align: top; }
        .details td:first-child { color: #64748b; font-weight: bold; width: 130px; }
        .message-box { background: #ffffff; border: 1px solid #cbd5e1; border-radius: 10px; padding: 16px; margin-top: 12px; font-size: 14px; line-height: 1.75; color: #0f172a; word-break: break-word; }
        .note { font-size: 12px; color: #475569; margin-top: 16px; }
        .footer { border-top: 1px solid #e2e8f0; padding: 14px 24px; font-size: 11px; color: #64748b; text-align: center; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>第5回めんたいこ杯争奪弓道大会</h1>
          <p>Webフォームより新規お問い合わせを受信しました</p>
        </div>
        <div class="content">
          <div class="details">
            <table>
              <tr><td>受付日時</td><td>${safeReceivedAt} (JST)</td></tr>
              <tr><td>お名前</td><td><strong>${safeName} 様</strong></td></tr>
              <tr><td>メールアドレス</td><td><strong>${safeEmail}</strong></td></tr>
            </table>
          </div>

          <p style="margin: 16px 0 6px 0; font-weight: bold; font-size: 13px; color: #334155;">【お問い合わせ内容】</p>
          <div class="message-box">${safeMessageHtml}</div>

          <p class="note">
            ※このメールの「返信」を実行すると、問い合わせ者（${safeEmail}）へ直接返信できます。
          </p>
        </div>
        <div class="footer">
          <p>第5回めんたいこ杯争奪弓道大会 Webお問い合わせシステム</p>
        </div>
      </div>
    </body>
    </html>
  `;

  const adminTextContent = [
    '第5回めんたいこ杯争奪弓道大会 Webフォームより新規お問い合わせを受信しました。',
    '',
    `■ 受付日時: ${receivedAtText} (JST)`,
    `■ お名前: ${name} 様`,
    `■ メールアドレス: ${email}`,
    '',
    '■ お問い合わせ内容:',
    message,
    '',
    `※このメールにそのまま返信すると ${email} へ直接返信できます。`,
  ].join('\n');

  // 2通目: 問い合わせ者宛て自動受付確認メール（控え）
  const autoReplyHtmlContent = `
    <!DOCTYPE html>
    <html lang="ja">
    <head>
      <meta charset="UTF-8">
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b; background-color: #f8fafc; margin: 0; padding: 24px; }
        .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); }
        .header { background: #0f172a; color: #ffffff; padding: 24px; text-align: center; }
        .header h1 { margin: 0; font-size: 20px; font-weight: 800; }
        .header p { margin: 6px 0 0 0; color: #f59e0b; font-size: 13px; font-weight: bold; }
        .content { padding: 24px; line-height: 1.65; font-size: 14px; }
        .details { background: #f1f5f9; border-radius: 12px; padding: 16px; margin: 16px 0; font-size: 13px; }
        .details table { width: 100%; border-collapse: collapse; }
        .details td { padding: 5px 0; vertical-align: top; }
        .details td:first-child { color: #64748b; font-weight: bold; width: 120px; }
        .message-box { background: #ffffff; border: 1px solid #cbd5e1; border-radius: 10px; padding: 14px; margin-top: 8px; font-size: 13px; line-height: 1.75; color: #0f172a; word-break: break-word; }
        .footer { border-top: 1px solid #e2e8f0; padding: 16px 24px; font-size: 11px; color: #64748b; text-align: center; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>第5回めんたいこ杯争奪弓道大会</h1>
          <p>お問い合わせ受付のお知らせ（自動返信）</p>
        </div>
        <div class="content">
          <p><strong>${safeName} 様</strong></p>
          <p>お問い合わせいただきありがとうございます。<br>以下の内容でお問い合わせを受け付けました。内容を確認の上、大会運営事務局より折り返しご連絡いたします。</p>

          <div class="details">
            <table>
              <tr><td>受付日時</td><td>${safeReceivedAt} (JST)</td></tr>
              <tr><td>お名前</td><td>${safeName} 様</td></tr>
              <tr><td>メールアドレス</td><td>${safeEmail}</td></tr>
            </table>
            <p style="margin: 12px 0 4px 0; font-weight: bold; color: #475569;">【お問い合わせ内容】</p>
            <div class="message-box">${safeMessageHtml}</div>
          </div>

          <p style="font-size: 12px; color: #475569;">
            ※本メールはシステムからの自動返信です。追加のご連絡がある場合は、このメールへご返信いただくか、事務局メールアドレス（${safeContactTo}）までご連絡ください。<br>
            ※お心当たりのない場合は、お手数ですが本メールを破棄していただきますようお願いいたします。
          </p>
        </div>
        <div class="footer">
          <p>第5回めんたいこ杯争奪弓道大会 大会運営事務局</p>
        </div>
      </div>
    </body>
    </html>
  `;

  const autoReplyTextContent = [
    `${name} 様`,
    '',
    '第5回めんたいこ杯争奪弓道大会へお問い合わせいただきありがとうございます。',
    '以下の内容でお問い合わせを受け付けました。内容を確認の上、運営事務局よりご連絡いたします。',
    '',
    `■ 受付日時: ${receivedAtText} (JST)`,
    `■ お名前: ${name} 様`,
    `■ メールアドレス: ${email}`,
    '',
    '■ お問い合わせ内容:',
    message,
    '',
    `※追加のご連絡は、このメールへの返信または事務局（${contactToEmail}）までお願いいたします。`,
    '',
    '第5回めんたいこ杯争奪弓道大会 大会運営事務局',
  ].join('\n');

  const resend = new Resend(apiKey);

  // 1. 運営事務局宛てメール送信
  try {
    const { data, error } = await resend.emails.send({
      from: fromEmail,
      to: [contactToEmail],
      replyTo: email,
      subject: `【お問い合わせ】第5回めんたいこ杯（${name} 様より）`,
      html: adminHtmlContent,
      text: adminTextContent,
    });

    if (error) {
      console.error('【お問い合わせ事務局通知APIエラー】:', error);
      return NextResponse.json(
        {
          success: false,
          autoReplySent: false,
          isSimulation: false,
          message: 'お問い合わせの送信に失敗しました。',
          errorDetail: error.message || 'Resend API error',
        },
        { status: 200 },
      );
    }

    console.info(
      `【お問い合わせ事務局通知成功】ID: ${data?.id ?? 'unknown'} to: ${contactToEmail} replyTo: ${email}`,
    );
  } catch (sendErr: unknown) {
    const errStr = sendErr instanceof Error ? sendErr.message : String(sendErr);
    console.error('【お問い合わせ事務局通知例外】:', errStr);
    return NextResponse.json(
      {
        success: false,
        autoReplySent: false,
        isSimulation: false,
        message: 'メール配信サーバーとの通信に失敗しました。',
        errorDetail: errStr,
      },
      { status: 200 },
    );
  }

  // Resend API 秒間送信制限（2req/sec）回避のためインターバルを確保
  await delay(SECOND_MAIL_DELAY_MS);

  // 2. 問い合わせ者宛て自動受付確認メール送信（失敗しても事務局受付は成功扱い）
  let autoReplySent = false;
  let autoReplyErrorDetail: string | null = null;

  try {
    const { data, error } = await resend.emails.send({
      from: fromEmail,
      to: [email],
      replyTo: contactToEmail,
      subject: '【お問い合わせ受付】第5回めんたいこ杯争奪弓道大会',
      html: autoReplyHtmlContent,
      text: autoReplyTextContent,
    });

    if (error) {
      autoReplyErrorDetail = error.message || 'Resend auto-reply error';
      console.warn('【お問い合わせ自動返信API警告】:', error);
    } else {
      autoReplySent = true;
      console.info(
        `【お問い合わせ自動返信成功】ID: ${data?.id ?? 'unknown'} to: ${email}`,
      );
    }
  } catch (replyErr: unknown) {
    autoReplyErrorDetail =
      replyErr instanceof Error ? replyErr.message : String(replyErr);
    console.warn('【お問い合わせ自動返信例外】:', autoReplyErrorDetail);
  }

  return NextResponse.json(
    {
      success: true,
      autoReplySent,
      isSimulation: false,
      message: autoReplySent
        ? 'お問い合わせを受け付けました。ご入力のメールアドレス宛に受付確認メールをお送りしました。'
        : 'お問い合わせを受け付けました（受付確認メールの自動送信のみ失敗しました）。',
      autoReplyErrorDetail,
    },
    { status: 200 },
  );
}
