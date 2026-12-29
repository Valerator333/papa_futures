/**
 * Funding Rate Monitor — Telegram bot for GitHub Actions
 *
 * How it works: the workflow starts every 5 minutes; each run stays alive for RUN_SECONDS
 * (default 270): it long-polls Telegram (menu buttons react within seconds) and polls the
 * exchanges once a minute. State is stored AES-256-GCM encrypted on the `bot-state` branch.
 *
 * Secrets: BOT_TOKEN, STATE_KEY (any long random string), ADMIN_ID (recommended),
 *          ALLOWED_USERS (optional, comma separated Telegram ids),
 *          RELAY_URL + RELAY_KEY (optional, for Binance/Bybit — see relay/)
 * RUN_SECONDS=0 → single pass (poll once and exit); menu then reacts only every 5 minutes.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/* ───────────────────────── Sources (exchanges) ───────────────────────── */

const SOURCES = {
  binance_um:    { ex: 'Binance', label: 'Binance USDⓈ-M',  f: fBinanceUM },
  binance_cm:    { ex: 'Binance', label: 'Binance COIN-M',  f: fBinanceCM },
  bybit_linear:  { ex: 'Bybit',   label: 'Bybit Linear',    f: () => fBybit('linear') },
  bybit_inverse: { ex: 'Bybit',   label: 'Bybit Inverse',   f: () => fBybit('inverse') },
  okx:           { ex: 'OKX',     label: 'OKX Swap',        f: fOkx },
  gate_usdt:     { ex: 'Gate',    label: 'Gate USDT',       f: () => fGate('usdt') },
  gate_btc:      { ex: 'Gate',    label: 'Gate BTC',        f: () => fGate('btc') },
  mexc:          { ex: 'MEXC',    label: 'MEXC',            f: fMexc },
  kucoin:        { ex: 'KuCoin',  label: 'KuCoin',          f: fKucoin },
};
const SRC_KEYS = Object.keys(SOURCES);

const nb = (b) => (b === 'XBT' ? 'BTC' : b);
const mk = (market, symbol, base, quote, ratePct, next, interval) => ({
  market, symbol, base: nb(base), quote, rate: ratePct, next: next || null, interval: interval || null,
});
function splitSymbol(sym) {
  const m = /^(.+?)(USDT|USDC|FDUSD|BUSD|USD)$/.exec(sym);
  return m ? { base: m[1], quote: m[2] } : { base: sym, quote: '' };
}

// Optional relay (a tiny function hosted outside the US, see relay/): used only for hosts that block US IPs
const RELAY_HOSTS = (process.env.RELAY_HOSTS || 'fapi.binance.com,dapi.binance.com,api.bybit.com').split(',').map((x) => x.trim());
async function getJson(url) {
  const relay = process.env.RELAY_URL && process.env.RELAY_KEY && RELAY_HOSTS.includes(new URL(url).hostname);
  const target = relay ? process.env.RELAY_URL + (process.env.RELAY_URL.includes('?') ? '&' : '?') + 'u=' + encodeURIComponent(url) : url;
  const headers = { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; FundingBot/1.0)' };
  if (relay) headers['x-relay-key'] = process.env.RELAY_KEY;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 12000);
  try {
    const r = await fetch(target, { signal: ctl.signal, headers });
    if (!r.ok) {
      const blocked = r.status === 451 || r.status === 403;
      const body = blocked ? '' : (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 100);
      throw new Error('HTTP ' + r.status + (blocked ? (relay ? ' (биржа блокирует и регион relay)' : ' (биржа блокирует регион сервера)') : body ? ': ' + body : ''));
    }
    return await r.json();
  } finally { clearTimeout(t); }
}

async function fBinanceUM() {
  const [pi, fi] = await Promise.all([
    getJson('https://fapi.binance.com/fapi/v1/premiumIndex'),
    getJson('https://fapi.binance.com/fapi/v1/fundingInfo').catch(() => []),
  ]);
  const iv = {};
  for (const x of fi) iv[x.symbol] = +x.fundingIntervalHours;
  const out = [];
  for (const x of pi) {
    if (x.lastFundingRate === '' || x.lastFundingRate == null || x.symbol.includes('_')) continue;
    const { base, quote } = splitSymbol(x.symbol);
    out.push(mk('USDⓈ-M', x.symbol, base, quote, +x.lastFundingRate * 100, +x.nextFundingTime, iv[x.symbol] || 8));
  }
  return out;
}

async function fBinanceCM() {
  const [pi, fi] = await Promise.all([
    getJson('https://dapi.binance.com/dapi/v1/premiumIndex'),
    getJson('https://dapi.binance.com/dapi/v1/fundingInfo').catch(() => []),
  ]);
  const iv = {};
  for (const x of fi) iv[x.symbol] = +x.fundingIntervalHours;
  const out = [];
  for (const x of pi) {
    if (!x.symbol.endsWith('_PERP') || x.lastFundingRate === '' || x.lastFundingRate == null) continue;
    const base = (x.pair || x.symbol.split('_')[0]).replace(/USD$/, '');
    out.push(mk('COIN-M', x.symbol, base, 'USD', +x.lastFundingRate * 100, +x.nextFundingTime, iv[x.symbol] || 8));
  }
  return out;
}

async function fBybit(cat) {
  const j = await getJson('https://api.bybit.com/v5/market/tickers?category=' + cat);
  if (j.retCode !== 0) throw new Error(j.retMsg || 'Bybit error');
  const out = [];
  for (const x of j.result.list) {
    if (!x.fundingRate || x.symbol.includes('-')) continue;
    let base, quote;
    if (x.symbol.endsWith('PERP')) { base = x.symbol.slice(0, -4); quote = 'USDC'; }
    else ({ base, quote } = splitSymbol(x.symbol));
    out.push(mk(cat === 'linear' ? 'Linear' : 'Inverse (COIN-M)', x.symbol, base, quote,
      +x.fundingRate * 100, +x.nextFundingTime, +x.fundingIntervalHour || 8));
  }
  return out;
}

async function fOkx() {
  const j = await getJson('https://www.okx.com/api/v5/public/funding-rate?instId=ANY');
  if (j.code !== '0') throw new Error(j.msg || 'OKX error');
  const out = [];
  for (const x of j.data) {
    const p = x.instId.split('-');
    if (p[2] !== 'SWAP' || x.fundingRate === '') continue;
    const ft = +x.fundingTime, nt = +x.nextFundingTime;
    const iv = ft && nt ? Math.round((nt - ft) / 3600000) : 8;
    out.push(mk(p[1] === 'USD' ? 'COIN-M' : 'USDⓈ-M', x.instId, p[0], p[1], +x.fundingRate * 100, ft, iv));
  }
  return out;
}

async function fGate(settle) {
  const all = [];
  for (let off = 0, i = 0; i < 20; i++) {
    const page = await getJson(`https://api.gateio.ws/api/v4/futures/${settle}/contracts?limit=100&offset=${off}`);
    if (!Array.isArray(page) || !page.length) break;
    all.push(...page);
    if (page.length < 100) break;
    off += page.length;
  }
  const out = [];
  for (const c of all) {
    if (c.in_delisting || c.funding_rate == null || c.funding_rate === '') continue;
    const [base, quote] = c.name.split('_');
    out.push(mk(settle === 'btc' ? 'BTC-M' : 'USDT-M', c.name, base, quote,
      +c.funding_rate * 100, +c.funding_next_apply * 1000, c.funding_interval ? c.funding_interval / 3600 : 8));
  }
  return out;
}

async function fMexc() {
  const j = await getJson('https://contract.mexc.com/api/v1/contract/funding_rate');
  if (!j.success) throw new Error('MEXC error ' + (j.code ?? ''));
  const out = [];
  for (const x of j.data) {
    if (x.fundingRate == null) continue;
    const [base, quote] = x.symbol.split('_');
    out.push(mk(quote === 'USD' ? 'COIN-M' : 'USDT-M', x.symbol, base, quote,
      +x.fundingRate * 100, +x.nextSettleTime, +x.collectCycle || 8));
  }
  return out;
}

async function fKucoin() {
  const j = await getJson('https://api-futures.kucoin.com/api/v1/contracts/active');
  if (!j.data) throw new Error('KuCoin error ' + (j.code ?? ''));
  const now = Date.now();
  const out = [];
  for (const x of j.data) {
    if (x.fundingFeeRate == null || !/^FF[WI]CSX$/.test(x.type || '')) continue;
    let next = null;
    if (x.nextFundingRateDateTime) next = +x.nextFundingRateDateTime;
    else if (x.nextFundingRateTime != null) next = now + +x.nextFundingRateTime;
    out.push(mk(x.isInverse ? 'COIN-M' : 'USDⓈ-M', x.symbol, x.baseCurrency, x.quoteCurrency,
      +x.fundingFeeRate * 100, next, x.fundingRateGranularity ? x.fundingRateGranularity / 3600000 : 8));
  }
  return out;
}

async function fetchSources(keys) {
  const res = await Promise.allSettled(keys.map((k) => SOURCES[k].f()));
  const data = {}, st = {};
  const t = Date.now();
  keys.forEach((k, i) => {
    const r = res[i];
    if (r.status === 'fulfilled' && r.value.length) {
      data[k] = r.value.filter((x) => Number.isFinite(x.rate)).map((x) => ({ ...x, src: k, ex: SOURCES[k].ex }));
      st[k] = { ok: true, n: data[k].length, t };
    } else {
      const err = r.status === 'rejected' ? String(r.reason?.message || r.reason) : 'пустой ответ';
      st[k] = { ok: false, err: err.slice(0, 120), t };
    }
  });
  return { data, st };
}

/* ───────────────────────── Helpers ───────────────────────── */

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const btn = (text, data) => ({ text, callback_data: data });
const kbd = (rows) => ({ inline_keyboard: rows });
const pad = (n) => String(n).padStart(2, '0');
const fmtNum = (n) => String(+(+n).toFixed(4));
const fmtRate = (r) => (r > 0 ? '+' : '') + r.toFixed(Math.abs(r) >= 0.01 ? 4 : 5) + '%';
const fmtCd = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
};
const fmtClock = (ms, tz) => {
  const d = new Date(ms + tz * 3600e3);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};
const tzLabel = (tz) => 'UTC' + (tz >= 0 ? '+' : '') + tz;
const DIR = { both: '↕️ и лонг, и шорт', pos: '🔴 только шорт (ставка +)', neg: '🟢 только лонг (ставка −)' };

/* ───────────────────────── KV / user model ───────────────────────── */

const kget = async (env, k, d) => { try { const v = await env.KV.get(k, 'json'); return v ?? d; } catch { return d; } };
const kput = (env, k, v) => env.KV.put(k, JSON.stringify(v));

function userDefaults(id) {
  return {
    id, on: true, th: 0.5, dir: 'both',
    src: Object.fromEntries(SRC_KEYS.map((k) => [k, true])),
    mode: 'all', wl: [], bl: [],
    rep: 'once', cd: 60, before: 0,
    q: { on: false, from: 23, to: 7 }, tz: 2,
    await: null, pm: null, blocked: false,
  };
}
async function getUser(env, id) {
  const s = await kget(env, 'u:' + id, null);
  const d = userDefaults(id);
  if (!s) return d;
  return { ...d, ...s, src: { ...d.src, ...s.src }, q: { ...d.q, ...s.q }, id };
}
const saveUser = (env, u) => kput(env, 'u:' + u.id, u);

async function registerUser(env, id) {
  const ids = await kget(env, 'users', []);
  if (!ids.includes(id)) { ids.push(id); await kput(env, 'users', ids); }
}
const isAdmin = (env, id) => !!env.ADMIN_ID && String(id) === String(env.ADMIN_ID).trim();
const isAllowed = (env, id) => {
  if (isAdmin(env, id)) return true;
  const list = (env.ALLOWED_USERS || '').split(',').map((s) => s.trim()).filter(Boolean);
  return !list.length || list.includes(String(id));
};

/* ───────────────────────── Filtering & alerts ───────────────────────── */

function pairHit(list, it) { return list.some((t) => t === it.base || t === it.base + it.quote); }
function pairOk(u, it) {
  if (pairHit(u.bl, it)) return false;
  return u.mode === 'list' ? pairHit(u.wl, it) : true;
}
function dirOk(u, r) { return u.dir === 'both' || (u.dir === 'pos' ? r > 0 : r < 0); }

function inQuiet(u, now) {
  if (!u.q.on || u.q.from === u.q.to) return false;
  const h = (new Date(now).getUTCHours() + u.tz + 48) % 24;
  return u.q.from < u.q.to ? h >= u.q.from && h < u.q.to : h >= u.q.from || h < u.q.to;
}

function selectAlerts(u, items, state, now) {
  const out = [];
  for (const it of items) {
    if (!pairOk(u, it) || !dirOk(u, it.rate) || Math.abs(it.rate) < u.th) continue;
    if (u.before > 0 && it.next && it.next - now > u.before * 60000) continue;
    const s = state[it.src + ':' + it.symbol];
    if (s) {
      if (u.rep === 'once' && it.next) { if (s[1] === it.next) continue; }
      else if (now - s[0] < (u.rep === 'once' ? 60 : u.cd) * 60000) continue;
    }
    out.push(it);
  }
  return out.sort((a, b) => Math.abs(b.rate) - Math.abs(a.rate));
}

const fmtAgo = (ms) => {
  const m = Math.floor(ms / 60000);
  if (m < 1) return 'только что';
  if (m < 60) return `${m} мин назад`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} ч ${m % 60} мин назад`;
  return `${Math.floor(h / 24)} д ${h % 24} ч назад`;
};

/* ---- links to the exchange pages ---- */
function futUrl(it) {
  const s = it.symbol;
  switch (it.src) {
    case 'binance_um': return `https://www.binance.com/en/futures/${s}`;
    case 'binance_cm': return `https://www.binance.com/en/delivery/${s}`;
    case 'bybit_linear': return s.endsWith('PERP') ? `https://www.bybit.com/trade/futures/usdc/${s}` : `https://www.bybit.com/trade/usdt/${s}`;
    case 'bybit_inverse': return `https://www.bybit.com/trade/inverse/${s}`;
    case 'okx': return `https://www.okx.com/trade-swap/${s.toLowerCase()}`;
    case 'gate_usdt': return `https://www.gate.io/futures/USDT/${s}`;
    case 'gate_btc': return `https://www.gate.io/futures/BTC/${s}`;
    case 'mexc': return `https://futures.mexc.com/exchange/${s}`;
    case 'kucoin': return `https://www.kucoin.com/futures/trade/${s}`;
  }
  return '';
}
function spotUrl(ex, base) {
  switch (ex) {
    case 'Binance': return `https://www.binance.com/en/trade/${base}_USDT?type=spot`;
    case 'Bybit': return `https://www.bybit.com/en/trade/spot/${base}/USDT`;
    case 'OKX': return `https://www.okx.com/trade-spot/${base.toLowerCase()}-usdt`;
    case 'Gate': return `https://www.gate.io/trade/${base}_USDT`;
    case 'MEXC': return `https://www.mexc.com/exchange/${base}_USDT`;
    case 'KuCoin': return `https://www.kucoin.com/trade/${base}-USDT`;
  }
  return '';
}

/* ---- spot lists (USDT pairs), refreshed every 6 hours ---- */
const bases = (syms) => syms.filter((x) => x.endsWith('USDT') && x.length > 4).map((x) => x.slice(0, -4));
const SPOT = {
  Binance: async () => bases((await getJson('https://data-api.binance.vision/api/v3/ticker/price')).map((x) => x.symbol)),
  Bybit: async () => {
    const j = await getJson('https://api.bybit.com/v5/market/tickers?category=spot');
    if (j.retCode !== 0) throw new Error(j.retMsg || 'Bybit error');
    return bases(j.result.list.map((x) => x.symbol));
  },
  OKX: async () => bases((await getJson('https://www.okx.com/api/v5/market/tickers?instType=SPOT')).data.map((x) => x.instId.replace('-', ''))),
  Gate: async () => bases((await getJson('https://api.gateio.ws/api/v4/spot/tickers')).map((x) => x.currency_pair.replace('_', ''))),
  MEXC: async () => bases((await getJson('https://api.mexc.com/api/v3/ticker/price')).map((x) => x.symbol)),
  KuCoin: async () => bases((await getJson('https://api.kucoin.com/api/v1/market/allTickers')).data.ticker.map((x) => x.symbol.replace('-', ''))),
};
async function refreshSpot(env, users, now) {
  const cur = { t: 0, d: {}, err: {}, ...(await kget(env, 'spot', {})) };
  if (now - cur.t < 6 * 3600e3) return cur;
  const exs = [...new Set(users.flatMap((u) => SRC_KEYS.filter((k) => u.src[k]).map((k) => SOURCES[k].ex)))].filter((e) => SPOT[e]);
  const res = await Promise.allSettled(exs.map((e) => SPOT[e]()));
  let failed = false;
  exs.forEach((e, i) => {
    if (res[i].status === 'fulfilled' && res[i].value.length) { cur.d[e] = [...new Set(res[i].value)]; delete cur.err[e]; }
    else { failed = true; cur.err[e] = String(res[i].reason?.message || 'пустой ответ').slice(0, 100); }
  });
  cur.t = failed ? now - 5.5 * 3600e3 : now; // after a failure retry in ~30 minutes
  await kput(env, 'spot', cur);
  return cur;
}
const spotSets = (spot) => Object.fromEntries(Object.entries((spot && spot.d) || {}).map(([e, a]) => [e, new Set(a)]));

/* ---- hedge: opposite position on spot or on another exchange's futures, whichever pays more ---- */
function buildIndex(items) {
  const m = new Map();
  for (const it of items) { if (!m.has(it.base)) m.set(it.base, []); m.get(it.base).push(it); }
  return m;
}
const per8 = (x) => (x.rate * 8) / (x.interval || 8);
function findHedge(it, idx, sets, u) {
  const sign = it.rate > 0 ? 1 : -1;
  const a8 = Math.abs(per8(it));
  let best = null;
  // spot: only for a positive rate (long spot against short futures); same exchange preferred
  if (sign === 1) {
    const exs = [...new Set(SRC_KEYS.filter((k) => u.src[k]).map((k) => SOURCES[k].ex))];
    const ex = exs.includes(it.ex) && sets[it.ex]?.has(it.base) ? it.ex : exs.find((e) => sets[e]?.has(it.base));
    if (ex) best = { type: 'spot', ex, net: a8 };
  }
  for (const c of idx.get(it.base) || []) {
    if (c.ex === it.ex) continue;
    const net = sign * (per8(it) - per8(c));
    if (!best || net > best.net + 1e-9) best = { type: 'fut', item: c, net };
  }
  return best;
}

function block(it, u, now, hedge) {
  const arrow = it.rate > 0 ? '📈' : '📉';
  const link = (url) => (url ? ` <a href="${esc(url)}">🔗</a>` : '');
  let cd = '—';
  if (it.next) cd = `<b>${fmtCd(it.next - now)}</b> (выплата в ${fmtClock(it.next, u.tz)} ${tzLabel(u.tz)})`;
  let h = '';
  if (hedge) {
    const n8 = (hedge.net >= 0 ? '+' : '') + hedge.net.toFixed(Math.abs(hedge.net) >= 0.01 ? 4 : 5) + '%';
    if (hedge.type === 'spot') {
      h = `🛡 Перекрыть: 🟢 <b>КУПИТЬ СПОТ</b> · ${esc(hedge.ex)} · ${esc(it.base)}/USDT${link(spotUrl(hedge.ex, it.base))}\n` +
          `    итого ≈ <b>${n8}</b> за 8ч (без комиссий и спреда)\n`;
    } else {
      const c = hedge.item;
      const side = it.rate > 0 ? '🟢 <b>ЛОНГ</b>' : '🔴 <b>ШОРТ</b>';
      h = `🛡 Перекрыть: ${side} · ${esc(c.ex)} ${esc(c.market)} · <code>${esc(c.symbol)}</code>${link(futUrl(c))}\n` +
          `    ставка там ${fmtRate(c.rate)}${c.interval ? ` (${fmtNum(c.interval)}ч)` : ''} · итого ≈ <b>${n8}</b> за 8ч (без комиссий и спреда)\n`;
    }
  }
  return (
    `🏦 Биржа: <b>${esc(it.ex)}</b>\n` +
    `📄 Фьючерс: <b>${esc(it.market)}</b> · <code>${esc(it.symbol)}</code>\n` +
    `🪙 Пара: <b>${esc(it.base)}${it.quote ? '/' + esc(it.quote) : ''}</b>${link(futUrl(it))}\n` +
    `${arrow} Ставка${it.interval ? ` (${fmtNum(it.interval)}ч)` : ''}: <b>${fmtRate(it.rate)}</b>\n` +
    `🎯 Позиция: ${it.rate > 0 ? '🔴 <b>ШОРТ</b> (ставку получают шорты)' : '🟢 <b>ЛОНГ</b> (ставку получают лонги)'}\n` +
    h +
    `⏳ Отсчёт: ${cd}`
  );
}

function chunkBlocks(head, blocks, maxLen = 3800) {
  const chunks = [];
  let cur = head, items = 0;
  blocks.forEach((b, i) => {
    if (cur.length + b.length + 2 > maxLen && items > 0) { chunks.push({ text: cur.trimEnd(), upto: i }); cur = ''; items = 0; }
    cur += b + '\n\n'; items++;
  });
  if (items) chunks.push({ text: cur.trimEnd(), upto: blocks.length });
  return chunks;
}

/* ───────────────────────── Telegram API ───────────────────────── */

async function tg(env, method, body) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return await r.json();
  } catch (e) { return { ok: false, description: String(e) }; }
}
async function show(env, chat, mid, scr) {
  const body = {
    chat_id: chat, text: scr.text, parse_mode: 'HTML',
    link_preview_options: { is_disabled: true }, reply_markup: scr.kb,
  };
  if (mid) {
    const r = await tg(env, 'editMessageText', { ...body, message_id: mid });
    if (r.ok || /not modified/i.test(r.description || '')) return r;
  }
  return tg(env, 'sendMessage', body);
}

/* ───────────────────────── Screens ───────────────────────── */

function main(u) {
  const act = SRC_KEYS.filter((k) => u.src[k]).length;
  const pairs = u.mode === 'all'
    ? 'все пары' + (u.bl.length ? ` (кроме ${u.bl.length})` : '')
    : `только список (${u.wl.length})` + (u.bl.length ? `, исключения ${u.bl.length}` : '');
  const rep = u.rep === 'once' ? 'раз за период выплаты' : `не чаще раза в ${u.cd} мин`;
  const bf = u.before ? `за ≤ ${u.before} мин до выплаты` : 'в любой момент';
  const qh = u.q.on ? `🌙 ${pad(u.q.from)}:00–${pad(u.q.to)}:00 (${tzLabel(u.tz)})` : 'выкл';
  const text =
    `📡 <b>Мониторинг ставок финансирования</b>\n\n` +
    `Статус: ${u.on ? '🟢 включён' : '🔴 выключен'}\n` +
    `Порог: <b>±${fmtNum(u.th)}%</b> (по модулю)\n` +
    `Направление: ${DIR[u.dir]}\n` +
    `Биржи: <b>${act}</b> из ${SRC_KEYS.length}\n` +
    `Пары: ${pairs}\n` +
    `Повторы: ${rep}\n` +
    `Уведомлять: ${bf}\n` +
    `Тихие часы: ${qh}`;
  const kb = kbd([
    [btn(u.on ? '🔴 Выключить мониторинг' : '🟢 Включить мониторинг', 'tg')],
    [btn(`📊 Порог ±${fmtNum(u.th)}%`, 'th'), btn('🏦 Биржи', 'ex')],
    [btn('🪙 Пары', 'pr'), btn('🧭 Направление', 'dir')],
    [btn('🔁 Повторы', 'rp'), btn('⏳ До выплаты', 'bf')],
    [btn('🌙 Тихие часы', 'q'), btn('🔍 Сейчас', 'now')],
    [btn('🩺 Статус бирж', 'st'), btn('♻️ Сброс', 'rs')],
  ]);
  return { text, kb };
}

function thScreen(u) {
  return {
    text:
      `📊 <b>Порог ставки</b>\n\nСейчас: <b>±${fmtNum(u.th)}%</b>\n\n` +
      `Значение задаётся вручную и проверяется по модулю: при 1,23 бот пришлёт ставки от +1,23% (🔴 шорт) ` +
      `и от −1,23% и ниже (🟢 лонг).`,
    kb: kbd([[btn('✏️ Ввести значение', 'th:in')], [btn('◀️ Назад', 'm')]]),
  };
}

function exScreen(u) {
  const rows = [];
  for (let i = 0; i < SRC_KEYS.length; i += 2) {
    rows.push(SRC_KEYS.slice(i, i + 2).map((k) => btn((u.src[k] ? '✅ ' : '⬜ ') + SOURCES[k].label, 'ex:t:' + k)));
  }
  rows.push([btn('✅ Все', 'ex:all'), btn('⬜ Ни одной', 'ex:none')]);
  rows.push([btn('◀️ Назад', 'm')]);
  return { text: `🏦 <b>Биржи и рынки</b>\n\nОтмеченные опрашиваются одновременно.`, kb: kbd(rows) };
}

function prScreen(u) {
  return {
    text:
      `🪙 <b>Пары</b>\n\nРежим: <b>${u.mode === 'all' ? '🌐 все пары на выбранных биржах' : '📋 только пары из списка'}</b>\n` +
      `В списке: ${u.wl.length} · Исключения: ${u.bl.length}\n\n` +
      `Запись в списке:\n• <code>BTC</code> — монета на всех рынках\n• <code>BTCUSDT</code> или <code>BTC/USDT</code> — конкретная пара\n` +
      `Исключения работают в обоих режимах.`,
    kb: kbd([
      [btn(u.mode === 'all' ? '🔀 Перейти на «только список»' : '🔀 Перейти на «все пары»', 'pr:mode')],
      [btn('➕ В список', 'add:wl'), btn(`📋 Список (${u.wl.length})`, 'ls:wl:0')],
      [btn('➕ В исключения', 'add:bl'), btn(`🚫 Исключения (${u.bl.length})`, 'ls:bl:0')],
      [btn('◀️ Назад', 'm')],
    ]),
  };
}

function listScreen(u, kind, page) {
  const arr = kind === 'wl' ? u.wl : u.bl;
  const title = kind === 'wl' ? '📋 Список пар' : '🚫 Исключения';
  const per = 24, pages = Math.max(1, Math.ceil(arr.length / per));
  page = Math.min(Math.max(0, page), pages - 1);
  const sl = arr.slice(page * per, page * per + per);
  const rows = [];
  for (let i = 0; i < sl.length; i += 3) rows.push(sl.slice(i, i + 3).map((t) => btn('❌ ' + t, `rm:${kind}:${t}`)));
  if (pages > 1) rows.push([btn('◀️', `ls:${kind}:${page - 1}`), btn(`${page + 1}/${pages}`, 'noop'), btn('▶️', `ls:${kind}:${page + 1}`)]);
  rows.push([btn('➕ Добавить', 'add:' + kind), btn('🗑 Очистить', 'clr:' + kind)]);
  rows.push([btn('◀️ К парам', 'pr')]);
  return {
    text: `${title} (${arr.length})\n\n` + (arr.length ? 'Нажмите на запись, чтобы удалить её.' : 'Пока пусто.'),
    kb: kbd(rows),
  };
}

function addPrompt(kind) {
  return {
    text:
      `➕ <b>${kind === 'wl' ? 'Добавить в список' : 'Добавить в исключения'}</b>\n\n` +
      `Отправьте одним сообщением через пробел, запятую или с новой строки.\n` +
      `<code>BTC</code> — монета на всех рынках, <code>BTCUSDT</code> / <code>BTC/USDT</code> — конкретная пара.\n\n` +
      `Пример: <code>BTC ETH SOL/USDT 1000PEPE</code>`,
    kb: kbd([[btn('✖️ Отмена', 'cx:' + kind)]]),
  };
}

function dirScreen(u) {
  return {
    text: `🧭 <b>Направление ставки</b>\n\nСтавка +: платят лонги, выгодно открывать 🔴 шорт.\nСтавка −: платят шорты, выгодно открывать 🟢 лонг.\nЗдесь можно оставить уведомления только по одной стороне.`,
    kb: kbd([
      ...Object.entries(DIR).map(([k, v]) => [btn((u.dir === k ? '✅ ' : '') + v, 'dir:' + k)]),
      [btn('◀️ Назад', 'm')],
    ]),
  };
}

function rpScreen(u) {
  const mk2 = (m) => btn((u.rep === 'cd' && u.cd === m ? '✅ ' : '') + (m >= 60 ? m / 60 + ' ч' : m + ' мин'), 'rp:cd:' + m);
  return {
    text:
      `🔁 <b>Повторные уведомления</b>\n\n` +
      `• <b>Раз за период</b> — по каждой паре одно уведомление до следующей выплаты.\n` +
      `• <b>Каждые N минут</b> — пока ставка выше порога, напоминать с этим интервалом.`,
    kb: kbd([
      [btn((u.rep === 'once' ? '✅ ' : '') + 'Раз за период выплаты', 'rp:once')],
      [mk2(15), mk2(30), mk2(60)],
      [mk2(120), mk2(180), mk2(360)],
      [btn('◀️ Назад', 'm')],
    ]),
  };
}

function bfScreen(u) {
  const b = (m) => btn((u.before === m ? '✅ ' : '') + (m === 0 ? 'Всегда' : m >= 60 ? m / 60 + ' ч' : m + ' мин'), 'bf:' + m);
  return {
    text:
      `⏳ <b>Когда уведомлять</b>\n\nПрисылать, только если до выплаты осталось не больше выбранного времени. ` +
      `Если ставка высокая слишком рано — бот подождёт и пришлёт ближе к выплате.`,
    kb: kbd([[b(0), b(5), b(15), b(30)], [b(60), b(120), b(240)], [btn('◀️ Назад', 'm')]]),
  };
}

function qScreen(u) {
  return {
    text:
      `🌙 <b>Тихие часы</b>\n\nСтатус: ${u.q.on ? '🟢 включены' : '⬜ выключены'}\n` +
      `Не беспокоить с <b>${pad(u.q.from)}:00</b> до <b>${pad(u.q.to)}:00</b> (${tzLabel(u.tz)})\n\n` +
      `Уведомления, пропущенные в тихие часы, придут после их окончания, если ставка всё ещё выше порога.`,
    kb: kbd([
      [btn(u.q.on ? '⬜ Выключить' : '🟢 Включить', 'q:t')],
      [btn('◀️', 'q:f:-1'), btn(`С ${pad(u.q.from)}:00`, 'noop'), btn('▶️', 'q:f:1')],
      [btn('◀️', 'q:e:-1'), btn(`До ${pad(u.q.to)}:00`, 'noop'), btn('▶️', 'q:e:1')],
      [btn('◀️', 'q:z:-1'), btn(`Пояс ${tzLabel(u.tz)}`, 'noop'), btn('▶️', 'q:z:1')],
      [btn('◀️ Назад', 'm')],
    ]),
  };
}

function rsScreen() {
  return {
    text: `♻️ <b>Сбросить все настройки к значениям по умолчанию?</b>`,
    kb: kbd([[btn('Да, сбросить', 'rs:y'), btn('Отмена', 'm')]]),
  };
}
function clrScreen(kind) {
  return {
    text: `🗑 Очистить ${kind === 'wl' ? 'список пар' : 'исключения'}?`,
    kb: kbd([[btn('Да, очистить', 'clr:' + kind + ':y'), btn('Отмена', 'ls:' + kind + ':0')]]),
  };
}

async function nowScreen(env, u) {
  const snap = await kget(env, 'snap', null);
  const back = kbd([[btn('🔄 Обновить', 'now'), btn('◀️ Назад', 'm')]]);
  if (!snap) return { text: `🔍 Данные ещё не собраны. Бот опрашивает биржи раз в минуту, данные для этого экрана обновляются раз в минуту — подождите немного и нажмите «Обновить».`, kb: back };
  const now = Date.now();
  let items = [];
  const missing = [];
  for (const k of SRC_KEYS) {
    if (!u.src[k]) continue;
    const arr = snap.d[k];
    if (!arr) { missing.push(SOURCES[k].label); continue; }
    for (const a of arr) items.push({ src: k, ex: SOURCES[k].ex, symbol: a[0], base: a[1], quote: a[2], rate: a[3], next: a[4], interval: a[5], market: a[6] });
  }
  const all = items;
  items = items.filter((it) => pairOk(u, it) && dirOk(u, it.rate));
  items.sort((a, b) => Math.abs(b.rate) - Math.abs(a.rate));
  const idx = buildIndex(all);
  const sets = spotSets(await kget(env, 'spot', null));
  const parts = [];
  let len = 400;
  for (const it of items.slice(0, u.mode === 'list' ? 12 : 8)) {
    const b = block(it, u, now, findHedge(it, idx, sets, u));
    if (len + b.length > 3700) break;
    parts.push(b); len += b.length + 2;
  }
  let text = `🔍 <b>Найдено ставок: ${parts.length}</b> · ${fmtAgo(now - snap.t)}\n<i>${u.mode === 'list' ? 'Ваши пары' : 'Топ по модулю'}</i>\n\n`;
  text += parts.length ? parts.join('\n\n') : 'Нет подходящих данных по текущим фильтрам.';
  if (missing.length) text += `\n\n⚠️ Нет данных: ${esc(missing.join(', '))}`;
  return { text, kb: back };
}

async function stScreen(env, u) {
  const snap = await kget(env, 'snap', null);
  const back = kbd([[btn('🔄 Обновить', 'st'), btn('◀️ Назад', 'm')]]);
  if (!snap) return { text: `🩺 Данных пока нет — первый снимок появится в течение минуты.`, kb: back };
  const lines = SRC_KEYS.map((k) => {
    const s = snap.st[k];
    const on = u.src[k] ? '' : ' <i>(выкл у вас)</i>';
    if (!s) return `⚪️ ${SOURCES[k].label}: не опрашивалась${on}`;
    return s.ok ? `✅ ${SOURCES[k].label}: ${s.n} инстр.${on}` : `❌ ${SOURCES[k].label}: ${esc(s.err)}${on}`;
  });
  const age = Math.round((Date.now() - snap.t) / 60000);
  return { text: `🩺 <b>Статус бирж</b> · ${age} мин назад\n\n${lines.join('\n')}`, kb: back };
}

const HELP =
  `📡 <b>Бот мониторинга ставок финансирования</b>\n\n` +
  `Каждую минуту опрашивает фьючерсные рынки выбранных бирж и присылает пары, у которых ставка по модулю не ниже вашего порога.\n\n` +
  `/menu — настройки\n/now — текущие ставки\n/cancel — отменить ввод\n/help — эта справка`;

/* ───────────────────────── Update handling ───────────────────────── */

const parseNum = (s) => {
  const v = +String(s).trim().replace(',', '.');
  return /^\d+([.,]\d+)?$/.test(String(s).trim()) && v > 0 && v <= 100 ? v : null;
};
function parseTokens(text) {
  const ok = [], bad = [];
  for (let t of text.toUpperCase().split(/[\s,;]+/).filter(Boolean)) {
    t = t.replace(/[\/\-_]/g, '');
    if (t.endsWith('PERP') && t.length > 4) t = t.slice(0, -4);
    if (t === 'XBT') t = 'BTC';
    (/^[A-Z0-9]{1,20}$/.test(t) ? ok : bad).push(t);
  }
  return { ok, bad };
}

async function route(env, u, data) {
  const [a, b, c] = data.split(':');
  const keepPage = (arr, i) => Math.floor(Math.max(0, i) / 24);
  switch (a) {
    case 'm': u.await = null; return main(u);
    case 'tg': u.on = !u.on; return main(u);
    case 'th':
      if (b === 'in') {
        u.await = 'th';
        return { text: `✏️ Введите порог в процентах, например <code>1,23</code>\n\nСейчас: ±${fmtNum(u.th)}%`, kb: kbd([[btn('✖️ Отмена', 'cx:th')]]) };
      }
      return thScreen(u);
    case 'ex':
      if (b === 't') u.src[c] = !u.src[c];
      else if (b === 'all') SRC_KEYS.forEach((k) => (u.src[k] = true));
      else if (b === 'none') SRC_KEYS.forEach((k) => (u.src[k] = false));
      return exScreen(u);
    case 'pr':
      if (b === 'mode') u.mode = u.mode === 'all' ? 'list' : 'all';
      return prScreen(u);
    case 'ls': return listScreen(u, b, +c || 0);
    case 'add': u.await = 'add_' + b; return addPrompt(b);
    case 'rm': {
      const arr = b === 'wl' ? u.wl : u.bl;
      const i = arr.indexOf(c);
      if (i >= 0) arr.splice(i, 1);
      return listScreen(u, b, keepPage(arr, i));
    }
    case 'clr':
      if (c === 'y') { if (b === 'wl') u.wl = []; else u.bl = []; return listScreen(u, b, 0); }
      return clrScreen(b);
    case 'cx': {
      u.await = null;
      if (b === 'th') return thScreen(u);
      return listScreen(u, b, 0);
    }
    case 'dir': if (b) u.dir = b; return dirScreen(u);
    case 'rp':
      if (b === 'once') u.rep = 'once';
      else if (b === 'cd') { u.rep = 'cd'; u.cd = +c; }
      return rpScreen(u);
    case 'bf': if (b !== undefined) u.before = +b; return bfScreen(u);
    case 'q': {
      const d = +c;
      if (b === 't') u.q.on = !u.q.on;
      else if (b === 'f') u.q.from = (u.q.from + d + 24) % 24;
      else if (b === 'e') u.q.to = (u.q.to + d + 24) % 24;
      else if (b === 'z') u.tz = Math.min(14, Math.max(-12, u.tz + d));
      return qScreen(u);
    }
    case 'rs':
      if (b === 'y') { const keep = u.id; Object.assign(u, userDefaults(keep)); return main(u); }
      return rsScreen();
    case 'now': return nowScreen(env, u);
    case 'st': return stScreen(env, u);
    default: return null;
  }
}

async function onCallback(env, cq) {
  const chat = cq.message?.chat?.id, mid = cq.message?.message_id;
  if (!chat) return;
  if (!isAllowed(env, cq.from.id)) { await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'Нет доступа', show_alert: true }); return; }
  await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id });
  if (cq.data === 'noop') return;
  if (cq.data.startsWith('adm:')) return onAdminCb(env, cq);
  const u = await getUser(env, chat);
  const before = JSON.stringify(u);
  const scr = await route(env, u, cq.data);
  if (JSON.stringify(u) !== before) { u.pm = mid; await saveUser(env, u); }
  if (u.await && !u.pm) { u.pm = mid; await saveUser(env, u); }
  if (scr) await show(env, chat, mid, scr);
}

async function onMessage(env, msg) {
  const chat = msg.chat.id;
  if (msg.chat.type !== 'private' || !msg.text) return;
  if (!isAllowed(env, msg.from.id)) { await tg(env, 'sendMessage', { chat_id: chat, text: '⛔️ У вас нет доступа к этому боту.' }); return; }
  const known = await kget(env, 'u:' + chat, null);
  const u = await getUser(env, chat);
  if (!known) {
    await saveUser(env, u); await registerUser(env, chat);
    if (!isAdmin(env, chat)) {
      const f = msg.from;
      await notifyAdmin(env, `👤 Новый пользователь: ${esc([f.first_name, f.last_name].filter(Boolean).join(' ') || '—')}${f.username ? ' @' + esc(f.username) : ''} (<code>${chat}</code>)`);
    }
  }
  const text = msg.text.trim();
  const cmd = text.startsWith('/') ? text.split(/[\s@]/)[0].toLowerCase() : null;

  if (cmd === '/start' || cmd === '/menu') {
    u.await = null; u.blocked = false;
    const r = await show(env, chat, null, main(u));
    u.pm = r?.result?.message_id ?? null;
    await saveUser(env, u);
    if (cmd === '/start') await tg(env, 'sendMessage', { chat_id: chat, text: HELP, parse_mode: 'HTML' });
    return;
  }
  if (cmd === '/status') {
    if (!env.ADMIN_ID) await tg(env, 'sendMessage', { chat_id: chat, text: 'Админ не задан: добавьте переменную ADMIN_ID (ваш Telegram ID).' });
    else if (!isAdmin(env, chat)) await tg(env, 'sendMessage', { chat_id: chat, text: '⛔️ Команда доступна только администратору.' });
    else await show(env, chat, null, await adminStatus(env));
    return;
  }
  if (cmd === '/help') { await tg(env, 'sendMessage', { chat_id: chat, text: HELP, parse_mode: 'HTML' }); return; }
  if (cmd === '/cancel') { u.await = null; await saveUser(env, u); await show(env, chat, null, main(u)); return; }
  if (cmd === '/now') { await show(env, chat, null, await nowScreen(env, u)); return; }

  // text input for pending prompts
  if (u.await === 'th') {
    const v = parseNum(text);
    if (v === null) { await tg(env, 'sendMessage', { chat_id: chat, text: 'Не понял. Введите число больше 0, например 1,23' }); return; }
    u.th = v; u.await = null;
  } else if (u.await === 'add_wl' || u.await === 'add_bl') {
    const kind = u.await.slice(4);
    const arr = kind === 'wl' ? u.wl : u.bl;
    const { ok, bad } = parseTokens(text);
    if (!ok.length) { await tg(env, 'sendMessage', { chat_id: chat, text: 'Не нашёл подходящих записей. Пример: BTC ETH SOL/USDT' }); return; }
    for (const t of ok) if (!arr.includes(t) && arr.length < 200) arr.push(t);
    u.await = null;
    await saveUser(env, u);
    await tg(env, 'deleteMessage', { chat_id: chat, message_id: msg.message_id });
    await show(env, chat, u.pm, listScreen(u, kind, 0));
    if (bad.length) await tg(env, 'sendMessage', { chat_id: chat, text: 'Пропущено (неверный формат): ' + bad.join(', ') });
    return;
  } else {
    await tg(env, 'sendMessage', { chat_id: chat, text: 'Откройте меню: /menu' });
    return;
  }
  await saveUser(env, u);
  await tg(env, 'deleteMessage', { chat_id: chat, message_id: msg.message_id });
  await show(env, chat, u.pm, thScreen(u));
}

async function handleUpdate(env, upd) {
  if (upd.callback_query) return onCallback(env, upd.callback_query);
  if (upd.message) return onMessage(env, upd.message);
}

/* ───────────────────────── Admin: notifications & /status ───────────────────────── */

const utcClock = (ms) => new Date(ms).toISOString().slice(11, 19) + ' UTC';
const utcHM = (ms) => new Date(ms).toISOString().slice(11, 16) + ' UTC';
const fmtDur = (ms) => {
  const m = Math.round(ms / 60000);
  return m < 60 ? `${m} мин` : `${Math.floor(m / 60)} ч ${m % 60} мин`;
};
let lastErrMem = 0; // in-isolate rate limit, works even if KV itself is broken

async function admGet(env) {
  const a = await kget(env, 'adm', {});
  return { fail: {}, mute: false, lastErr: 0, lastErrMsg: '', ...a };
}
async function notifyAdmin(env, text) {
  if (!env.ADMIN_ID) return;
  try {
    const a = await admGet(env);
    if (a.mute) return;
    await tg(env, 'sendMessage', { chat_id: env.ADMIN_ID, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
  } catch (e) { console.error('notifyAdmin', e); }
}
// internal errors: at most one message per 30 minutes
async function reportError(env, where, e) {
  console.error(where, e);
  try {
    if (!env.ADMIN_ID) return;
    const now = Date.now();
    const a = await admGet(env);
    if (now - Math.max(a.lastErr, lastErrMem) < 30 * 60000) return;
    lastErrMem = now;
    const msg = `${where}: ${String(e?.message || e).slice(0, 200)}`;
    if (!a.mute) {
      await tg(env, 'sendMessage', { chat_id: env.ADMIN_ID, text: `⚠️ <b>Ошибка бота</b>\n<code>${esc(msg)}</code>\n\nПовторные ошибки в ближайшие 30 минут не дублируются. Подробности: /status`, parse_mode: 'HTML' });
    }
    a.lastErr = now; a.lastErrMsg = msg;
    await kput(env, 'adm', a);
  } catch (e2) { console.error('reportError', e2); }
}

// exchange is reported as down only after 5 minutes of continuous failures; recovery is reported too
async function trackSources(env, st, now) {
  const a = await admGet(env);
  let dirty = false;
  const msgs = [];
  for (const k of Object.keys(a.fail)) if (!(k in st)) { delete a.fail[k]; dirty = true; }
  for (const [k, s] of Object.entries(st)) {
    const f = a.fail[k];
    if (!s.ok) {
      if (!f) { a.fail[k] = { since: now, err: s.err, n: false }; dirty = true; }
      else if (!f.n && now - f.since >= 5 * 60000) {
        f.n = true; f.err = s.err; dirty = true;
        msgs.push(`❌ <b>${esc(SOURCES[k].label)}</b> недоступна с ${utcHM(f.since)}\n<code>${esc(s.err)}</code>`);
      }
    } else if (f) {
      if (f.n) msgs.push(`✅ <b>${esc(SOURCES[k].label)}</b> снова работает (простой ${fmtDur(now - f.since)})`);
      delete a.fail[k]; dirty = true;
    }
  }
  if (dirty) await kput(env, 'adm', a);
  if (msgs.length && env.ADMIN_ID && !a.mute) {
    await tg(env, 'sendMessage', { chat_id: env.ADMIN_ID, text: msgs.join('\n\n'), parse_mode: 'HTML' });
  }
}

async function adminStatus(env) {
  const now = Date.now();
  const [snap, adm, ids, me, wh, spot] = await Promise.all([
    kget(env, 'snap', null), admGet(env), kget(env, 'users', []),
    tg(env, 'getMe', {}), tg(env, 'getWebhookInfo', {}), kget(env, 'spot', null),
  ]);
  const L = ['🛠 <b>Статус бота</b>', ''];
  if (!snap?.run) {
    L.push('⏱ Опрос бирж: ⚪️ отчётов ещё нет');
  } else {
    const age = Math.round((now - snap.run.t) / 60000);
    L.push(`⏱ Опрос бирж: ${age <= 12 ? '✅' : '❌'} последний ${age} мин назад, цикл ${(snap.run.ms / 1000).toFixed(1)} с`);
    if (age > 12) L.push('   ⚠️ Опроса давно не было — проверьте вкладку Actions в репозитории (расписание GitHub может задерживаться или быть отключено)');
  }
  L.push(`👥 Пользователи: ${ids.length}` + (snap?.run ? `, активных: ${snap.run.active}` : ''));
  L.push('', '🏦 <b>Биржи</b>');
  for (const k of SRC_KEYS) {
    const f = adm.fail[k], s = snap?.st?.[k], name = esc(SOURCES[k].label);
    if (f) L.push(`❌ ${name}: ${esc(f.err)} (с ${utcHM(f.since)})`);
    else if (s?.ok) L.push(`✅ ${name}: ${s.n} инстр.`);
    else if (s) L.push(`⚠️ ${name}: ${esc(s.err)}`);
    else L.push(`⚪️ ${name}: не опрашивается`);
  }
  if (spot) {
    const parts = [];
    for (const e of Object.keys(spot.d || {})) parts.push(`✅ ${esc(e)} ${spot.d[e].length}`);
    for (const e of Object.keys(spot.err || {})) parts.push(`❌ ${esc(e)}: ${esc(spot.err[e])}`);
    L.push('', '🪙 <b>Спот-списки (для хеджа)</b>', parts.join('\n') || '⚪️ нет данных');
  }
  L.push('', '🤖 <b>Telegram</b>');
  L.push(me.ok ? `✅ Бот: @${esc(me.result.username)}` : `❌ getMe: ${esc(me.description || 'нет ответа')}`);
  if (wh.ok) {
    const w = wh.result;
    L.push(w.url ? `✅ Вебхук установлен, в очереди: ${w.pending_update_count}` : '❌ Вебхук не установлен — откройте /setup');
    if (w.last_error_message) L.push(`⚠️ Ошибка вебхука: ${esc(w.last_error_message)} (${utcHM(w.last_error_date * 1000)})`);
  } else L.push(`❌ getWebhookInfo: ${esc(wh.description || 'нет ответа')}`);
  if (adm.lastErrMsg) L.push('', `🧯 Последняя внутренняя ошибка (${fmtDur(now - adm.lastErr)} назад):\n<code>${esc(adm.lastErrMsg)}</code>`);
  L.push('', `🔔 Уведомления админу: ${adm.mute ? 'выключены' : 'включены'}`, `Проверено: ${utcClock(now)}`);
  return {
    text: L.join('\n'),
    kb: kbd([[btn('🔄 Обновить', 'adm:st'), btn(adm.mute ? '🔔 Включить уведомления' : '🔕 Выключить уведомления', 'adm:mute')]]),
  };
}

async function onAdminCb(env, cq) {
  if (!isAdmin(env, cq.from.id)) return;
  if (cq.data === 'adm:mute') {
    const a = await admGet(env);
    a.mute = !a.mute;
    await kput(env, 'adm', a);
  }
  await show(env, cq.message.chat.id, cq.message.message_id, await adminStatus(env));
}

/* ───────────────────────── Cron: poll & notify ───────────────────────── */

async function runCron(env) {
  const t0 = Date.now(), now = t0;
  if (!env.KV) throw new Error('KV namespace не привязан (Settings → Bindings → KV namespace)');
  const ids = (await env.KV.get('users', 'json')) || []; // a KV failure propagates and reaches the admin
  const run = { users: ids.length, active: 0, sent: 0, err: 0 };
  const users = (await Promise.all(ids.map((id) => getUser(env, id)))).filter((u) => u.on && !u.blocked && isAllowed(env, u.id));
  run.active = users.length;
  const need = [...new Set(users.flatMap((u) => SRC_KEYS.filter((k) => u.src[k])))];
  let data = {}, st = {};
  const tFetch = Date.now();
  if (need.length) ({ data, st } = await fetchSources(need));
  await trackSources(env, st, now);
  let sets = {};
  if (users.length) { try { sets = spotSets(await refreshSpot(env, users, now)); } catch (e) { await reportError(env, 'spot', e); } }

  for (const u of users) {
    try {
      if (inQuiet(u, now)) continue;
      const items = SRC_KEYS.filter((k) => u.src[k] && data[k]).flatMap((k) => data[k]);
      if (!items.length) continue;
      const state = await kget(env, 's:' + u.id, {});
      const hits = selectAlerts(u, items, state, now);
      if (!hits.length) continue;

      const idx = buildIndex(items);
      const sendT = Date.now();
      const head = `🔍 <b>Найдено ставок: ${hits.length}</b> · ${fmtAgo(sendT - tFetch)}\n\n`;
      const chunks = chunkBlocks(head, hits.map((it) => block(it, u, sendT, findHedge(it, idx, sets, u)))).slice(0, 5);
      let sent = 0, dirty = false;
      for (const ch of chunks) {
        const r = await tg(env, 'sendMessage', { chat_id: u.id, text: ch.text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
        if (r.ok) {
          for (let i = sent; i < ch.upto; i++) state[hits[i].src + ':' + hits[i].symbol] = [now, hits[i].next || 0];
          sent = ch.upto; dirty = true;
        } else {
          if (r.error_code === 403) {
            u.blocked = true; await saveUser(env, u);
            await notifyAdmin(env, `🚫 Пользователь <code>${u.id}</code> заблокировал бота — уведомления для него отключены.`);
          } else run.err++;
          break;
        }
      }
      run.sent += sent;
      if (dirty) {
        for (const k of Object.keys(state)) if (now - state[k][0] > 36 * 3600e3) delete state[k];
        await kput(env, 's:' + u.id, state);
      }
    } catch (e) { run.err++; await reportError(env, 'user ' + u.id, e); }
  }

  // snapshot for /now, status screens and the admin heartbeat
  {
    const d = {};
    for (const k of Object.keys(data)) {
      d[k] = data[k].map((x) => [x.symbol, x.base, x.quote, +x.rate.toFixed(5), x.next, x.interval, x.market]);
    }
    await kput(env, 'snap', { t: now, st, d, run: { ...run, t: now, ms: Date.now() - t0 } });
  }
}


/* ───────────────────────── State: encrypted JSON file + KV-compatible shim ───────────────────────── */

const STATE_DIR = process.env.STATE_DIR || 'state';
const STATE_FILE = STATE_DIR + '/db.enc';
let db = {};
let dirty = false;
let _key = null;
const aesKey = () => (_key ||= crypto.scryptSync(process.env.STATE_KEY, 'fundbot-v1', 32));

function encrypt(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', aesKey(), iv);
  const enc = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}
function decrypt(b64) {
  const b = Buffer.from(b64, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', aesKey(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
}
function loadState() {
  if (!fs.existsSync(STATE_FILE)) return {};
  try { return decrypt(fs.readFileSync(STATE_FILE, 'utf8').trim()); }
  catch (e) { throw new Error('Не удалось расшифровать state/db.enc — проверьте секрет STATE_KEY (' + e.message + ')'); }
}
function persist() {
  if (!dirty) return;
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE + '.tmp', encrypt(db));
  fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
  dirty = false;
}

const KV = {
  async get(k, type) {
    const v = db[k];
    if (v === undefined) return null;
    return type === 'json' ? structuredClone(v) : typeof v === 'string' ? v : JSON.stringify(v);
  },
  async put(k, v) { try { db[k] = JSON.parse(v); } catch { db[k] = v; } dirty = true; },
  async delete(k) { delete db[k]; dirty = true; },
  async list() { return { keys: Object.keys(db).map((name) => ({ name })) }; },
};

/* ───────────────────────── Main loop ───────────────────────── */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollUpdates(env, timeoutSec) {
  const r = await tg(env, 'getUpdates', { offset: db.offset || 0, timeout: timeoutSec, allowed_updates: ['message', 'callback_query'] });
  if (!r.ok) {
    console.error('getUpdates failed:', r.description);
    await sleep(2000);
    return;
  }
  for (const upd of r.result) {
    db.offset = upd.update_id + 1; dirty = true;
    try { await handleUpdate(env, upd); } catch (e) { await reportError(env, 'update', e); }
  }
  persist();
}

async function start() {
  for (const v of ['BOT_TOKEN', 'STATE_KEY']) if (!process.env[v]) throw new Error(`Не задан секрет ${v}`);
  const env = { BOT_TOKEN: process.env.BOT_TOKEN, ADMIN_ID: process.env.ADMIN_ID || '', ALLOWED_USERS: process.env.ALLOWED_USERS || '', KV };
  db = loadState();
  process.on('SIGTERM', () => { try { persist(); } finally { process.exit(0); } });

  // polling mode requires that no webhook is set (e.g. left over from the Cloudflare version)
  await tg(env, 'deleteWebhook', { drop_pending_updates: false });
  if (!db.started) {
    db.started = Date.now(); dirty = true;
    await notifyAdmin(env, '✅ Бот запущен на GitHub Actions. Проверка: /status');
  }

  const runMs = (process.env.RUN_SECONDS === undefined ? 270 : +process.env.RUN_SECONDS) * 1000;
  const deadline = Date.now() + runMs;
  let nextPoll = 0;

  await pollUpdates(env, 0); // handle button presses that piled up between runs
  do {
    if (Date.now() >= nextPoll) {
      nextPoll = Date.now() + 60000;
      try { await runCron(env); } catch (e) { await reportError(env, 'poll', e); }
      persist();
    }
    const secs = Math.floor(Math.min(8, (nextPoll - Date.now()) / 1000, (deadline - Date.now()) / 1000));
    await pollUpdates(env, Math.max(0, secs));
  } while (Date.now() < deadline);
  persist();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  start().catch((e) => { console.error(e); process.exit(1); });
}

export { start, runCron, handleUpdate, loadState, persist, KV, SOURCES, findHedge, buildIndex, block, fmtAgo, futUrl, spotUrl };
