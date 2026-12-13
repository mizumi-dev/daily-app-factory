// D1 / R2 アクセス層

export const AXIS_LABELS = {
  laugh: "笑わせる",
  lighten: "心を軽くする",
  productivity: "生産性",
  insight: "気づき",
  decide: "決める",
  wonder: "好奇心",
  duo: "ふたりで",
};

export const AXIS_COLORS = {
  laugh: "#ffb347",
  lighten: "#7fd6a8",
  productivity: "#4da3ff",
  insight: "#c79bff",
  decide: "#ff8c66",
  wonder: "#5be0d6",
  duo: "#ff7fc3",
};

export const PLANNER_LABELS = {
  deepseek: "DeepSeek",
  openai: "OpenAI",
  anthropic: "Claude",
  gemini: "Gemini",
};

export function plannerLabel(pair) {
  if (!pair) return "";
  return String(pair)
    .split("+")
    .map((id) => PLANNER_LABELS[id] || id)
    .join("+");
}

const SORTS = {
  new: "published_at DESC",
  old: "published_at ASC",
  popular: "views DESC, published_at DESC",
  loved: "reactions DESC, published_at DESC",
  rising: "CAST(views AS REAL) / (julianday('now') - julianday(published_at) + 1) DESC",
  random: "RANDOM()",
};

export function sortKeys() {
  return Object.keys(SORTS);
}

// 一覧・ファセットは「live な全アプリ + 全タグ」（数十件）を KV にキャッシュし、Worker 内で計算する。
// D1 の読み取りはアクセス数に比例せず、最大で 10 分に 1 回（約 140 行）になる。
const CATALOG_KEY = "catalog:v1";
const CATALOG_FRESH_MS = 10 * 60 * 1000; // この時間を過ぎたら D1 から作り直す
const CATALOG_KV_TTL_SEC = 7 * 86400; // D1 が使えない時の予備として KV には長めに残す
const CATALOG_MEMORY_MS = 60 * 1000; // isolate 内のメモリキャッシュ
let catalogMemo = null; // { at, data }

async function buildCatalogFromD1(env) {
  const [appsRes, tagsRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT slug, title, tagline, description, axis, origin, published_at, bytes, views, reactions, planner, adopted_planner, has_minutes
       FROM apps WHERE status = 'live'`
    ),
    // ORDER BY tag で SQLite の並び（BINARY 照合）をそのまま保つ
    env.DB.prepare(`SELECT slug, tag FROM app_tags ORDER BY tag`)
  ]);
  const apps = appsRes.results.map((r) => ({ ...r, tags: [] }));
  const bySlug = new Map(apps.map((a) => [a.slug, a]));
  const tagOrder = []; // タグ名の並び順（ファセットの同数時の並びに使う）
  const tagSeen = new Set();
  for (const t of tagsRes.results) {
    const app = bySlug.get(t.slug);
    if (!app) continue; // live でないアプリのタグは捨てる
    app.tags.push(t.tag);
    if (!tagSeen.has(t.tag)) {
      tagSeen.add(t.tag);
      tagOrder.push(t.tag);
    }
  }
  return { builtAt: Date.now(), apps, facets: computeFacets(apps, tagOrder) };
}

function computeFacets(apps, tagOrder) {
  const axisCount = new Map();
  const originCount = new Map();
  const tagCount = new Map();
  for (const a of apps) {
    axisCount.set(a.axis, (axisCount.get(a.axis) || 0) + 1);
    originCount.set(a.origin, (originCount.get(a.origin) || 0) + 1);
    for (const t of a.tags) tagCount.set(t, (tagCount.get(t) || 0) + 1);
  }
  const rank = new Map(tagOrder.map((t, i) => [t, i]));
  const asc = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  return {
    // ORDER BY c DESC, axis
    axes: [...axisCount].map(([axis, c]) => ({ axis, c })).sort((x, y) => y.c - x.c || asc(x.axis, y.axis)),
    // ORDER BY c DESC, t.tag LIMIT 20
    tags: [...tagCount]
      .map(([tag, c]) => ({ tag, c }))
      .sort((x, y) => y.c - x.c || rank.get(x.tag) - rank.get(y.tag))
      .slice(0, 20),
    // GROUP BY origin（SQLite は origin 順で返す）
    origins: [...originCount].map(([origin, c]) => ({ origin, c })).sort((x, y) => asc(x.origin, y.origin))
  };
}

async function loadCatalog(env) {
  const now = Date.now();
  if (catalogMemo && now - catalogMemo.at < CATALOG_MEMORY_MS) return catalogMemo.data;
  let cached = null;
  if (env.CACHE) {
    try {
      cached = await env.CACHE.get(CATALOG_KEY, "json");
    } catch {
      cached = null;
    }
  }
  let data = cached;
  if (!cached || now - (cached.builtAt || 0) > CATALOG_FRESH_MS) {
    try {
      data = await buildCatalogFromD1(env);
      if (env.CACHE) {
        try {
          await env.CACHE.put(CATALOG_KEY, JSON.stringify(data), { expirationTtl: CATALOG_KV_TTL_SEC });
        } catch {
        }
      }
    } catch (err) {
      // D1 が上限超過などで失敗したときは、古くてもスナップショットを返してサイトを止めない
      if (!cached) throw err;
      data = cached;
    }
  }
  catalogMemo = { at: now, data };
  return data;
}

// 新しいアプリを公開した直後に呼ぶ（pipeline.js の公開処理の最後）
export async function invalidateCatalog(env) {
  catalogMemo = null;
  if (env.CACHE) {
    try {
      await env.CACHE.delete(CATALOG_KEY);
    } catch {
    }
  }
}

// 検索: 3 文字以上は空白区切りの各語を AND で部分一致（FTS5 trigram と同じ考え方）、
// 1〜2 文字は文字列全体で部分一致（LIKE '%q%' と同じ）。英字の大文字小文字は区別しない。
function matchesQuery(app, q) {
  const fields = [app.title, app.tagline, app.description].map((s) => String(s || "").toLowerCase());
  const tags = app.tags.map((t) => String(t).toLowerCase());
  const hit = (needle) => fields.some((f) => f.includes(needle)) || tags.some((t) => t.includes(needle));
  const lower = q.toLowerCase();
  if (q.length >= 3) return lower.split(/\s+/).filter(Boolean).every(hit);
  return hit(lower);
}

function sortApps(list, sort) {
  const pubDesc = (a, b) => (a.published_at < b.published_at ? 1 : a.published_at > b.published_at ? -1 : 0);
  const slugAsc = (a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0); // 同時刻の並びを固定する
  const out = list.slice();
  switch (sort) {
    case "old":
      return out.sort((a, b) => -pubDesc(a, b) || slugAsc(a, b));
    case "popular":
      return out.sort((a, b) => b.views - a.views || pubDesc(a, b) || slugAsc(a, b));
    case "loved":
      return out.sort((a, b) => b.reactions - a.reactions || pubDesc(a, b) || slugAsc(a, b));
    case "rising": {
      const now = Date.now();
      const score = (a) => Number(a.views) / ((now - Date.parse(a.published_at)) / 864e5 + 1);
      return out.sort((a, b) => score(b) - score(a) || slugAsc(a, b));
    }
    case "random":
      for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    default:
      return out.sort((a, b) => pubDesc(a, b) || slugAsc(a, b));
  }
}

export async function listApps(env, opts = {}) {
  const perPage = Math.min(500, Math.max(1, opts.perPage || 12));
  const page = Math.max(1, opts.page || 1);
  const catalog = await loadCatalog(env);
  let list = catalog.apps;
  if (opts.axis) {
    const set = new Set(String(opts.axis).split(",").filter(Boolean));
    if (set.size) list = list.filter((a) => set.has(a.axis));
  }
  if (opts.origin) list = list.filter((a) => a.origin === opts.origin);
  if (opts.tag) list = list.filter((a) => a.tags.includes(opts.tag));
  const q = (opts.q || "").trim();
  if (q.length > 0) list = list.filter((a) => matchesQuery(a, q));
  const sorted = sortApps(list, SORTS[opts.sort] ? opts.sort : "new");
  const start = (page - 1) * perPage;
  const apps = sorted.slice(start, start + perPage).map((a) => ({ ...a, tags: a.tags.slice() }));
  return { apps, total: sorted.length, page, perPage };
}

export async function getApp(env, slug) {
  const catalog = await loadCatalog(env);
  const hit = catalog.apps.find((a) => a.slug === slug);
  if (hit) return { ...hit, tags: hit.tags.slice() };
  // 公開直後でまだキャッシュに入っていないアプリだけ D1 を見る（主キー検索なので数行）
  const row = await env.DB.prepare(
    `SELECT slug, title, tagline, description, axis, origin, published_at, bytes, views, reactions, planner, adopted_planner, has_minutes
     FROM apps WHERE slug = ? AND status = 'live'`
  ).bind(slug).first();
  if (!row) return null;
  const tagRows = await env.DB.prepare(`SELECT tag FROM app_tags WHERE slug = ? ORDER BY tag`).bind(slug).all();
  return { ...row, tags: tagRows.results.map((t) => t.tag) };
}

export async function facets(env) {
  const catalog = await loadCatalog(env);
  return catalog.facets;
}
