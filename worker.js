/**
 * Cloudflare Worker：Notion 咖啡手账中转接口
 *
 * 接口：
 *   GET  / 或 /shops   —— 读取全部咖啡店，按城市分组返回干净 JSON（访客可读）
 *   POST / 或 /shops   —— 带管理员密码校验，新增一条咖啡店记录到 Notion
 *   OPTIONS *          —— CORS 预检
 *
 * 环境变量（全部用 `wrangler secret put XXX` 写入，不要写死在代码里）：
 *   NOTION_TOKEN        Notion Internal Integration Token（secret_... / ntn_...）
 *   NOTION_DATABASE_ID  数据库 ID（32 位）
 *   ADMIN_PASSWORD      管理员密码
 *   可选：
 *   NOTION_VERSION      Notion API 版本，默认 2026-12-01
 *   ALLOWED_ORIGIN      允许的前端域名，默认 *（含凭据时请写具体域名）
 *   FIELD_CITY          城市字段名，默认「城市」（单选）
 *   FIELD_SHOP          店名字段名，默认「店名」（title）
 *   FIELD_NOTE          评价字段名，默认「个人评价」（可留空）
 *
 * POST 请求体：
 *   { "city": "京都", "name": "小店", "note": "很好喝", "password": "管理员密码" }
 *   密码也可放在请求头 X-Admin-Password（推荐，避免出现在日志里）。
 */

const DEFAULT_VERSION = '2026-12-01';

/* ---------- 通用响应 ---------- */
function corsHeaders(env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Password',
    'Access-Control-Max-Age': '86400',
  };
}

function json(data, status, env) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(env),
    },
  });
}

/* ---------- 常量时间字符串比较，避免时序侧信道 ---------- */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* ---------- 调用 Notion API 的统一封装 ---------- */
async function notion(path, token, version, options = {}) {
  const res = await fetch(`https://api.notion.com${path}`, {
    method: options.method || 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      'Notion-Version': version,
      'Content-Type': 'application/json',
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(data.message || `Notion API ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/**
 * 取数据库对应的 data source id。
 * 2025-09-03 起 Notion 把「数据库容器」与「数据源」拆开，
 * 查询/建页要用 data_source_id；这里自动兼容单源和多源数据库。
 */
async function getDataSourceId(dbId, token, version) {
  const db = await notion(`/v1/databases/${dbId}`, token, version);
  const ds = db.data_sources && db.data_sources[0];
  return { id: ds ? ds.id : dbId, schema: db.properties || {}, db: db };
}

/* 列出数据库下所有数据源及其字段（调试用） */
async function describeDataSources(dbId, token, version) {
  const db = await notion(`/v1/databases/${dbId}`, token, version);
  const sources = db.data_sources || [];
  const out = [];
  for (const s of sources) {
    // data source 列表响应里通常带 properties；没有就单独取一次
    let props = s.properties;
    if (!props) {
      const detail = await notion(`/v1/data_sources/${s.id}`, token, version);
      props = detail.properties;
    }
    out.push({ id: s.id, name: s.name, propertyKeys: Object.keys(props || {}) });
  }
  return {
    databaseId: dbId,
    databaseTitle: (db.title || []).map(t => t.plain_text).join(''),
    databasePropertyKeys: Object.keys(db.properties || {}),
    dataSources: out,
    usedSourceId: sources[0] ? sources[0].id : dbId,
  };
}

/* ---------- 把 Notion 属性值抽成纯文本 ---------- */
function readText(prop) {
  if (!prop) return '';
  switch (prop.type) {
    case 'title':     return (prop.title || []).map(x => x.plain_text).join('');
    case 'rich_text': return (prop.rich_text || []).map(x => x.plain_text).join('');
    // 单选类型：值在 prop.select.name（不是字符串本身）
    case 'select':    return prop.select?.name || '';
    case 'multi_select': return (prop.multi_select || []).map(x => x.name).join('、');
    case 'number':    return prop.number == null ? '' : String(prop.number);
    case 'date':      return prop.date?.start || '';
    case 'url':       return prop.url || '';
    case 'status':    return prop.status?.name || '';
    case 'email':     return prop.email || '';
    case 'phone_number': return prop.phone_number || '';
    case 'checkbox':  return prop.checkbox ? '是' : '否';
    default:          return '';
  }
}

/**
 * 按字段名查找属性；找不到时按类型回退，避免字段名稍有出入导致全表为空。
 * 回退规则：城市→select/multi_select；店名→title；评价→rich_text。
 */
function pickProp(properties, fieldName, fallbackTypes) {
  if (properties[fieldName]) return properties[fieldName];
  for (const t of fallbackTypes) {
    const found = Object.values(properties).find(p => p && p.type === t);
    if (found) return found;
  }
  return null;
}

/* ---------- 根据属性类型构造写入 payload ---------- */
function writeValue(type, value) {
  const v = String(value ?? '');
  switch (type) {
    case 'title':     return { title: v ? [{ text: { content: v } }] : [] };
    case 'rich_text': return { rich_text: v ? [{ text: { content: v } }] : [] };
    case 'select':    return { select: v ? { name: v } : null };
    case 'multi_select': return { multi_select: v ? [{ name: v }] : [] };
    case 'number':    return { number: v === '' ? null : Number(v) };
    case 'url':       return { url: v || null };
    default:          return { rich_text: v ? [{ text: { content: v } }] : [] };
  }
}

/* ---------- 接口一：读取全部店铺，按城市分组 ----------
 * debug = true 时输出原始数据（由 ?debug=1 触发）
 */
async function listShops(env, debug) {
  const { token, dbId, version, fCity, fShop, fNote } = readConfig(env);
  const { id: dsId } = await getDataSourceId(dbId, token, version);

  /**
   * 关键修复：不同 Notion-Version 查询返回的属性完整度不同。
   * 2026-12-01 可能只返回 title，旧版能返回 select/rich_text 全部字段。
   * 这里逐个版本试查第一页，选返回字段最多的版本拉全量。
   */
  const versions = Array.from(new Set([version, '2025-09-03', '2022-06-28']));
  const diagnostics = [];
  let best = null;

  for (const v of versions) {
    try {
      // 旧版用 databases 端点，新版用 data_sources 端点
      const url = v === '2022-06-28'
        ? `/v1/databases/${dbId}/query`
        : `/v1/data_sources/${dsId}/query`;
      const page = await notion(url, token, v, { method: 'POST', body: { page_size: 1 } });
      const keys = page.results?.length
        ? Object.keys(page.results[0].properties || {}) : [];
      diagnostics.push({ version: v, url, propertyKeys: keys, rowCount: page.results?.length || 0 });
      // 按「是否含城市字段 + 字段总数」打分
      const score = (keys.includes(fCity) ? 100 : 0) + keys.length;
      if (!best || score > best.score) {
        best = { version: v, url, score };
      }
    } catch (e) {
      diagnostics.push({ version: v, error: e.message });
    }
  }
  if (!best) throw new Error('所有 API 版本查询均失败：' + JSON.stringify(diagnostics));

  // 用最佳版本翻页拉全量
  const results = [];
  let cursor = undefined;
  do {
    const body = { page_size: 100 };
    if (cursor) body.start_cursor = cursor;
    const page = await notion(best.url, token, best.version, { method: 'POST', body });
    results.push(...(page.results || []));
    cursor = page.has_more ? page.next_cursor : undefined;
  } while (cursor);

  // 调试模式：?debug=1 时返回前 3 行的原始 properties 结构，用于核对字段名
  // 只输出结构，不输出 token 等敏感信息
  if (debug) {
    const sample = results.slice(0, 3).map(page => ({
      id: page.id,
      properties: Object.fromEntries(
        Object.entries(page.properties || {}).map(([key, val]) => [key, {
          type: val.type,
          value: readText(val),
          raw: val,   // 完整原始属性对象，便于看 select 的真实结构
        }])
      ),
    }));
    return json({
      debug: true,
      totalRows: results.length,
      fieldNamesFromEnv: { fCity, fShop, fNote },
      versionDiagnostics: diagnostics,
      chosenVersion: best,
      actualPropertyKeys: results.length ? Object.keys(results[0].properties || {}) : [],
      sample,
    }, 200, env);
  }

  // 分组：city -> shops[]，保持 Notion 中的顺序
  const map = new Map();
  for (const page of results) {
    if (page.object !== 'page') continue;
    const p = page.properties || {};
    // 城市：优先用配置的字段名「城市」（单选），找不到再按 select 类型回退
    const cityProp = pickProp(p, fCity, ['select', 'multi_select']);
    const city = (readText(cityProp).trim() || '未分类').split('、')[0];
    // 店名：优先配置字段，找不到用 title 类型
    const shopProp = pickProp(p, fShop, ['title', 'rich_text']);
    const name = readText(shopProp).trim();
    if (!name) continue; // 跳过没有店名的空行
    const noteProp = pickProp(p, fNote, ['rich_text']);
    const note = readText(noteProp).trim();
    if (!map.has(city)) map.set(city, []);
    map.get(city).push({ id: page.id, name, note });
  }

  const cities = Array.from(map, ([name, shops]) => ({ name, shops }));
  cities.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  return json({ cities }, 200, env); // 结构与前端 journal.html 的 Store.data 一致
}

/* ---------- 接口二：管理员校验 + 写入 Notion ---------- */
async function addShop(request, env) {
  const { token, dbId, fCity, fShop, fNote, adminPassword } = readConfig(env);
  // 写入固定用 2025-09-03：该版本已验证能正确读写 select/rich_text 字段
  const version = '2025-09-03';

  let body;
  try { body = await request.json(); } catch { return json({ error: '请求体必须是 JSON' }, 400, env); }

  // 密码优先从请求头取，其次从 body 取
  const pwd = request.headers.get('X-Admin-Password') || body.password || '';
  if (!safeEqual(pwd, adminPassword)) {
    return json({ error: '管理员密码错误' }, 401, env);
  }

  const city = String(body.city || '').trim();
  const name = String(body.name || '').trim();
  const note = String(body.note || '');
  if (!city || !name) return json({ error: 'city 和 name 必填' }, 400, env);

  const { id: dsId, schema } = await getDataSourceId(dbId, token, version);

  // 按数据库实际属性类型构造写入对象（属性不存在时给合理默认值）
  const properties = {};
  properties[fCity] = writeValue(schema[fCity]?.type || 'select', city);
  properties[fShop] = writeValue(schema[fShop]?.type || 'title', name);
  properties[fNote] = writeValue(schema[fNote]?.type || 'rich_text', note);

  const pageBody = {
    // 新版父级用 data_source_id；若数据库版本较旧会自动回退到 database_id
    parent: { type: 'data_source_id', data_source_id: dsId },
    properties,
  };

  let created;
  try {
    created = await notion('/v1/pages', token, version, { method: 'POST', body: pageBody });
  } catch (e) {
    if (e.status !== 400) throw e;
    pageBody.parent = { type: 'database_id', database_id: dbId };
    created = await notion('/v1/pages', token, version, { method: 'POST', body: pageBody });
  }
  return json({ ok: true, id: created.id, url: created.url }, 201, env);
}

/* ---------- 读取环境变量（密钥不落代码） ----------
 * Module Worker 的标准写法：secrets 和 vars 都在 fetch 的第二个参数 env 上。
 * 注意：变量名大小写敏感，且必须与 wrangler secret put 时的名字完全一致。
 */
function readConfig(env) {
  return {
    token: env.NOTION_TOKEN,
    dbId: env.NOTION_DATABASE_ID,
    adminPassword: env.ADMIN_PASSWORD,
    version: env.NOTION_VERSION || DEFAULT_VERSION,
    fCity: env.FIELD_CITY || '城市',
    fShop: env.FIELD_SHOP || '店名',
    fNote: env.FIELD_NOTE || '个人评价',
  };
}

/* ---------- 调试端点：只返回「是否配置」，绝不返回密钥值 ----------
 * 访问 https://你的worker.workers.dev/debug 查看哪些变量已注入。
 */
async function debugConfig(env) {
  const keys = [
    'NOTION_TOKEN', 'NOTION_DATABASE_ID', 'ADMIN_PASSWORD',
    'NOTION_VERSION', 'ALLOWED_ORIGIN',
    'FIELD_CITY', 'FIELD_SHOP', 'FIELD_NOTE',
  ];
  const status = {};
  for (const k of keys) {
    const v = env[k];
    status[k] = v ? `已配置（长度 ${String(v).length}）` : '未配置';
  }
  let dataSourceInfo = null;
  try {
    const cfg = readConfig(env);
    if (cfg.token && cfg.dbId) {
      dataSourceInfo = await describeDataSources(cfg.dbId, cfg.token, cfg.version);
    }
  } catch (e) {
    dataSourceInfo = { error: e.message };
  }
  return json({ envKeysPresent: Object.keys(env || {}), status, dataSourceInfo }, 200, env);
}

/* ---------- Worker 入口 ---------- */
export default {
  async fetch(request, env) {
    // CORS 预检
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }

    const path = new URL(request.url).pathname.replace(/\/$/, '') || '/';

    // 调试端点（无需密钥，方便排查配置）
    if (request.method === 'GET' && path === '/debug') {
      return await debugConfig(env);
    }

    const cfg = readConfig(env);
    const missing = [];
    if (!cfg.token) missing.push('NOTION_TOKEN');
    if (!cfg.dbId) missing.push('NOTION_DATABASE_ID');
    if (!cfg.adminPassword) missing.push('ADMIN_PASSWORD');
    if (missing.length) {
      return json({
        error: 'Worker 密钥未配置完整',
        missing: missing,
        hint: '请用 wrangler secret put <名字> 设置，或在 Cloudflare Dashboard → Worker → Settings → Variables 添加。访问 /debug 查看当前注入情况。'
      }, 500, env);
    }

    const isEndpoint = path === '/' || path === '/shops';
    const debugMode = new URL(request.url).searchParams.get('debug') === '1';
    try {
      if (request.method === 'GET' && isEndpoint) return await listShops(env, debugMode);
      if (request.method === 'POST' && isEndpoint) return await addShop(request, env);
      return json({ error: '接口不存在' }, 404, env);
    } catch (e) {
      // 不泄露 token 等敏感信息，只返回 Notion 的错误文案
      return json({ error: e.message || '服务器内部错误' }, e.status || 500, env);
    }
  },
};
