/**
 * 【選手情報一体型QRカード添付メール送信 API Route】
 * POST /api/email/send-qr-single
 *
 * 役割:
 * - 管理画面（/admin/check および QrSendTab）からの要求を受け、
 *   一体型QRカード画像を CID (Content-ID) インライン添付して Resend 経由でメール送信。
 *
 * 競技構造仕様との整合:
 * - stand1Group / stand2Group には「立番号（5名単位）」が渡されるため、
 *   calculateGroupFromStand() で「組番号（2立＝10名単位）」を算出し、
 *   添付QRカード画像（qrCardGenerator.ts）と完全一致する「第○組 / 第○立 - 射位」表記で本文を出力。
 * - ステージ呼称を「第1ステージ (午前・一手)」「第2・3ステージ (午後)」に統一。
 *
 * フールプルーフ設計:
 * - 立ち順（第1ステージ・第2/3ステージの立番号および射位）が未設定（null/undefined/範囲外）の送信要求を 400 エラーで遮断。
 * - メールアドレスおよび必須フィールドの検証。
 * - HTMLエスケープ処理により入力値による崩れを防止。
 * - Resend Node.js SDK の contentId 指定により HTML 内の cid:qrcard_image と完全バインド。
 *
 * フェイルセーフ設計:
 * - フロントエンドで合成された qrCardBase64 が未添付またはデコード失敗した場合、
 *   qrcode パッケージで PNG 画像をサーバー側フォールバック生成して送信を継続。
 * - RESEND_API_KEY 未設定時は isSimulation: true, success: false を返却して安全に縮退。
 */

import { NextRequest, NextResponse } from 'next/server';
import { Resend } from 'resend';
import QRCode from 'qrcode';
import { calculateGroupFromStand } from '@/types';

export const runtime = 'nodejs';

interface SendQrSingleRequestBody {
  tournamentTitle?: unknown;
  participantId?: unknown;
  bibNumber?: unknown;
  name?: unknown;
  nameKana?: unknown;
  email?: unknown;
  organization?: unknown;
  shosa?: unknown;
  rankTitle?: unknown;
  stand1Group?: unknown;
  stand1Order?: unknown;
  stand2Group?: unknown;
  stand2Order?: unknown;
  checkinPayload?: unknown;
  qrCardBase64?: unknown;
}

interface SingleSendApiResponseBody {
  participantId: string;
  bibNumber: number;
  name: string;
  email: string;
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

function parseNullableNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') {
    return null;
  }
  const num = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(num) ? Math.floor(num) : null;
}

function getStandOrderLabel(order: number | null): string {
  if (order === null) {
    return '未確定';
  }
  const mapping: Record<number, string> = {
    1: '大前 (1番)',
    2: '二的 (2番)',
    3: '中 (3番)',
    4: '落前 (4番)',
    5: '落 (5番)',
  };
  return mapping[order] ?? `${order}番`;
}

/**
 * 立番号（standNumber）と射位（standOrder）から、
 * QRカード画像と完全一致する「第○組 / 第○立 - 射位」文字列を生成する。
 */
function formatStageAssignmentText(
  standNumber: number,
  standOrder: number,
): string {
  const groupNumber = calculateGroupFromStand(standNumber);
  const orderLabel = getStandOrderLabel(standOrder);
  return `第 ${groupNumber} 組 / 第 ${standNumber} 立 - ${orderLabel}`;
}

async function resolveQrImageBuffer(
  qrCardBase64: string | null,
  checkinPayload: string,
): Promise<Buffer> {
  if (qrCardBase64 && qrCardBase64.trim().length > 0) {
    try {
      const base64Data = qrCardBase64.includes('base64,')
        ? qrCardBase64.split('base64,')[1]
        : qrCardBase64;
      const decoded = Buffer.from(base64Data, 'base64');
      if (decoded.length > 0) {
        return decoded;
      }
    } catch (decodeErr: unknown) {
      console.warn(
        '【Base64デコード警告】サーバー側QRフォールバック生成を実行します:',
        decodeErr,
      );
    }
  }

  return QRCode.toBuffer(checkinPayload, {
    type: 'png',
    errorCorrectionLevel: 'M',
    width: 320,
    margin: 2,
    color: {
      dark: '#0F172A',
      light: '#FFFFFF',
    },
  });
}

export async function POST(
  request: NextRequest,
): Promise<NextResponse<SingleSendApiResponseBody | { detail: string }>> {
  let body: SendQrSingleRequestBody;

  try {
    body = (await request.json()) as SendQrSingleRequestBody;
  } catch {
    return NextResponse.json(
      { detail: 'リクエストJSONの解析に失敗しました。' },
      { status: 400 },
    );
  }

  const tournamentTitle =
    typeof body.tournamentTitle === 'string' && body.tournamentTitle.trim()
      ? body.tournamentTitle.trim()
      : '第5回めんたいこ杯争奪弓道大会';
  const participantId =
    typeof body.participantId === 'string' ? body.participantId.trim() : '';
  const bibNumber = parseNullableNumber(body.bibNumber);
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  const organization =
    typeof body.organization === 'string' && body.organization.trim()
      ? body.organization.trim()
      : '無所属';
  const stand1Number = parseNullableNumber(body.stand1Group);
  const stand1Order = parseNullableNumber(body.stand1Order);
  const stand2Number = parseNullableNumber(body.stand2Group);
  const stand2Order = parseNullableNumber(body.stand2Order);
  const checkinPayload =
    typeof body.checkinPayload === 'string' ? body.checkinPayload.trim() : '';
  const qrCardBase64 =
    typeof body.qrCardBase64 === 'string' ? body.qrCardBase64 : null;

  if (!participantId || !name || bibNumber === null || bibNumber < 1) {
    return NextResponse.json(
      {
        detail: '必須項目（選手ID・ゼッケン番号・選手氏名）が不足しています。',
      },
      { status: 400 },
    );
  }

  if (!checkinPayload) {
    return NextResponse.json(
      { detail: 'QRコード用ペイロード（checkinPayload）が不足しています。' },
      { status: 400 },
    );
  }

  if (
    stand1Number === null ||
    stand1Number < 1 ||
    stand1Order === null ||
    stand1Order < 1 ||
    stand1Order > 5 ||
    stand2Number === null ||
    stand2Number < 1 ||
    stand2Order === null ||
    stand2Order < 1 ||
    stand2Order > 5
  ) {
    return NextResponse.json(
      {
        detail:
          '立ち順（第1ステージ・第2/3ステージの立番号および射位）が未設定または不正です。立ち順確定後に送信してください。',
      },
      { status: 400 },
    );
  }

  if (!email || !email.includes('@') || !email.includes('.')) {
    return NextResponse.json(
      { detail: `無効なメールアドレスです: ${email}` },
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
        participantId,
        bibNumber,
        name,
        email,
        success: false,
        isSimulation: true,
        message: 'メール配信設定が未構成のため送信をスキップしました。',
        errorDetail: errMsg,
      },
      { status: 200 },
    );
  }

  let qrImageBuffer: Buffer;
  try {
    qrImageBuffer = await resolveQrImageBuffer(qrCardBase64, checkinPayload);
  } catch (imgErr: unknown) {
    const errStr = imgErr instanceof Error ? imgErr.message : String(imgErr);
    console.error('【QR画像生成例外】:', errStr);
    return NextResponse.json(
      {
        participantId,
        bibNumber,
        name,
        email,
        success: false,
        isSimulation: false,
        message: 'QRカード画像の生成に失敗しました。',
        errorDetail: errStr,
      },
      { status: 200 },
    );
  }

  const cidKey = 'qrcard_image';
  const filename = `qrcard_bib_${bibNumber}_${name}.png`;

  const stage1DisplayText = formatStageAssignmentText(
    stand1Number,
    stand1Order,
  );
  const stage2DisplayText = formatStageAssignmentText(
    stand2Number,
    stand2Order,
  );

  const safeTitle = escapeHtml(tournamentTitle);
  const safeName = escapeHtml(name);
  const safeOrg = escapeHtml(organization);
  const safeStage1Text = escapeHtml(stage1DisplayText);
  const safeStage2Text = escapeHtml(stage2DisplayText);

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
        .details table { width: 100%; border-collapse: collapse; }
        .details td { padding: 6px 0; vertical-align: top; }
        .details td:first-child { color: #64748b; font-weight: bold; width: 175px; }
        .card-preview { text-align: center; margin: 24px 0; }
        .card-img { max-width: 320px; width: 100%; height: auto; border-radius: 12px; border: 1px solid #cbd5e1; box-shadow: 0 4px 12px rgba(0,0,0,0.1); display: inline-block; }
        .footer { border-top: 1px solid #e2e8f0; padding: 16px 24px; font-size: 11px; color: #64748b; text-align: center; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>${safeTitle}</h1>
          <p>参加受付用 QRコード発行のお知らせ</p>
        </div>
        <div class="content">
          <p><strong>${safeName} 様</strong></p>
          <p>参加費の受領および立ち順の編成が完了いたしました。<br>当日の参加受付に使用する<strong>選手情報一体型QRコードカード</strong>を発行いたしましたので送付いたします。</p>

          <div class="details">
            <table>
              <tr><td>選手氏名</td><td><strong>${safeName} 様</strong></td></tr>
              <tr><td>ゼッケン番号</td><td><strong>No. ${bibNumber}</strong></td></tr>
              <tr><td>所属団体</td><td>${safeOrg}</td></tr>
              <tr><td>第1ステージ (午前・一手)</td><td><strong>${safeStage1Text}</strong></td></tr>
              <tr><td>第2・3ステージ (午後)</td><td><strong>${safeStage2Text}</strong></td></tr>
            </table>
          </div>

          <div class="card-preview">
            <p style="font-size: 12px; color: #475569; font-weight: bold; margin-bottom: 8px;">【当日提示用 QRコードカード】</p>
            <img src="cid:${cidKey}" alt="${safeName} 選手 QRカード" class="card-img" />
          </div>

          <p style="font-size: 12px; color: #334155; line-height: 1.6;">
            ※大会当日は弓道場入場受付にて、スマートフォン画面で上記QRコードカードをご提示いただくか、画像を印刷してご持参ください。<br>
            ※取り違え防止のため、画像内に選手氏名および組・立・射位が表示されています。
          </p>
        </div>
        <div class="footer">
          <p>${safeTitle} 大会運営事務局</p>
        </div>
      </div>
    </body>
    </html>
  `;

  const textContent = [
    `${tournamentTitle} 参加受付用 QRコード発行のお知らせ`,
    '',
    `${name} 様`,
    '',
    '参加費の受領および立ち順の編成が完了いたしました。',
    '当日の参加受付に使用する選手情報一体型QRコードカードを発行いたしましたので送付いたします。',
    '',
    `■ 選手氏名: ${name} 様`,
    `■ ゼッケン番号: No. ${bibNumber}`,
    `■ 所属団体: ${organization}`,
    `■ 第1ステージ (午前・一手): ${stage1DisplayText}`,
    `■ 第2・3ステージ (午後): ${stage2DisplayText}`,
    '',
    '※大会当日は弓道場入場受付にて、添付のQRコードカードをスマートフォン画面でご提示いただくか、印刷してご持参ください。',
    '',
    `${tournamentTitle} 大会運営事務局`,
  ].join('\n');

  try {
    const resend = new Resend(apiKey);
    const { data, error } = await resend.emails.send({
      from: fromEmail,
      to: [email],
      subject: `【受付QRコード】${tournamentTitle}（No.${bibNumber} ${name} 様）`,
      html: htmlContent,
      text: textContent,
      attachments: [
        {
          filename,
          content: qrImageBuffer,
          contentType: 'image/png',
          contentId: cidKey,
        },
      ],
    });

    if (error) {
      console.error('【QRメール送信APIエラー】:', error);
      return NextResponse.json(
        {
          participantId,
          bibNumber,
          name,
          email,
          success: false,
          isSimulation: false,
          message: 'メール配信サーバーとの通信に失敗しました。',
          errorDetail: error.message || 'Resend API error',
        },
        { status: 200 },
      );
    }

    console.info(
      `【QRメール送信成功】ID: ${data?.id ?? 'unknown'} from: ${fromEmail} to: ${email}`,
    );

    return NextResponse.json(
      {
        participantId,
        bibNumber,
        name,
        email,
        success: true,
        isSimulation: false,
        message: '選手情報一体型QRカードを添付した案内メールを送信しました。',
      },
      { status: 200 },
    );
  } catch (sendErr: unknown) {
    const errStr = sendErr instanceof Error ? sendErr.message : String(sendErr);
    console.error('【QRメール送信例外】:', errStr);
    return NextResponse.json(
      {
        participantId,
        bibNumber,
        name,
        email,
        success: false,
        isSimulation: false,
        message: 'メール配信サーバーとの通信に失敗しました。',
        errorDetail: errStr,
      },
      { status: 200 },
    );
  }
}
