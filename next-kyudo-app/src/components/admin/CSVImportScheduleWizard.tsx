/**
 * 【フェイルセーフ＆フールプルーフ対応版】CSV一括インポートウィザード（構成案A対応）
 *
 * 役割:
 * - 大会参加者一覧および立順情報CSVの一括Firestore登録。
 * - テンプレートCSVダウンロード機能の提供。
 * - G列（所作）2種、H列（称号・段位）3種の全選択肢パターン、役員役割（「見取」含む）、および
 *   構成案Aの3区分個別役割（午前役割 / 午後前半役割 / 午後後半役割）を網羅したサンプルデータの出力。
 *
 * フールプルーフ設計（操作ミス・不正入力の入口遮断）:
 * - ドキュメントIDは記号なし・小文字英数字の一意IDを発行し、既存エントリーの上書き消失を物理的に防止。
 * - 既存エントリーが存在する場合は追記確認ダイアログを表示し、意図しない重複インポートを抑止。
 * - CSV内のゼッケン番号が既存データまたは同一CSV内で重複している場合、既存最大値 + 1 へ自動再採番。
 * - CSVヘッダーに「午前役割」「午後前半役割」「午後後半役割」がある場合はそれを優先して staffShiftRoles を構築し、
 *   deriveLegacyStaffFields() で旧フィールド（staffRole / staffDutyShift）へ自動同期。
 * - 旧フォーマットCSV（3列なし）の場合は「役員役割」「役員担当時間帯」から resolveStaffShiftRoles() で自動変換。
 * - sanitizeShosaType, sanitizeRankTitleType, sanitizeStaffRole, sanitizeStaffDutyShift による厳格バリデーション。
 * - 処理実行中の二重送信防止（isProcessing によるボタン非活性化とスピナー表示）。
 *
 * フェイルセーフ設計（障害発生時の安全縮退）:
 * - Firestore 1バッチ上限（500件）を考慮し、400件単位で安全にチャンク分割コミット。
 * - Firestore書き込み前にオブジェクト内の `undefined` を走査し、空文字へ自動フォールバックする
 *   サニタイズ処理（sanitizeForFirestore）を実行。`Unsupported field value: undefined` 例外を根絶。
 * - ネットワーク切断やFirestore障害時にUIクラッシュを防ぐ try-catch-finally 制御およびエラーメッセージの可視化。
 * - UTF-8 BOM（\uFEFF）を付与し、Excel環境での文字化けを防止。
 */

'use client';

import React, { useState } from 'react';
import { collection, doc, getDocs, writeBatch } from 'firebase/firestore';
import { db, isFirebaseConfigured, isFirestoreAvailable } from '@/lib/firebase';
import {
  Participant,
  StandRoundIndex,
  StaffShiftRoles,
  sanitizeRankTitleType,
  sanitizeShosaType,
  sanitizeStaffRole,
  sanitizeStaffDutyShift,
  resolveStaffShiftRoles,
  deriveLegacyStaffFields,
} from '@/types';
import { Button } from '@/components/ui/button';
import {
  Loader2,
  Upload,
  AlertCircle,
  CheckCircle2,
  Download,
} from 'lucide-react';

interface CSVImportScheduleWizardProps {
  onImportComplete?: () => void;
}

const FIRESTORE_BATCH_CHUNK_SIZE = 400;

/**
 * 記号なし・小文字英数字のみの一意なエントリードキュメントIDを生成する。
 * US配列スキャナーでの記号化け防止と、Firestore上の既存ドキュメント上書き防止を両立。
 */
function generateUniqueEntryId(
  timestampMs: number,
  index: number,
  existingIds: Set<string>,
): string {
  const idxPart = String(index).padStart(3, '0');
  for (let attempt = 0; attempt < 10; attempt++) {
    let randNum: number;
    if (
      typeof crypto !== 'undefined' &&
      typeof crypto.getRandomValues === 'function'
    ) {
      const buf = new Uint32Array(1);
      crypto.getRandomValues(buf);
      randNum = buf[0] % 10000;
    } else {
      randNum = Math.floor(Math.random() * 10000);
    }
    const randPart = String(randNum).padStart(4, '0');
    const candidate = `p${timestampMs}${idxPart}${randPart}`;
    if (!existingIds.has(candidate)) {
      existingIds.add(candidate);
      return candidate;
    }
  }
  const fallback = `p${timestampMs}${idxPart}${Math.floor(Math.random() * 1000000)}`;
  existingIds.add(fallback);
  return fallback;
}

export function CSVImportScheduleWizard({
  onImportComplete,
}: CSVImportScheduleWizardProps) {
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string>('');

  /**
   * 【フェイルセーフ】Firestoreへ書き込むオブジェクト内の `undefined` を検出し、
   * 安全なデフォルト値（空文字）に変換するサニタイズ関数。
   * これにより "Unsupported field value: undefined" エラーを完全に防止します。
   */
  const sanitizeForFirestore = (
    obj: Record<string, unknown>,
  ): Record<string, unknown> => {
    const sanitized: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
      const val = obj[key];
      if (val === undefined) {
        sanitized[key] = '';
      } else if (
        val !== null &&
        typeof val === 'object' &&
        !Array.isArray(val)
      ) {
        sanitized[key] = sanitizeForFirestore(val as Record<string, unknown>);
      } else {
        sanitized[key] = val;
      }
    }
    return sanitized;
  };

  /**
   * 【フールプルーフ】テンプレートとなるサンプルCSVファイルを生成してダウンロードする
   * G列（所作: 2種）、H列（称号・段位: 3種）、役員役割（見取含む）、および
   * 構成案Aの3区分役割（午前役割/午後前半役割/午後後半役割）を網羅したサンプル行を出力。
   */
  const handleDownloadSampleCSV = () => {
    const headers = [
      'ゼッケン番号',
      '立ちグループ',
      '立順',
      '選手氏名',
      'ふりがな',
      '所属団体名',
      '所作',
      '称号・段位',
      '申込代表者名',
      '代表者電話番号',
      '代表者メールアドレス',
      '役員役割',
      '役員担当時間帯',
      '午前役割',
      '午後前半役割',
      '午後後半役割',
      '役員協力希望',
      'サポート希望',
      '備考',
    ];

    const sampleRows = [
      [
        '1',
        '第1立',
        '1番',
        '山田 太郎',
        'やまだ たろう',
        '福岡支部',
        '肌脱ぎ',
        '段位は三段以下',
        '山田 太郎',
        '090-0000-0001',
        'yamada@example.com',
        '見取',
        '午前',
        '見取',
        '無し',
        '無し',
        '希望あり',
        '不要',
        '特記事項なし',
      ],
      [
        '2',
        '第1立',
        '2番',
        '佐藤 次郎',
        'さとう じろう',
        '博多弓道会',
        '肌脱ぎ',
        '段位は四段以上',
        '山田 太郎',
        '090-0000-0001',
        'yamada@example.com',
        '的前',
        '午後前半',
        '無し',
        '的前',
        '無し',
        '希望あり',
        '不要',
        '',
      ],
      [
        '3',
        '第1立',
        '3番',
        '鈴木 三郎',
        'すずき さぶろう',
        '春日弓友会',
        '肌脱ぎ',
        '称号を取得している',
        '鈴木 三郎',
        '090-0000-0002',
        'suzuki@example.com',
        '記録',
        '終日',
        '記録',
        '記録',
        '記録',
        '希望あり',
        '不要',
        '',
      ],
      [
        '4',
        '第1立',
        '4番',
        '田中 花子',
        'たなか はなこ',
        '福岡武道館クラブ',
        '襷掛け',
        '段位は三段以下',
        '田中 花子',
        '090-0000-0003',
        'tanaka@example.com',
        '招集',
        '午後後半',
        '無し',
        '無し',
        '招集',
        '希望あり',
        '不要',
        '',
      ],
      [
        '5',
        '第1立',
        '5番',
        '高橋 優子',
        'たかはし ゆうこ',
        '福岡支部',
        '襷掛け',
        '段位は四段以上',
        '田中 花子',
        '090-0000-0003',
        'tanaka@example.com',
        '進行',
        '終日',
        '進行',
        '無し',
        '運営',
        '希望あり',
        '要サポート',
        '介添え希望',
      ],
      [
        '6',
        '第2立',
        '1番',
        '渡辺 恵子',
        'わたなべ けいこ',
        '春日弓友会',
        '襷掛け',
        '称号を取得している',
        '渡辺 恵子',
        '090-0000-0004',
        'watanabe@example.com',
        '無し',
        '無し',
        '無し',
        '無し',
        '無し',
        '希望なし',
        '不要',
        '',
      ],
      [
        '7',
        '第2立',
        '2番',
        '伊藤 健一',
        'いとう けんいち',
        '博多弓道会',
        '肌脱ぎ',
        '段位は四段以上',
        '渡辺 恵子',
        '090-0000-0004',
        'watanabe@example.com',
        'カメラマン',
        '午後後半',
        '無し',
        '無し',
        'カメラマン',
        '希望あり',
        '不要',
        '',
      ],
    ];

    const csvContent =
      '\uFEFF' +
      [headers.join(','), ...sampleRows.map((row) => row.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', 'mentaiko_cup_sample_template.csv');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const inputEl = e.target;
    const files = inputEl.files;
    if (!files || files.length === 0) return;

    // 【フールプルーフ】Firestore利用可否の事前検証
    if (!isFirebaseConfigured || !isFirestoreAvailable(db)) {
      setErrorMessage('Firestoreデータベースが利用可能な状態ではありません。');
      inputEl.value = '';
      return;
    }

    const firestoreInstance = db;
    const file = files[0];
    setIsProcessing(true);
    setStatusMessage('CSVファイルを解析中...');
    setErrorMessage('');

    const reader = new FileReader();
    reader.onload = async (event) => {
      try {
        const text = event.target?.result as string;
        if (!text) {
          throw new Error('CSVファイルが空です。');
        }

        const lines = text
          .split(/\r\n|\n/)
          .filter((line) => line.trim() !== '');
        if (lines.length <= 1) {
          throw new Error('CSVに有効なデータ行が存在しません。');
        }

        // ヘッダー行の解析（先頭UTF-8 BOMを除去）
        const headers = lines[0]
          .replace(/^\uFEFF/, '')
          .split(',')
          .map((h) => h.trim().replace(/^"|"$/g, ''));

        const hasShiftRoleColumns =
          headers.includes('午前役割') ||
          headers.includes('午後前半役割') ||
          headers.includes('午後後半役割');

        const parsedParticipants: Partial<Participant>[] = [];

        for (let i = 1; i < lines.length; i++) {
          const currentLine = lines[i]
            .split(/,(?=(?:(?:[^"]*"){2})*[^"]*$)/)
            .map((val) => val.trim().replace(/^"|"$/g, ''));
          if (currentLine.length < headers.length) continue;

          const rowData: Record<string, string> = {};
          headers.forEach((header, index) => {
            rowData[header] = currentLine[index] || '';
          });

          const standGroupNum = Number(
            rowData['立ちグループ']?.replace(/[^0-9]/g, '') || 1,
          );
          const rawStandOrder =
            Number(rowData['立順']?.replace(/[^0-9]/g, '')) || 1;
          const standOrderNum = (
            rawStandOrder >= 1 && rawStandOrder <= 5 ? rawStandOrder : 1
          ) as 1 | 2 | 3 | 4 | 5;

          const rawBibStr =
            rowData['ゼッケン番号']?.replace(/[^0-9]/g, '') || '';
          const parsedBib = rawBibStr ? Number(rawBibStr) : NaN;

          // 第1立・第2立の立グループ・立順設定
          const safeAssignments: Record<
            StandRoundIndex,
            { standGroup: number; standOrder: 1 | 2 | 3 | 4 | 5 }
          > = {
            1: { standGroup: standGroupNum, standOrder: standOrderNum },
            2: { standGroup: standGroupNum, standOrder: standOrderNum },
            3: { standGroup: 1, standOrder: 1 },
          };

          // 構成案A：シフト別役割と旧互換フィールドの解決
          const rawLegacyRole = sanitizeStaffRole(
            rowData['役員役割'] || '無し',
          );
          const rawLegacyShift = sanitizeStaffDutyShift(
            rowData['役員担当時間帯'] || rowData['役員シフト'] || '無し',
          );

          let resolvedShiftRoles: StaffShiftRoles;
          let finalStaffRole = rawLegacyRole;
          let finalStaffDutyShift = rawLegacyShift;

          if (hasShiftRoleColumns) {
            const explicitShiftRoles: StaffShiftRoles = {
              morning: sanitizeStaffRole(rowData['午前役割'] || '無し'),
              afternoonFirst: sanitizeStaffRole(
                rowData['午後前半役割'] || '無し',
              ),
              afternoonSecond: sanitizeStaffRole(
                rowData['午後後半役割'] || '無し',
              ),
            };

            const hasAnyExplicitRole =
              explicitShiftRoles.morning !== '無し' ||
              explicitShiftRoles.afternoonFirst !== '無し' ||
              explicitShiftRoles.afternoonSecond !== '無し';

            if (hasAnyExplicitRole) {
              resolvedShiftRoles = explicitShiftRoles;
              const derived = deriveLegacyStaffFields(resolvedShiftRoles);
              finalStaffRole = derived.staffRole;
              finalStaffDutyShift = derived.staffDutyShift;
            } else {
              resolvedShiftRoles = resolveStaffShiftRoles(
                undefined,
                rawLegacyRole,
                rawLegacyShift,
              );
            }
          } else {
            resolvedShiftRoles = resolveStaffShiftRoles(
              undefined,
              rawLegacyRole,
              rawLegacyShift,
            );
          }

          // 【フールプルーフ】型ガードによる安全な値の構築
          parsedParticipants.push({
            bibNumber:
              Number.isFinite(parsedBib) && parsedBib > 0
                ? Math.floor(parsedBib)
                : 0,
            standAssignments: safeAssignments,
            name: rowData['選手氏名'] || `選手${i}`,
            nameKana: rowData['ふりがな'] || '',
            organization: rowData['所属団体名'] || '',
            shosa: sanitizeShosaType(rowData['所作']),
            rankTitle: sanitizeRankTitleType(rowData['称号・段位']),
            representativeName: rowData['申込代表者名'] || '',
            representativePhone: rowData['代表者電話番号'] || '',
            representativeEmail: rowData['代表者メールアドレス'] || '',
            representativeOrganization: '',
            staffRole: finalStaffRole,
            staffDutyShift: finalStaffDutyShift,
            staffShiftRoles: resolvedShiftRoles,
            isStaffVolunteer:
              rowData['役員協力希望'] === '希望あり' ||
              rowData['役員協力希望'] === '協力可能',
            needsSupport:
              rowData['サポート希望'] === '要サポート' ||
              rowData['所作支援希望'] === '希望する',
            notes: rowData['備考'] || '',
            isPaid: false,
            paidAt: null,
            checkInStatus: 'UNCHECKED',
            checkInAt: null,
            progressStatus: 'WAITING',
            qualificationStatus: 'ACTIVE',
            totalHits: 0,
            totalShots: 8,
            stand1_arrows: [],
            stand2_arrows: [],
            stand3_arrows: [],
            isHayaHit: false,
            isSokuchu: false,
            isPerfect: false,
            enkinRank: null,
            finalRank: null,
            qrSentStatus: 'UNSENT',
            qrSentAt: null,
            qrSentError: null,
            updatedAt: Date.now(),
          });
        }

        if (parsedParticipants.length === 0) {
          throw new Error('インポート可能なデータ行が見つかりませんでした。');
        }

        // 既存エントリーを読み込み、ID集合とゼッケン番号の使用状況を取得
        setStatusMessage('既存エントリーとの重複・上書きチェックを実行中...');
        const existingSnap = await getDocs(
          collection(firestoreInstance, 'entries'),
        );

        const existingIds = new Set<string>();
        const usedBibNumbers = new Set<number>();
        let maxBibNumber = 0;

        existingSnap.forEach((docSnap) => {
          existingIds.add(docSnap.id);
          const rawBib = docSnap.data()?.bibNumber;
          const numericBib =
            typeof rawBib === 'number' ? rawBib : Number(rawBib);
          if (Number.isFinite(numericBib) && numericBib > 0) {
            const safeBib = Math.floor(numericBib);
            usedBibNumbers.add(safeBib);
            if (safeBib > maxBibNumber) {
              maxBibNumber = safeBib;
            }
          }
        });

        // 既存データが存在する場合は追記インポートであることを確認
        if (existingSnap.size > 0) {
          const proceed = window.confirm(
            `既に ${existingSnap.size} 件のエントリーが登録されています。\n` +
              `既存データは上書きせず保持したまま、CSVの ${parsedParticipants.length} 件を新規データとして追記登録します。\n` +
              `（ゼッケン番号が既存と重複する行は自動で空き番号へ振り直されます）\n\n` +
              `このままインポートを実行しますか？`,
          );
          if (!proceed) {
            setStatusMessage('CSVインポートをキャンセルしました。');
            return;
          }
        }

        setStatusMessage(
          `${parsedParticipants.length}件のデータをFirestoreへ追記登録中...`,
        );

        const now = Date.now();
        let renumberedCount = 0;

        // ゼッケン番号の衝突解決と一意ID付与
        const preparedRecords = parsedParticipants.map((p, idx) => {
          let assignedBib = p.bibNumber ?? 0;
          if (assignedBib <= 0 || usedBibNumbers.has(assignedBib)) {
            maxBibNumber += 1;
            assignedBib = maxBibNumber;
            renumberedCount += 1;
          } else if (assignedBib > maxBibNumber) {
            maxBibNumber = assignedBib;
          }
          usedBibNumbers.add(assignedBib);

          const docId = generateUniqueEntryId(now, idx, existingIds);
          const recordWithId: Record<string, unknown> = {
            ...p,
            id: docId,
            bibNumber: assignedBib,
            agreedAt: now,
            updatedAt: now,
          };

          return {
            docId,
            safeData: sanitizeForFirestore(recordWithId),
          };
        });

        // Firestore 1バッチ500件上限を回避するためチャンク分割コミット
        for (
          let start = 0;
          start < preparedRecords.length;
          start += FIRESTORE_BATCH_CHUNK_SIZE
        ) {
          const chunk = preparedRecords.slice(
            start,
            start + FIRESTORE_BATCH_CHUNK_SIZE,
          );
          const batch = writeBatch(firestoreInstance);

          chunk.forEach(({ docId, safeData }) => {
            const docRef = doc(firestoreInstance, 'entries', docId);
            batch.set(docRef, safeData);
          });

          await batch.commit();
        }

        const renumberNote =
          renumberedCount > 0
            ? `（ゼッケン番号重複・未指定の ${renumberedCount} 件は既存最大番号以降へ自動採番しました）`
            : '';

        setStatusMessage(
          `【成功】既存データを保持したまま ${parsedParticipants.length} 件の参加者データを新規追記しました。${renumberNote}`,
        );

        if (onImportComplete) {
          onImportComplete();
        }
      } catch (err: unknown) {
        console.error('【CSVインポートエラー】', err);
        setErrorMessage(
          err instanceof Error
            ? err.message
            : 'CSVの処理中に予期せぬエラーが発生しました。',
        );
      } finally {
        setIsProcessing(false);
        inputEl.value = '';
      }
    };

    reader.onerror = () => {
      setErrorMessage('CSVファイルの読み込みに失敗しました。');
      setIsProcessing(false);
      inputEl.value = '';
    };

    reader.readAsText(file, 'UTF-8');
  };

  return (
    <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-4 shadow-xs">
      <div className="flex items-center justify-between border-b border-slate-100 pb-3">
        <h3 className="font-bold text-slate-900 text-sm flex items-center gap-2">
          <Upload className="w-4 h-4 text-slate-700" />{' '}
          CSV一括スケジュール・参加者インポート
        </h3>

        {/* サンプルCSVダウンロードボタン */}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={handleDownloadSampleCSV}
          className="h-8 px-2.5 text-xs font-bold border-slate-300 text-slate-700 hover:bg-slate-50"
        >
          <Download className="w-3.5 h-3.5 mr-1 text-slate-500" />{' '}
          サンプルCSVダウンロード
        </Button>
      </div>

      <div className="space-y-3">
        <p className="text-xs text-slate-600 leading-relaxed">
          大会参加者一覧および立順・シフト別役員役割（午前役割・午後前半役割・午後後半役割）が記載されたCSVファイルをアップロードしてください。既存のエントリーデータは上書きせず保持したまま、新規データとして一括追記されます。
        </p>

        <div className="flex items-center gap-3">
          <label
            className={`cursor-pointer inline-flex items-center px-4 py-2 rounded-md text-xs font-bold transition-all ${
              isProcessing
                ? 'bg-slate-300 text-slate-600 cursor-not-allowed'
                : 'bg-slate-900 hover:bg-slate-800 text-white shadow-xs'
            }`}
          >
            {isProcessing ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin mr-2" /> 処理中...
              </>
            ) : (
              <>
                <Upload className="w-4 h-4 mr-2 text-amber-400" />{' '}
                CSVファイルを選択してインポート
              </>
            )}
            <input
              type="file"
              accept=".csv"
              disabled={isProcessing}
              onChange={handleFileUpload}
              className="hidden"
            />
          </label>
        </div>

        {statusMessage && (
          <div className="flex items-center gap-2 p-3 bg-emerald-50 border border-emerald-200 rounded-md text-emerald-900 text-xs font-bold">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>{statusMessage}</span>
          </div>
        )}

        {errorMessage && (
          <div className="flex items-center gap-2 p-3 bg-red-50 border border-red-200 rounded-md text-red-900 text-xs font-bold">
            <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
            <span>{errorMessage}</span>
          </div>
        )}
      </div>
    </div>
  );
}
