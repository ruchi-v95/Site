// 얍카 제작 비용 계산기(/yapcar/)용 서버 함수. 메뉴에는 없고 주소로만 들어오는 페이지다.
// 얍카 홈페이지 API는 얍카 페이지가 발급한 토큰과 쿠키가 있어야 응답해서, 브라우저 대신 여기서 호출한다.
//   /api/yapcar?op=suggest&q=이름   /api/yapcar?op=item&id=번호
//   /api/yapcar?op=price&id=번호&day=7   /api/yapcar?op=icons&ids=1,2,3
const BASE = 'https://www.yapcar.co.kr';
// 얍카가 막을 때 쓰는 저장본(아이템 레시피·이름·시세). 처음 필요할 때 한 번만 읽습니다.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
let SAVED;
function savedData() {
  if (SAVED === undefined) { try { SAVED = JSON.parse(readFileSync(join(process.cwd(), 'data', 'yapcar-saved.json'), 'utf8')); } catch { SAVED = null; } }
  return SAVED;
}
function savedItem(id) {
  const d = savedData(), it = d && d.items[id];
  return it ? { id: Number(id), ...it, saved: d.generated } : null;
}
function savedSuggest(q) {
  const d = savedData(); if (!d) return [];
  const k = q.replace(/\s/g, '');
  return d.names.filter(([, n]) => n.replace(/\s/g, '').includes(k))
    .sort((a, b) => (a[1].startsWith(q) ? 0 : 1) - (b[1].startsWith(q) ? 0 : 1) || a[1].length - b[1].length)
    .slice(0, 15).map(([id, name]) => ({ id: Number(id), name, img: null }));
}
const UA = 'Mozilla/5.0 (yapcar-craft-calc)';
const PEB_ITEM = 1293; // 재료 목록에 섞여 나오는 "PEB"(제작 수수료)
const CHECK_PEB = 10000000; // 수표 1장 = 1000만 펩

// ---------- 얍카 세션 (토큰 + 쿠키) ----------
class YapSession {
  constructor(page, ajax) {
    this.page = BASE + page;
    this.ajax = BASE + ajax;
    this.cookies = {};
    this.token = null;
    this.tokenAt = 0;
    this.busy = 0;
    this.waiting = [];
    this.refreshing = null;
  }
  cookieHeader() {
    return Object.entries(this.cookies).map(([k, v]) => k + '=' + v).join('; ');
  }
  saveCookies(res) {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of list) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      if (i > 0) this.cookies[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
    }
  }
  // 토큰·쿠키는 Redis에 15분 보관해 서버 함수 여러 개가 같이 씁니다(얍카 페이지를 매번 열지 않게).
  async refresh(force) {
    const key = "yapcar:sess:" + this.page;
    if (!force) {
      const saved = await kv.get(key);
      if (saved && saved.token) { this.token = saved.token; this.cookies = saved.cookies || {}; this.tokenAt = Date.now(); return; }
    }
    await guard();
    const res = await fetch(this.page, { headers: { "User-Agent": UA, Cookie: this.cookieHeader() } });
    this.saveCookies(res);
    const m = /g5_ajax_token = "([^"]+)"/.exec(await res.text());
    if (!m) { await block(res.status); throw new Error("얍카 페이지에서 토큰을 찾지 못했습니다 (응답 " + res.status + ")."); }
    this.token = m[1];
    this.tokenAt = Date.now();
    await kv.set(key, { token: this.token, cookies: this.cookies }, 900);
  }
  // 요청을 한 줄로 세워 얍카 서버에 몰리지 않게 합니다.
  // 동시에 3개까지만 보냅니다.
  async post(data) {
    while (this.busy >= 3) await new Promise((r) => this.waiting.push(r));
    this.busy++;
    try {
      if (!this.token) { this.refreshing = this.refreshing || this.refresh().finally(() => { this.refreshing = null; }); await this.refreshing; }
      return await this._post(data);
    } finally {
      this.busy--;
      const next = this.waiting.shift();
      if (next) next();
    }
  }
  async _post(data) {
    if (!this.token || Date.now() - this.tokenAt > 10 * 60 * 1000) await this.refresh();
    for (let attempt = 0; attempt < 3; attempt++) {
      await guard();
      const res = await fetch(this.ajax, {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Ajax-Token': this.token,
          'X-Requested-With': 'XMLHttpRequest',
          Referer: this.page,
          Cookie: this.cookieHeader(),
        },
        body: new URLSearchParams(data).toString(),
      });
      this.saveCookies(res);
      if (res.status === 403) { await this.refresh(true); continue; }
      if (res.status === 429 || res.status === 503) { if (attempt) await block(res.status); await sleep(1500); continue; }
      if (!res.ok) throw new Error('얍카 서버 응답 ' + res.status);
      return res.json();
    }
    throw new Error('얍카 서버가 요청을 받지 않습니다. 잠시 후 다시 시도해 주세요.');
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const archive = new YapSession('/page/archive/item.php', '/page/archive/ajax/item.archive.ajax.php');
const market = new YapSession('/page/Guide/info_marketvalue.php', '/page/Guide/ajax/info_marketvalue.ajax.php');

// ---------- 캐시 (함수 안 메모리 + Upstash Redis) ----------
// Redis가 연결돼 있지 않으면 메모리 캐시만 씁니다.
const KV_URL = process.env.KV_REST_API_URL || process.env.REDIS_REST_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.REDIS_REST_TOKEN;
const kv = {
  async cmd(args) {
    if (!KV_URL || !KV_TOKEN) return null;
    try {
      const r = await fetch(KV_URL, { method: "POST", headers: { Authorization: `Bearer ${KV_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(args) });
      return r.ok ? (await r.json()).result : null;
    } catch { return null; }
  },
  async get(key) { const v = await this.cmd(["GET", key]); try { return v ? JSON.parse(v) : null; } catch { return null; } },
  set(key, value, sec) { return this.cmd(["SET", key, JSON.stringify(value), "EX", String(Math.max(1, Math.round(sec)))]); },
};
// 얍카가 이 서버를 막으면(403·429) 10분 동안 얍카를 부르지 않고 바로 실패해서, 화면이 저장된 시세로 넘어가게 합니다.
let blockedUntil = 0;
async function block(status) {
  blockedUntil = Date.now() + 10 * 60e3;
  await kv.set("yapcar:block", { status, at: Date.now() }, 600);
}
async function guard() {
  if (Date.now() < blockedUntil) throw new Error("얍카가 잠시 요청을 막고 있어요.");
  const b = await kv.get("yapcar:block");
  if (b) { blockedUntil = b.at + 10 * 60e3; throw new Error("얍카가 잠시 요청을 막고 있어요."); }
}
const cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const saved = await kv.get("yapcar:c:" + key);
  if (saved != null) { cache.set(key, { at: Date.now(), value: saved }); return saved; }
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  if (value != null && !value.msgcode) await kv.set("yapcar:c:" + key, value, ttlMs / 1000);
  return value;
}

// ---------- 레시피 정리 ----------
// 얍카가 이름을 HTML 문자로 보내는 경우(&lt;S&gt;)가 있어 글자로 되돌립니다.
const unescapeHtml = (s) => String(s ?? '').replace(/&(lt|gt|amp|quot|#39|#039|apos);/g, (m, k) => ({ lt: '<', gt: '>', amp: '&', quot: '"', '#39': "'", '#039': "'", apos: "'" }[k]));

// "이름|수량|아이템번호,..." 형식 (나장인 제작, 교환 NPC)
function parsePipeList(text) {
  const out = [];
  for (const part of String(text || '').split(',')) {
    const [name, count, value] = part.split('|');
    if (!name || name === '0') continue;
    out.push({ name: unescapeHtml(name.trim()), count: Number(count) || 0, id: Number(value) || 0 });
  }
  return out;
}

function simpleRecipe(kind, label, entries, extra) {
  const recipe = { kind, label, outputCount: 1, peb: 0, groups: [], ...extra };
  for (const e of entries) {
    if (e.id === PEB_ITEM || e.name === 'PEB') recipe.peb += e.count;
    else recipe.groups.push({ mode: 'all', items: [e] });
  }
  return [recipe];
}

// npc_recipe: 조합(alternative)마다 별도 레시피, 후보 그룹은 그룹으로 묶습니다.
function npcRecipes(label, data, itemId) {
  const result = (data.results || []).find((r) => Number(r.item_value) === Number(itemId)) || (data.results || [])[0];
  const outputCount = result ? Number(result.item_count) || 1 : 1;
  const chance = result && result.probability ? result.probability / 100000 : null;
  const byAlt = new Map();
  for (const n of data.needs || []) {
    const alt = Number(n.alternative) || 0;
    if (!byAlt.has(alt)) byAlt.set(alt, []);
    byAlt.get(alt).push(n);
  }
  const common = byAlt.get(0) || [];
  const alts = [...byAlt.keys()].filter((k) => k > 0);
  const combos = alts.length ? alts.map((a) => ({ alt: a, needs: common.concat(byAlt.get(a)) })) : [{ alt: 0, needs: common }];
  return combos.map(({ alt, needs }) => {
    const groups = [];
    const byGroup = new Map();
    for (const n of needs) {
      const item = { name: unescapeHtml(n.item_name), count: Number(n.item_count) || 0, id: Number(n.item_value) || 0 };
      const g = Number(n.group_no) || 0;
      if (!g) { groups.push({ mode: 'all', items: [item] }); continue; }
      const key = alt + ':' + g;
      if (!byGroup.has(key)) {
        const mode = Number(n.group_mode) === 1 || !Number(n.group_mode) ? 'sum' : 'kinds'; // 1: 합계 N개, 2/3: N종
        const group = { mode, need: Number(n.group_need) || 1, items: [] };
        byGroup.set(key, group);
        groups.push(group);
      }
      byGroup.get(key).items.push(item);
    }
    return {
      kind: data.source === 'cook' ? '요리' : '제작·교환',
      label: label + (combos.length > 1 ? ' · 조합 ' + alt : ''),
      outputCount,
      chance,
      peb: Number(data.peb) || 0,
      condition: data.condition_name && data.condition_name !== '아이템 없음' ? data.condition_name : null,
      groups,
    };
  });
}

async function loadRecipe(entry, itemId) {
  const data = await cached('dlg:' + entry.dtype + ':' + entry.did + ':' + (entry.source || ''), 6 * 3600e3, () =>
    archive.post({ proc: entry.dtype, num: entry.did, source: entry.source || '' }));
  if (!data || data.msgcode) return [];
  const label = String(entry.label || '').replace(/\s+/g, ' ').trim();
  if (entry.dtype === 'unique_make') return simpleRecipe('나장인 제작', label, parsePipeList(data.info_content), { time: data.time || null });
  if (entry.dtype === 'ExchangeNpc') return simpleRecipe('NPC 교환', label, parsePipeList(data.info_content), { url: data.exchange_url || null });
  if (entry.dtype === 'npc_recipe') return npcRecipes(label, data, itemId);
  return [];
}

const RECIPE_TYPES = new Set(['unique_make', 'ExchangeNpc', 'npc_recipe']);

async function getItem(id) {
  const info = await cached('item:' + id, 6 * 3600e3, () => archive.post({ proc: 'item_info', item: id }));
  if (!info || info.item_id == null) return null;
  const entries = (info.item_spot || []).filter((e) => e.kind === 'dialog' && RECIPE_TYPES.has(e.dtype));
  const recipes = [];
  let partial = false;
  for (const e of entries) {
    try { recipes.push(...(await loadRecipe(e, id))); } catch (err) { partial = true; /* 실패한 레시피는 빠졌다고 표시하고, 이 응답은 캐시하지 않음 */ }
  }
  return {
    id: Number(info.item_value) || Number(id),
    marketId: Number(info.item_id),
    name: unescapeHtml(info.item_name),
    img: info.item_img_path ? BASE + '/data/iteminfo/' + info.item_img_path : null,
    tags: info.item_tag ? String(info.item_tag).split(',') : [],
    otherSources: (info.item_spot || []).filter((e) => e.category === '교환·제작' && !(e.kind === 'dialog' && RECIPE_TYPES.has(e.dtype))).map((e) => e.label),
    recipes,
    ...(partial ? { partial: true } : {}),
  };
}

// ---------- 시세 ----------
// 얍카 시세는 하루에 한 번(점검이 끝나는 오전 6시, 한국 시간) 바뀌므로 그때까지 한 번 받은 값을 씁니다.
const KST = 9 * 3600e3, RESET_H = 6;
function priceDay(now = Date.now()) { return new Date(now + KST - RESET_H * 3600e3).toISOString().slice(0, 10); }
function untilReset(now = Date.now()) {
  const d = new Date(now + KST - RESET_H * 3600e3); d.setUTCHours(24, 0, 0, 0);
  return Math.max(60e3, d.getTime() - KST + RESET_H * 3600e3 - now);
}
async function getPrice(id, day) {
  const key = 'price:' + priceDay() + ':' + id + ':' + day;
  const hit = cache.get(key);
  if (hit) return hit.value;
  const saved = await kv.get('yapcar:c:' + key);
  if (saved != null) { cache.set(key, { value: saved }); return saved; }
  let value;
  try { value = await fetchPrice(id, day); }
  catch (e) {
    // 얍카가 막거나 오류가 나면 마지막으로 받은 시세(최대 7일 전)를 씁니다.
    const last = await kv.get('yapcar:last:' + id + ':' + day);
    if (last) return { ...last, stale: true };
    const d = savedData(), sp = d && d.prices[id];
    if (sp && sp.status === 'ok') return { ...sp, id, day: d.day, stale: true, fetchedAt: d.generated.slice(0, 10) };
    throw e;
  }
  if (value.status !== 'maintenance') {
    cache.set(key, { value });
    await kv.set('yapcar:c:' + key, value, untilReset() / 1000);
    if (value.status === 'ok') await kv.set('yapcar:last:' + id + ':' + day, value, 7 * 86400);
  }
  return value;
}
async function fetchPrice(id, day) {
  return (async () => {
    const data = await market.post({
      proc: 'search', item: '', archive_item: id, day, word_option: 1,
      page: 1, per_page: 50, sort_column: '', sort_order: '',
    });
    if (!data || data.msgcode != null) {
      return { id, day, status: data && data.msgcode == -2 ? 'maintenance' : 'none', unit: null };
    }
    const rows = (data.items || []).map((r) => {
      const count = Number(r.count) || 0;
      const peb = r.price_peb != null ? Number(r.price_peb) : Number(r.price) * (Number(r.currency) === 1 ? CHECK_PEB : 1);
      return { date: r.datetime, count, total: peb, unit: count ? peb / count : null, upgrade: r.upgrade };
    }).filter((r) => r.unit != null);
    if (!rows.length) return { id, day, status: 'none', unit: null };
    const first = data.items[0];
    const units = rows.map((r) => r.unit).sort((a, b) => a - b);
    const sumCount = rows.reduce((s, r) => s + r.count, 0);
    const sumPeb = rows.reduce((s, r) => s + r.total, 0);
    return {
      id, day, status: 'ok',
      name: unescapeHtml(first.item),
      avg: first.average_price_peb != null ? Number(first.average_price_peb) : sumPeb / sumCount, // 기간 평균 단가
      recentAvg: sumPeb / sumCount, // 최근 거래 기준 가중 평균
      min: units[0],
      median: units[Math.floor(units.length / 2)],
      last: rows[0].unit,
      lastDate: rows[0].date,
      trades: Number(data.total_count) || rows.length,
      volume: first.average_count != null ? Number(first.average_count) : sumCount,
      fetchedAt: priceDay(),
    };
  })();
}


const CDN = { suggest: 3600, item: 6 * 3600, price: 0, prices: 0, icons: 24 * 3600 };

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store"); // 오류는 캐시하지 않음
  const op = String(req.query.op || "");
  const ok = (body) => {
    const sec = CDN[op] || Math.round(untilReset() / 1000); // 시세는 다음 오전 6시까지
    res.setHeader("Cache-Control", `public, s-maxage=${sec}, stale-while-revalidate=600`);
    return res.status(200).json(body);
  };
  try {
    if (op === "suggest") {
      const q = String(req.query.q || "").trim().slice(0, 30);
      if (!q) return ok([]);
      let rows;
      try { rows = await cached("sg:" + q, 3600e3, () => archive.post({ proc: "suggest", item: q })); }
      catch (e) { const s = savedSuggest(q); if (s.length) return res.status(200).json(s); throw e; } // 막히면 저장본 이름에서 찾기(캐시 안 함)
      return ok((Array.isArray(rows) ? rows : []).map((r) => ({
        id: Number(r.value), name: unescapeHtml(r.name), img: r.img ? BASE + "/data/iteminfo/" + r.img : null,
      })));
    }
    if (op === "item") {
      const id = Number(req.query.id);
      if (!id) return res.status(400).json({ error: "id가 필요합니다." });
      let item;
      try { item = await getItem(id); }
      catch (e) {
        // 얍카가 막으면: 마지막으로 받은 아이템 → 저장본 순서로 대신 답합니다(캐시 안 함).
        const fb = (await kv.get("yapcar:lastitem:" + id)) || savedItem(id);
        if (fb) return res.status(200).json({ ...fb, fallback: true });
        throw e;
      }
      if (item && item.partial) {
        const fb = (await kv.get("yapcar:lastitem:" + id)) || savedItem(id);
        if (fb && (fb.recipes || []).length > item.recipes.length) return res.status(200).json({ ...item, recipes: fb.recipes, fallback: true });
        return res.status(200).json(item); // 레시피 일부를 못 읽었으면 캐시하지 않음
      }
      if (item) await kv.set("yapcar:lastitem:" + id, item, 30 * 86400);
      return item ? ok(item) : res.status(404).json({ error: "등록된 아이템 정보가 없습니다." });
    }
    if (op === "price") {
      const id = Number(req.query.id);
      const day = Math.min(30, Math.max(1, Number(req.query.day) || 7));
      if (!id) return res.status(400).json({ error: "id가 필요합니다." });
      const p = await getPrice(id, day);
      if (p.status === "maintenance" || p.stale) return res.status(200).json(p); // 갱신 시간 응답은 캐시하지 않음
      return ok(p);
    }
    if (op === "prices") {
      const day = Math.min(30, Math.max(1, Number(req.query.day) || 7));
      const ids = [...new Set(String(req.query.ids || "").split(",").map(Number).filter(Boolean))].slice(0, 80);
      const out = {};
      let maint = false;
      await Promise.all(ids.map(async (id) => {
        try { out[id] = await getPrice(id, day); if (out[id].status === "maintenance") maint = true; }
        catch (err) { out[id] = { id, day, status: "error", error: err.message }; }
      }));
      if (maint || Object.values(out).some((p) => p.status === "error" || p.stale)) return res.status(200).json(out); // 오류·갱신 시간은 캐시하지 않음
      return ok(out);
    }
    if (op === "icons") {
      const ids = String(req.query.ids || "").split(",").map(Number).filter(Boolean).slice(0, 80);
      const out = {};
      for (const id of ids) {
        try {
          const info = await cached("item:" + id, 6 * 3600e3, () => archive.post({ proc: "item_info", item: id }));
          if (info && info.item_img_path) out[id] = BASE + "/data/iteminfo/" + info.item_img_path;
        } catch {}
      }
      return ok(out);
    }
    return res.status(400).json({ error: "unknown op" });
  } catch (err) {
    return res.status(502).json({ error: err.message || String(err) });
  }
}
