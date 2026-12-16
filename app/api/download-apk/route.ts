import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const app = (searchParams.get('app') || '').toLowerCase();
  const filename = app === 'samsung' ? 'SamsungMessages.apk' : 'CBEMessages.apk';
  const localExists = fs.existsSync(path.join(process.cwd(), 'public', filename));
  const target = new URL(
    `${localExists ? `/${filename}` : '/download/messages'}?v=${Date.now()}`,
    req.url
  );
  return NextResponse.redirect(target, {
    status: 307,
    headers: {
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
    },
  });
}
