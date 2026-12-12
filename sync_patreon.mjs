// Patreon API v2 → docs/patrons.json。既存 mapping は維持し、新規本人登録だけ追加する。
// Node 20+ / 依存なし。秘密・Patreon表示名・メールは出力しない。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const API = 'https://www.patreon.com/api/oauth2/v2';
export const EXPORT_URL = 'https://vrcthread-reader.vrcthread.workers.dev/supporters/export';
export const CAMPAIGN_ID = '16641587';
// 登録Workerは共有の鍵ではなく、このworkflowのGitHub OIDCトークン（audience固定）で認証する。
export const EXPORT_AUDIENCE = EXPORT_URL;
const NEW_TIERS = { '29401438': 'supporter', '29483398': 'super', '29483402': 'ultra' };
const BUCKETS = ['ultra', 'super', 'supporter'];
const MAX_NAMES = 200; // ワールド側の受け入れ上限。
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 128;
const own = (o, key) => Object.hasOwn(o, key);
const fail = message => { throw new Error(message); };
export const nameKey = name => name.trim().replace(/[A-Z]/g, c => c.toLowerCase());
export function validName(value) {
  return typeof value === 'string' && value === value.trim() && value.length > 0 && value.length <= 32 &&
    !/[\x00-\x1f\x7f<>]/.test(value);
}

async function readJson(response, label, maxBytes) {
  if (!response.ok) {
    // 400 系は Patreon のエラー種別と問題の引数名だけを出す（本文・detail は個人情報を含み得るので出さない）。
    let hint = '';
    if (response.status >= 400 && response.status < 500 && response.body) {
      try {
        const text = await response.text();
        const errors = text.length <= 16384 ? JSON.parse(text)?.errors : null;
        // detail は英数字と記号だけ・@ を含まない・短いものに限って出す（引数の誤りの説明。個人情報は含まない形に限定）。
        const safe = v => typeof v === 'string' && v.length <= 200 && /^[ -~]*$/.test(v) && !v.includes('@') ? v : '';
        if (Array.isArray(errors)) hint = errors.slice(0, 3).map(e =>
          [e?.code_name, e?.source?.parameter, safe(e?.detail)].filter(v => typeof v === 'string' && v).join(' | ')).join(' ; ').slice(0, 400);
      } catch {}
    } else await response.body?.cancel();
    fail(`${label}: HTTP ${response.status}${hint ? ` (${hint})` : ''}`);
  }
  if (!response.body) fail(`${label}: 本文がありません`);
  const reader = response.body.getReader();
  const chunks = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) { await reader.cancel(); fail(`${label}: 応答サイズ上限超過`); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    // JSON本文や上流のエラーメッセージに個人情報が混じる可能性があるため再出力しない。
    if (size > maxBytes) throw error;
    fail(`${label}: 完全なJSONを取得できません`);
  } finally { reader.releaseLock(); }
}

function safeApiUrl(value, expectedPath) {
  let url;
  try { url = new URL(value, API + '/'); } catch { fail('Patreon: 不正なページURL'); }
  if (url.origin !== 'https://www.patreon.com' || url.pathname !== expectedPath || url.username || url.password || url.hash)
    fail('Patreon: 許可されていないページURL');
  return url.href;
}

export function parseFeed(data) {
  if (!object(data) || data.version !== 1 || !Array.isArray(data.links) || data.links.length > MAX_NAMES)
    fail('登録名簿: 不正な形式または件数上限超過');
  const users = new Set(), names = new Set();
  for (const link of data.links) {
    if (!object(link) || typeof link.patreon_user_id !== 'string' || !/^[1-9][0-9]*$/.test(link.patreon_user_id) || !validName(link.vrc_name))
      fail('登録名簿: 不正な登録情報');
    const key = nameKey(link.vrc_name);
    if (users.has(link.patreon_user_id) || names.has(key)) fail('登録名簿: 重複する登録情報');
    users.add(link.patreon_user_id); names.add(key);
  }
  return data.links;
}

function validateMapping(mapping) {
  if (!object(mapping)) fail('mapping.json: 不正な形式');
  for (const [key, value] of Object.entries(mapping)) {
    if (!key.startsWith('_') && (typeof value !== 'string' || !value.trim())) fail('mapping.json: 不正な既存登録');
  }
  if (mapping._manual !== undefined) {
    if (!object(mapping._manual)) fail('mapping.json: 不正な手動枠');
    for (const key of BUCKETS) {
      if (mapping._manual[key] !== undefined && (!Array.isArray(mapping._manual[key]) ||
          mapping._manual[key].some(name => typeof name !== 'string' || !name.trim()))) fail('mapping.json: 不正な手動名簿');
    }
  }
}

async function getMembers(token, enabled, request) {
  async function api(url) {
    let response;
    try { response = await request(url, { headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'NEXT-Round-Supporter-Sync/2' },
      redirect: 'manual', signal: AbortSignal.timeout(20_000) }); }
    catch { fail('Patreon: 通信失敗'); }
    return readJson(response, 'Patreon', 2 * 1024 * 1024);
  }
  const campaigns = await api(API + '/campaigns');
  if (!object(campaigns) || !Array.isArray(campaigns.data) || !campaigns.data.length ||
      campaigns.data.some(c => !object(c) || c.type !== 'campaign' || !id(c.id))) fail('Patreon: キャンペーン一覧が不正です');
  const campaignId = enabled ? campaigns.data.find(c => c.id === CAMPAIGN_ID)?.id : campaigns.data[0].id;
  if (!campaignId) fail('Patreon: 対象キャンペーンがありません');
  const pathname = `/api/oauth2/v2/campaigns/${encodeURIComponent(campaignId)}/members`;
  const query = new URLSearchParams({ include: enabled ? 'currently_entitled_tiers,user' : 'currently_entitled_tiers',
    'fields[member]': enabled ? 'patron_status,last_charge_status,currently_entitled_amount_cents,is_free_trial,is_gifted' : 'patron_status',
    'fields[tier]': 'amount_cents', 'page[count]': '100' });
  // include=user の既定属性に本名/メール等を含ませない。IDとtypeは常に返る。
  // user の関連 ID だけが要る。空の fields[user] は Patreon が 400（ParameterInvalidOnType）にするので、個人情報でない真偽値 1 つを指定する。
  if (enabled) query.set('fields[user]', 'is_email_verified');
  const firstUrl = `https://www.patreon.com${pathname}?${query}`;
  let url = firstUrl, expectedTotal;
  const members = [], tierCents = new Map(), seenPages = new Set(), seenMembers = new Set();
  while (url) {
    url = safeApiUrl(url, pathname);
    if (seenPages.has(url) || seenPages.size >= 100) fail('Patreon: ページ循環または件数上限超過');
    seenPages.add(url);
    const page = await api(url);
    if (!object(page) || !Array.isArray(page.data) || (page.included !== undefined && !Array.isArray(page.included)) ||
        (page.links !== undefined && !object(page.links)) || (page.meta !== undefined && !object(page.meta)))
      fail('Patreon: 会員ページが不正です');
    const pagination = page.meta?.pagination;
    if (pagination !== undefined && (!object(pagination) || (pagination.cursors !== undefined && !object(pagination.cursors))))
      fail('Patreon: ページ情報が不正です');
    if (pagination?.total !== undefined) {
      if (!Number.isSafeInteger(pagination.total) || pagination.total < 0 ||
          (expectedTotal !== undefined && expectedTotal !== pagination.total)) fail('Patreon: 会員総数が不正または取得中に変化しました');
      expectedTotal = pagination.total;
    }
    for (const item of page.included || []) {
      if (!object(item) || !id(item.id) || typeof item.type !== 'string') fail('Patreon: 関連データが不正です');
      if (item.type === 'tier') {
        const cents = item.attributes?.amount_cents;
        if (!Number.isSafeInteger(cents) || cents < 0 || (tierCents.has(item.id) && tierCents.get(item.id) !== cents))
          fail('Patreon: ティア情報が不正です');
        tierCents.set(item.id, cents);
      }
    }
    for (const m of page.data) {
      const a = m?.attributes, tiers = m?.relationships?.currently_entitled_tiers?.data;
      if (!object(m) || m.type !== 'member' || !id(m.id) || seenMembers.has(m.id) || !object(a) ||
          !own(a, 'patron_status') || ![null, 'active_patron', 'declined_patron', 'former_patron'].includes(a.patron_status) ||
          !Array.isArray(tiers) || tiers.some(t => !object(t) || t.type !== 'tier' || !id(t.id)))
        fail('Patreon: 会員情報が不正です');
      if (enabled) {
        const rel = m.relationships.user;
        if (!object(rel) || !own(rel, 'data') || (rel.data !== null &&
            (!object(rel.data) || rel.data.type !== 'user' || typeof rel.data.id !== 'string' || !/^[1-9][0-9]*$/.test(rel.data.id))) ||
            !own(a, 'last_charge_status') || !own(a, 'currently_entitled_amount_cents') ||
            !own(a, 'is_free_trial') || !own(a, 'is_gifted') ||
            (a.last_charge_status !== null && typeof a.last_charge_status !== 'string') ||
            (a.currently_entitled_amount_cents !== null && (!Number.isSafeInteger(a.currently_entitled_amount_cents) || a.currently_entitled_amount_cents < 0)) ||
            (a.is_free_trial !== null && typeof a.is_free_trial !== 'boolean') ||
            typeof a.is_gifted !== 'boolean') fail('Patreon: 新規会員の資格情報が不足しています');
      }
      seenMembers.add(m.id); members.push(m);
    }
    const nextLink = page.links?.next, nextCursor = pagination?.cursors?.next;
    if ([nextLink, nextCursor].some(next => next !== undefined && next !== null && (typeof next !== 'string' || !next)))
      fail('Patreon: 次ページ情報が不正です');
    let linkCursor;
    if (nextLink) {
      linkCursor = new URL(safeApiUrl(nextLink, pathname)).searchParams.get('page[cursor]');
      if (!linkCursor || (nextCursor && nextCursor !== linkCursor)) fail('Patreon: 次ページcursorが不正または不一致です');
    }
    // v2公式のmeta cursorを優先。links形式も許容し、初回のfields/includeを必ず維持する。
    const cursor = nextCursor || linkCursor;
    if (cursor) {
      const nextUrl = new URL(firstUrl); nextUrl.searchParams.set('page[cursor]', cursor); url = nextUrl.href;
    } else url = null;
  }
  if (expectedTotal !== undefined && members.length !== expectedTotal) fail('Patreon: 会員一覧を全件取得できませんでした');
  // missing include を資格消滅として誤認しない。
  for (const m of members) for (const t of m.relationships.currently_entitled_tiers.data)
    if (!tierCents.has(t.id)) fail('Patreon: ティア詳細が欠落しています');
  return { members, tierCents };
}

function newTier(member) {
  const a = member.attributes;
  if (!['active_patron', 'former_patron'].includes(a.patron_status) || a.last_charge_status !== 'Paid' ||
      ![false, null].includes(a.is_free_trial) || a.is_gifted !== false ||
      !Number.isSafeInteger(a.currently_entitled_amount_cents) || a.currently_entitled_amount_cents <= 0) return null;
  const tiers = new Set(member.relationships.currently_entitled_tiers.data.map(t => NEW_TIERS[t.id]).filter(Boolean));
  return BUCKETS.find(t => tiers.has(t)) || null;
}

export function buildRoster(mappingRaw, members, tierCents, links) {
  validateMapping(mappingRaw);
  const mapping = Object.fromEntries(Object.entries(mappingRaw).filter(([key]) => !key.startsWith('_')));
  const manual = mappingRaw._manual || {};
  // 旧登録は非アクティブでも予約済み。新規登録で上書き・ティア変更しない。
  const reserved = new Set([...Object.values(mapping), ...BUCKETS.flatMap(k => manual[k] || [])].map(nameKey));
  const legacyUsers = new Set(members.filter(m => own(mapping, m.id)).map(m => m.relationships.user?.data?.id).filter(Boolean));
  const newLinks = new Map((links || []).filter(l => !reserved.has(nameKey(l.vrc_name)) && !legacyUsers.has(l.patreon_user_id))
    .map(l => [l.patreon_user_id, l.vrc_name]));
  const out = { ultra: [], super: [], supporter: [] };
  let unmapped = 0, conflicts = (links || []).length - newLinks.size;
  // 既存member ID登録・手動枠は旧処理を維持。
  for (const m of members) {
    if (m.attributes.patron_status !== 'active_patron') continue;
    const cents = Math.max(0, ...m.relationships.currently_entitled_tiers.data.map(t => tierCents.get(t.id)));
    if (cents < 300) continue;
    const bucket = cents >= 1000 ? 'ultra' : cents >= 500 ? 'super' : 'supporter';
    if (own(mapping, m.id)) out[bucket].push(mapping[m.id]);
    else if (!newLinks.has(m.relationships.user?.data?.id)) unmapped++;
  }
  const seenLegacy = new Set(BUCKETS.flatMap(k => out[k]));
  for (const bucket of BUCKETS) for (const name of manual[bucket] || []) {
    const nm = name.trim();
    if (!nm || seenLegacy.has(nm)) continue;
    seenLegacy.add(nm); out[bucket].push(nm);
  }
  // 同じuserに再加入時の古いmember行が残っても、有効な現行資格から上位tierを選ぶ。
  const users = new Map();
  for (const member of members) {
    const userId = member.relationships.user?.data?.id;
    if (!newLinks.has(userId)) continue;
    const tier = newTier(member);
    if (tier && (!users.has(userId) || BUCKETS.indexOf(tier) < BUCKETS.indexOf(users.get(userId)))) users.set(userId, tier);
  }
  for (const [userId, tier] of users) out[tier].push(newLinks.get(userId));
  if (BUCKETS.reduce((n, k) => n + out[k].length, 0) > MAX_NAMES) fail('公開名簿がワールドの200件上限を超えます');
  for (const k of BUCKETS) out[k].sort((a, b) => a.localeCompare(b));
  return { out, unmapped, conflicts };
}

// GitHub Actions（permissions: id-token: write）の実行環境からOIDCトークンを取得する。値は出力しない。
async function githubOidcToken(env, request) {
  const base = env.ACTIONS_ID_TOKEN_REQUEST_URL || '', bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN || '';
  if (!base || !bearer) fail('新規登録連携: GitHub OIDCトークンを取得できません（workflowの id-token: write を確認）');
  let url;
  try { url = new URL(base); } catch { fail('新規登録連携: OIDC取得URLが不正です'); }
  if (url.protocol !== 'https:') fail('新規登録連携: OIDC取得URLが不正です');
  url.searchParams.set('audience', EXPORT_AUDIENCE);
  let response;
  try { response = await request(url.href, { headers: { Authorization: `bearer ${bearer}`, Accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(20_000) }); }
  catch { fail('新規登録連携: OIDC取得の通信失敗'); }
  const data = await readJson(response, '新規登録連携OIDC', 64 * 1024);
  if (!object(data) || typeof data.value !== 'string' || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(data.value) || data.value.length > 8192)
    fail('新規登録連携: OIDCトークンの形式が不正です');
  return data.value;
}

export async function runSync({ env = process.env, request = fetch, cwd = process.cwd(), now = Date.now(), logger = console } = {}) {
  if (!env.PATREON_ACCESS_TOKEN) fail('PATREON_ACCESS_TOKEN が未設定です');
  const configuredUrl = env.SUPPORTER_EXPORT_URL || '';
  const enabled = !!configuredUrl;
  if (enabled && configuredUrl !== EXPORT_URL) fail('新規登録連携のURLが許可されたURLと一致しません');
  const mappingRaw = JSON.parse(fs.readFileSync(path.join(cwd, 'mapping.json'), 'utf8'));
  validateMapping(mappingRaw);
  let links = null;
  if (enabled) {
    const exportToken = await githubOidcToken(env, request);
    let response;
    try { response = await request(EXPORT_URL, { headers: { Authorization: `Bearer ${exportToken}`, 'User-Agent': 'NEXT-Round-Supporter-Sync/2' },
      redirect: 'manual', signal: AbortSignal.timeout(20_000) }); }
    catch { fail('登録名簿: 通信失敗'); }
    links = parseFeed(await readJson(response, '登録名簿', 128 * 1024));
  }
  const { members, tierCents } = await getMembers(env.PATREON_ACCESS_TOKEN, enabled, request);
  const { out, unmapped, conflicts } = buildRoster(mappingRaw, members, tierCents, links);
  const body = { updated: new Date(now).toISOString(), tiers: [
    { id: 'ultra', label: 'ultra supporter' }, { id: 'super', label: 'super supporter' }, { id: 'supporter', label: 'supporter' }
  ], ...out };
  const destination = path.join(cwd, 'docs', 'patrons.json');
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(destination, 'utf8')); } catch {}
  const same = prev && BUCKETS.every(k => JSON.stringify(prev[k]) === JSON.stringify(body[k]));
  // 30日heartbeatは既存運用を保持。新規側の登録データはこのファイルへ保存しない。
  const stale = prev && (!Number.isFinite(Date.parse(prev.updated)) || now - Date.parse(prev.updated) > 30 * 86400_000);
  if (!same || stale) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    const temporary = destination + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(body, null, 2) + '\n');
    fs.renameSync(temporary, destination);
  }
  logger.log(`${same && !stale ? '変更なし' : '更新'}: ultra ${out.ultra.length} / super ${out.super.length} / supporter ${out.supporter.length}`);
  if (unmapped) logger.log(`未紐付け ${unmapped} 件（個人情報・IDはログに出しません）`);
  if (conflicts) logger.log(`既存登録と重複する新規登録 ${conflicts} 件を保留しました`);
  return { changed: !same || !!stale, body };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runSync().catch(error => {
    // 不正なmapping JSONのSyntaxErrorにも本文が含まれ得る。
    console.error(error instanceof SyntaxError ? 'mapping.json のJSONが不正です' : error.message);
    process.exitCode = 1;
  });
}
