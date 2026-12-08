/**
 * 【共通フッターコンポーネント（サイネージ画面除外対応）】
 *
 * 役割:
 * - 全画面共通のコピーライトおよびお問い合わせフォーム（/contact）へのリンクを表示。
 * - 大型ディスプレイ投影専用の /signage 配下ではフッター自体を非表示にし、画面全体を表示領域として確保。
 */

'use client';

import React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

export function SiteFooter() {
  const pathname = usePathname();

  if (pathname === '/signage' || pathname?.startsWith('/signage/')) {
    return null;
  }

  return (
    <footer className="w-full border-t border-border py-3 px-4 text-center text-xs text-muted-foreground bg-white">
      <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1">
        <p>
          &copy; {new Date().getFullYear()} 第5回めんたいこ杯 運営委員会 All
          rights reserved.
        </p>
        <Link
          href="/contact"
          className="font-semibold text-slate-700 hover:text-slate-950 underline underline-offset-2"
        >
          お問い合わせ
        </Link>
      </div>
    </footer>
  );
}
