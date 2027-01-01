// 1日1回（＋手動実行）だけ、各販売先の必要な検索ページを原則1回ずつ取得する。
// 再試行はしない。失敗した販売先は前回データを残す。
import { readFile, writeFile } from 'node:fs/promises';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const Q = encodeURIComponent('ラウンドワン 株主優待');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const norm = s => String(s ?? '')
  .replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
  .replace(/，/g, ',').replace(/　/g, ' ');
const decode = s => norm(s)
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
  .replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
const strip = s => decode(String(s ?? '').replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' '))
  .replace(/\s+/g, ' ').trim();
const num = s => { const n = parseInt(String(s).replace(/,/g, ''), 10); return Number.isFinite(n) ? n : null; };

function relevant(title) {
  const t = norm(title);
  if (!/ラウンドワン|ROUND\s?1|ラウワン/i.test(t)) return false;
  if (!/株主優待|割引券|施設利用券|優待券|500円券/.test(t)) return false;
  // レッスン券・入会券だけの出品は最安値を壊すので除外
  if (!/株主優待|割引|施設利用|500円/.test(t) && /レッスン|入会/.test(t)) return false;
  return true;
}

function analyze(title) {
  const t = norm(title).replace(/\s+/g, '');
  let count = null, extras = [];
  if (/クラブ会員入会券|クラブ入会券/.test(t)) extras.push('クラブ会員入会券');
  else if (/入会券/.test(t)) extras.push('入会券');
  if (/ボウリング教室|レッスン優待券|レッスン券/.test(t)) extras.push('ボウリング教室・レッスン優待券');

  let m;
  if ((m = t.match(/500円(?:割引券|券)?[×xX](\d+)枚/))) count = +m[1];
  else if ((m = t.match(/500円(?:割引券|券)(\d+)枚/))) count = +m[1];
  else if ((m = t.match(/(\d+)枚(?:セット)?[（(]?500円/))) count = +m[1];
  else if ((m = t.match(/割引券(\d+)枚/))) count = +m[1];
  else if ((m = t.match(/(\d{1,3}(?:\.\d{3})+)円分/))) { const v = num(m[1].replace(/\./g, '')); if (v % 500 === 0) count = v / 500; }
  else if ((m = t.match(/([\d,]+)円分/)) && num(m[1]) % 500 === 0 && num(m[1]) >= 500) count = num(m[1]) / 500;
  else if (/1冊/.test(t) && /株主優待/.test(t)) count = 3;
  else if ((m = t.match(/(\d+)枚セット/))) {
    const total = +m[1];
    if (total === 5) { count = 3; extras = [`他2枚は付属券（タイトルの5枚は合計枚数）`]; }
    else count = total;
  }
  else if ((m = t.match(/(\d+)枚/))) count = +m[1];
  else if (/セット|複数|まとめ/.test(t)) count = null; // 枚数不明
  else count = 1;
  if (count != null && (count < 1 || count > 60)) count = null;

  let expiry = null;
  if ((m = t.match(/(20\d{2})[年\/.-](\d{1,2})[月\/.-](\d{1,2})日?/)))
    expiry = `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  else if ((m = t.match(/(\d{1,2})月(\d{1,2})日まで/))) {
    const now = new Date(); let y = now.getFullYear();
    if (new Date(y, +m[1] - 1, +m[2]) < now) y++;
    expiry = `${y}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
  }
  return { ticketCount: count, expiry, extras: [...new Set(extras)].join('、') };
}

function shippingFrom(text, fallbackNote) {
  const t = norm(text);
  if (/ミニレター/.test(t)) return { shippingFee: 85, shippingNote: '送料込み・ミニレター一律85円' };
  let m = t.match(/送料\s*([\d,]+)\s*円/);
  if (m) return { shippingFee: num(m[1]), shippingNote: `送料${num(m[1])}円` };
  if (/送料無料/.test(t)) return { shippingFee: 0, shippingNote: '送料無料' };
  if (/送料込み|送料込/.test(t)) return { shippingFee: 0, shippingNote: '送料込み' };
  if (/着払い/.test(t)) return { shippingFee: null, shippingNote: '着払い' };
  return { shippingFee: fallbackNote === '送料込み' ? 0 : null, shippingNote: fallbackNote };
}

async function get(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'ja-JP,ja;q=0.9' },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}

// 検索結果HTMLから「出品リンク＋近くの価格」を拾う汎用パーサ
function parseLinked(html, marketplace, status, linkRe, fallbackNote) {
  const out = [], seen = new Set();
  const re = new RegExp(linkRe.source, 'gi');
  let m;
  while ((m = re.exec(html)) !== null) {
    const url = decode(m[1]).split('?')[0];
    if (seen.has(url)) continue;
    const chunk = html.slice(Math.max(0, m.index - 400), m.index + 1600);
    const text = strip(chunk);
    // タイトル: alt/title属性か、リンク周辺のラウンドワンを含む文字列
    let title = '';
    const attr = chunk.match(/(?:alt|title)="([^"]*ラウンドワン[^"]*)"/i) || chunk.match(/(?:alt|title)="([^"]*ROUND ?1[^"]*)"/i);
    if (attr) title = decode(attr[1]);
    if (!title) {
      const tm = text.match(/[^。]{0,40}(?:ラウンドワン|ROUND ?1)[^。]{0,80}/i);
      if (tm) title = tm[0].trim();
    }
    title = title.replace(/\s*チケットの[^ ]*の商品詳細ページへのリンク$/, '').replace(/\s+/g, ' ').trim();
    if (!title || !relevant(title)) continue;
    let prices = [...text.matchAll(/[¥￥]\s*([\d,]{3,7})/g)].map(x => num(x[1]));
    if (!prices.length) prices = [...text.matchAll(/([\d,]{3,7})\s*円(?!分)/g)].map(x => num(x[1]));
    prices = prices.filter(p => p && p >= 100 && p <= 30000 && p !== 500);
    if (!prices.length) continue;
    const price = prices[0];
    seen.add(url);
    out.push({ marketplace, status, title, price, url, endedAt: null,
      ...analyze(title), ...shippingFrom(text, fallbackNote) });
    if (out.length >= 40) break;
  }
  return out;
}

const FETCHERS = [
  ['Yahoo!オークション', async () => {
    const linkRe = /href="((?:https:\/\/auctions\.yahoo\.co\.jp)?\/jp\/auction\/[A-Za-z0-9]+)[^"]*"/;
    const fix = xs => xs.map(x => ({ ...x, url: x.url.startsWith('http') ? x.url : 'https://auctions.yahoo.co.jp' + x.url }));
    const selling = fix(parseLinked(await get(`https://auctions.yahoo.co.jp/search/search?p=${Q}&fixed=1`),
      'Yahoo!オークション', 'selling', linkRe, '送料別'));
    await sleep(1000);
    const ended = fix(parseLinked(await get(`https://auctions.yahoo.co.jp/closedsearch/closedsearch?p=${Q}`),
      'Yahoo!オークション', 'ended', linkRe, '送料別'));
    return [...selling, ...ended];
  }],
  ['ラクマ', async () => {
    const selling = parseLinked(await get(`https://fril.jp/s?query=${Q}`),
      'ラクマ', 'selling', /href="(https:\/\/item\.fril\.jp\/[a-f0-9]+)[^"]*"/, '送料込み');
    await sleep(1000);
    const ended = parseLinked(await get(`https://fril.jp/s?query=${Q}&transaction=sold_out`),
      'ラクマ', 'ended', /href="(https:\/\/item\.fril\.jp\/[a-f0-9]+)[^"]*"/, '送料込み');
    return [...selling, ...ended];
  }],
  ['メルカリ', async () => {
    // 公式Webと同じ検索API（DPoP署名付き）。販売中・販売終了を1回ずつ。
    const url = 'https://api.mercari.jp/v2/entities:search';
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
    const dpop = () => {
      const head = b64({ typ: 'dpop+jwt', alg: 'ES256', jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } });
      const body = b64({ iat: Math.floor(Date.now() / 1000), jti: randomUUID(), htu: url, htm: 'POST' });
      const sig = sign('sha256', Buffer.from(`${head}.${body}`), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
      return `${head}.${body}.${sig}`;
    };
    const search = async status => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Platform': 'web', DPoP: dpop(), 'User-Agent': UA },
        body: JSON.stringify({ pageSize: 60, searchSessionId: randomUUID(),
          searchCondition: { keyword: 'ラウンドワン 株主優待', sort: 'SORT_CREATED_TIME', order: 'ORDER_DESC', status: [status] } }),
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      return (json.items || []).filter(x => relevant(x.name)).slice(0, 40).map(x => ({
        marketplace: 'メルカリ', status: status === 'STATUS_ON_SALE' ? 'selling' : 'ended',
        title: x.name, price: +x.price, url: `https://jp.mercari.com/item/${x.id}`,
        endedAt: status === 'STATUS_ON_SALE' ? null : (x.updated ? new Date(+x.updated * 1000).toISOString() : null),
        ...analyze(x.name), shippingFee: 0, shippingNote: '送料込み',
      }));
    };
    const selling = await search('STATUS_ON_SALE');
    await sleep(1000);
    const ended = await search('STATUS_SOLD_OUT');
    return [...selling, ...ended];
  }],
  ['格安チケット.コム', async () => parseShop(
    await get('https://www.kakuyasu-ticket.com/leasure/amuse/round1.html'),
    '格安チケット.コム', 'https://www.kakuyasu-ticket.com/leasure/amuse/round1.html', '送料別')],
  ['アクセスチケット', async () => parseShop(
    await get('https://www.access-ticket.com/products/detail/4911'),
    'アクセスチケット', 'https://www.access-ticket.com/products/detail/4911', '送料別')],
  ['チケットレンジャー', async () => parseShop(
    await get('https://www.ticketlife.jp/shopprice/ginza3cho-me/hanbai/leisure/'),
    'チケットレンジャー', 'https://www.ticketlife.jp/shopprice/ginza3cho-me/hanbai/leisure/', '店頭販売（銀座3丁目店）')],
];

// 金券ショップの価格表ページ: ラウンドワンの行から価格と有効期限を拾う
function parseShop(html, marketplace, url, note) {
  const text = strip(html);
  const out = [], seen = new Set();
  const idx = text.indexOf('ラウンドワン');
  if (idx < 0) return out;
  const seg = text.slice(idx, idx + 2000);
  for (const m of seg.matchAll(/(20\d{2})[年\/.-](\d{1,2})[月\/.-](\d{1,2})日?[^\d¥]{0,60}?[¥￥]?\s*([\d,]{3,6})\s*円?/g)) {
    const price = num(m[4]); if (!price || price < 100) continue;
    const expiry = `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
    const key = expiry + price; if (seen.has(key)) continue; seen.add(key);
    out.push({ marketplace, status: 'selling', price, url, endedAt: null, expiry,
      title: `ラウンドワン 株主優待券 500円券 1枚（有効期限${m[1]}年${+m[2]}月${+m[3]}日）`,
      ticketCount: 1, extras: '', shippingFee: null, shippingNote: note });
  }
  return out;
}

const prev = JSON.parse(await readFile(new URL('../data.json', import.meta.url), 'utf8'));
const listings = [], failed = [];
for (const [name, fn] of FETCHERS) {
  try {
    const items = await fn();
    if (!items.length) throw new Error('0件');
    listings.push(...items);
    console.log(`${name}: ${items.length}件`);
  } catch (e) {
    failed.push(name);
    const kept = prev.listings.filter(x => x.marketplace === name);
    listings.push(...kept);
    console.log(`${name}: 失敗 (${e.message}) 前回${kept.length}件を保持`);
  }
  await sleep(1000);
}
const cutoff = Date.now() - 90 * 864e5;
const cleaned = listings.filter(x =>
  !(x.status === 'ended' && x.endedAt && new Date(x.endedAt) < cutoff) &&
  !(x.status === 'selling' && x.expiry && new Date(x.expiry + 'T23:59:59+09:00') < Date.now()));
const anyOk = failed.length < FETCHERS.length;
await writeFile(new URL('../data.json', import.meta.url), JSON.stringify({
  updatedAt: anyOk ? new Date().toISOString() : prev.updatedAt,
  failedMarkets: failed, listings: cleaned,
}, null, 1) + '\n');
console.log(`保存 ${cleaned.length}件 / 失敗: ${failed.join(', ') || 'なし'}`);
