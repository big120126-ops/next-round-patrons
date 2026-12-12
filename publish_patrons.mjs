// git pushの成功とPages配信完了を区別する。前回の配信失敗も次回の不一致で復旧する。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

export const REPOSITORY = 'big120126-ops/next-round-patrons';
export const PAGES_URL = 'https://big120126-ops.github.io/next-round-patrons/patrons.json';
const BUILD_URL = `https://api.github.com/repos/${REPOSITORY}/pages/builds`;
const LIMIT = 65536;
const fail = message => { throw new Error(message); };

async function boundedText(response) {
  if (!response.body) fail('Pages: 応答本文がありません');
  const reader = response.body.getReader(); let length = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > LIMIT) { await reader.cancel(); fail('Pages: 応答サイズ上限超過'); }
      chunks.push(value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } finally { reader.releaseLock(); }
}

export async function publish({ env = process.env, cwd = process.cwd(), request = fetch, delay = sleep, logger = console,
  attempts = 18, pauseMs = 10_000 } = {}) {
  if (env.GITHUB_REPOSITORY !== REPOSITORY || !env.GITHUB_TOKEN) fail('Pages: 対象リポジトリまたはGITHUB_TOKENが未設定です');
  const expected = fs.readFileSync(path.join(cwd, 'docs/patrons.json'), 'utf8');
  if (Buffer.byteLength(expected) > LIMIT) fail('Pages: 公開ファイルがサイズ上限を超えています');
  const digest = createHash('sha256').update(expected).digest('hex');
  async function publicMatches(index) {
    let response;
    try { response = await request(`${PAGES_URL}?sync=${digest}&check=${Date.now()}-${index}`, {
      redirect: 'manual', signal: AbortSignal.timeout(10_000), headers: { 'Cache-Control': 'no-cache', 'User-Agent': 'NEXT-Round-Pages-Verify/1' }
    }); } catch { fail('Pages: 配信URLの通信失敗'); }
    if (response.status === 404) { await response.body?.cancel(); return false; }
    if (!response.ok) { await response.body?.cancel(); fail(`Pages: 配信URL HTTP ${response.status}`); }
    try { return await boundedText(response) === expected; }
    catch { fail('Pages: 配信本文を完全に取得できません'); }
  }
  if (await publicMatches(0)) { logger.log('Pages: 配信中の名簿と生成結果が一致しています'); return { built: false }; }
  let response;
  try { response = await request(BUILD_URL, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2026-03-10', 'User-Agent': 'NEXT-Round-Pages-Verify/1' }
  }); } catch { fail('Pages: build要求の通信失敗'); }
  await response.body?.cancel();
  if (response.status !== 201) fail(`Pages: build要求 HTTP ${response.status}`);
  const deadline = Date.now() + 180_000;
  logger.log('Pages: buildを要求しました。配信中の名簿を確認します');
  for (let i = 1; i <= attempts && Date.now() < deadline; i++) {
    await delay(Math.min(pauseMs, Math.max(0, deadline - Date.now())));
    if (await publicMatches(i)) { logger.log('Pages: 配信中の名簿の全文一致を確認しました'); return { built: true }; }
  }
  fail('Pages: 配信中の名簿が期限内に一致しませんでした。次回同期でも再確認します');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  publish().catch(error => { console.error(error.message); process.exitCode = 1; });
}
