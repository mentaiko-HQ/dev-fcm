/**
 * 【仮エントリー受付確認・PayPay送金案内メール送信 API Route】
 * POST /api/email/send-confirmation
 *
 * 役割:
 * - /entry ページからの仮エントリー送信を受け、Resend API 経由で確認メールを配信。
 *
 * フールプルーフ設計:
 * - to_email / email の両プロパティ名を許容。
 * - FROM_EMAIL / RESEND_FROM_EMAIL / RESEND_FROM_NAME の多層フォールバックで送信元を解決。
 * - メールアドレス形式、代表者名、選手リスト、合計金額の厳密なバリデーション。
 * - HTMLエスケープ処理により入力文字列によるレイアウト崩れ・インジェクションを防止。
 *
 * フェイルセーフ設計:
 * - RESEND_API_KEY 未設定時は isSimulation: true, success: false を返却し安全に縮退。
 * - Resend API のエラーレスポンスおよび通信例外を捕捉し、安全なJSONレスポンスを返却。
 */

import { NextRequest, NextResponse } from 'next/server';
import { Resend } from 'resend';

export const runtime = 'nodejs';

interface SendConfirmationRequestBody {
  to_email?: unknown;
  email?: unknown;
  representative_name?: unknown;
  player_names?: unknown;
  total_fee?: unknown;
}

interface SendConfirmationResponseBody {
  success: boolean;
  message: string;
  isSimulation: boolean;
  errorDetail?: string | null;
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

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export async function POST(
  request: NextRequest,
): Promise<NextResponse<SendConfirmationResponseBody | { detail: string }>> {
  let body: SendConfirmationRequestBody;

  try {
    body = (await request.json()) as SendConfirmationRequestBody;
  } catch {
    return NextResponse.json(
      { detail: 'リクエストJSONの解析に失敗しました。' },
      { status: 400 },
    );
  }

  const rawEmail =
    typeof body.to_email === 'string'
      ? body.to_email.trim()
      : typeof body.email === 'string'
        ? body.email.trim()
        : '';

  const representativeName =
    typeof body.representative_name === 'string'
      ? body.representative_name.trim()
      : '';

  const playerNames = Array.isArray(body.player_names)
    ? body.player_names
        .filter((item): item is string => typeof item === 'string')
        .map((name) => name.trim())
        .filter((name) => name.length > 0)
    : [];

  const totalFee =
    typeof body.total_fee === 'number' && Number.isFinite(body.total_fee)
      ? body.total_fee
      : Number(body.total_fee);

  if (!rawEmail || !rawEmail.includes('@') || !rawEmail.includes('.')) {
    return NextResponse.json(
      { detail: `無効なメールアドレスです: ${rawEmail}` },
      { status: 400 },
    );
  }

  if (!representativeName) {
    return NextResponse.json(
      { detail: '代表者氏名が入力されていません。' },
      { status: 400 },
    );
  }

  if (playerNames.length === 0) {
    return NextResponse.json(
      { detail: '登録選手リストが空です。' },
      { status: 400 },
    );
  }

  if (!Number.isFinite(totalFee) || totalFee < 0) {
    return NextResponse.json(
      { detail: '合計参加費が不正です。' },
      { status: 400 },
    );
  }

  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const fromEmail = resolveFromEmail();

  if (!apiKey || apiKey.startsWith('re_dummy')) {
    const errMsg =
      '環境変数 RESEND_API_KEY が未設定または無効なプレースホルダー値です。';
    console.error(`【設定不備】${errMsg}`);
    return NextResponse.json(
      {
        success: false,
        isSimulation: true,
        message: 'メール配信設定が未構成のため送信をスキップしました。',
        errorDetail: errMsg,
      },
      { status: 200 },
    );
  }

  const safeRepName = escapeHtml(representativeName);
  const playersListHtml = playerNames
    .map((name) => `<li style="padding: 2px 0;">${escapeHtml(name)} 様</li>`)
    .join('');

  const htmlContent = `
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
        .content { padding: 24px; line-height: 1.6; font-size: 14px; }
        .details { background: #f1f5f9; border-radius: 12px; padding: 16px; margin: 16px 0; font-size: 13px; }
        .details ul { margin: 8px 0 0 16px; padding: 0; }
        .payment-box { background: #fef3c7; border: 1px solid #fde68a; border-radius: 12px; padding: 16px; margin: 20px 0; }
        .payment-box h2 { margin: 0 0 8px 0; font-size: 14px; color: #92400e; font-weight: bold; }
        .fee { font-size: 20px; font-weight: 900; color: #dc2626; }
        .footer { border-top: 1px solid #e2e8f0; padding: 16px 24px; font-size: 11px; color: #64748b; text-align: center; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>第5回めんたいこ杯争奪弓道大会</h1>
          <p>仮エントリー受付のお知らせ</p>
        </div>
        <div class="content">
          <p><strong>${safeRepName} 様</strong></p>
          <p>大会への参加エントリー申し込みを受け付けました。<br>現在<strong>「仮エントリー」</strong>の状態となっております。以下の送金手順に従って参加費のお支払いをお願いいたします。</p>

          <div class="details">
            <p style="margin: 0; font-weight: bold; color: #334155;">【エントリー選手一覧（計 ${playerNames.length} 名）】</p>
            <ul>
              ${playersListHtml}
            </ul>
          </div>

          <div class="payment-box">
            <h2>■ 参加費送金のお願い</h2>
            <p style="margin: 0 0 8px 0;">お支払い合計金額: <span class="fee">${totalFee.toLocaleString('ja-JP')} 円</span>（1,500円 × ${playerNames.length}名）</p>
            <p style="margin: 0; font-size: 13px; color: #78350f;">
              送金先PayPayID: <strong>hayapaaaay</strong><br>
              メッセージ欄記入名: <strong>${safeRepName}</strong>
            </p>
            <p style="margin: 8px 0 0 0; font-size: 11px; color: #b45309;">
              ※送金時のメッセージ欄には必ず代表者氏名をご記入ください。送金確認後、正式エントリー受付QRコードを発行・送付いたします。
            </p>
          </div>
        </div>
        <div class="footer">
          <p>第5回めんたいこ杯争奪弓道大会 大会運営事務局</p>
        </div>
      </div>
    </body>
    </html>
  `;

  try {
    const resend = new Resend(apiKey);
    const { data, error } = await resend.emails.send({
      from: fromEmail,
      to: [rawEmail],
      subject: `【仮エントリー受付】第5回めんたいこ杯争奪弓道大会（代表者: ${representativeName} 様）`,
      html: htmlContent,
    });

    if (error) {
      console.error('【仮エントリーメール送信APIエラー】:', error);
      return NextResponse.json(
        {
          success: false,
          isSimulation: false,
          message: 'メール配信サーバー（Resend）での送信処理に失敗しました。',
          errorDetail: error.message || 'Resend API error',
        },
        { status: 200 },
      );
    }

    console.info(
      `【仮エントリーメール送信成功】ID: ${data?.id ?? 'unknown'} from: ${fromEmail} to: ${rawEmail}`,
    );

    return NextResponse.json(
      {
        success: true,
        isSimulation: false,
        message: '仮エントリー受付確認メールを送信しました。',
      },
      { status: 200 },
    );
  } catch (sendErr: unknown) {
    const errStr = sendErr instanceof Error ? sendErr.message : String(sendErr);
    console.error('【仮エントリーメール送信例外】:', errStr);
    return NextResponse.json(
      {
        success: false,
        isSimulation: false,
        message: 'メール配信サーバー（Resend）での送信処理に失敗しました。',
        errorDetail: errStr,
      },
      { status: 200 },
    );
  }
}
