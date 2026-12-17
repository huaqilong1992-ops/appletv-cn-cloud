/**
 * Apple TV Mainland China Cloud Gateway (Cloudflare Worker)
 *
 * Single-file zero-dependency ES Module — supports both `wrangler` deployment
 * and copy-paste deployment inside the Cloudflare Dashboard editor.
 *
 * Key capabilities:
 * 1. Path-based token routing (`/t/<TOKEN>/...`): Syncnext appends `?ac=...`
 *    directly onto `api` URLs, so keeping the token inside the path guarantees
 *    zero double-`?` URL breakage (also supports `?token=` and `X-Access-Token`).
 * 2. Two-layer zero-touch VOD auto-healing:
 *    - Daily GitHub Actions (`VOD_SOURCES_URL`) probes & refreshes live sources.
 *    - Real-time `/vod/auto/...` failover route retries up to 4 healthy backends.
 * 3. JSON -> MacCMS XML adapter (`jsonToMacCmsXml`): lets JSON-first modern
 *    sources work natively inside Syncnext's XML mode.
 * 4. Discontinuity ad stripping + direct CDN `.ts`/`.m4s` resolution so Apple TV
 *    fetches all video bytes directly over local broadband without burning
 *    Cloudflare or overseas VPN bandwidth.
 */

export const DEFAULT_BLOCKED_CATEGORY_REGEX =
  "伦理|福利|写真|里番|解说|预告|短剧|资讯|成人|情色|午夜|18\\+|AV|理论|三级|主播|女优|擦边|爽剧|言情总裁|重生民国|穿越年代|AI漫剧";

export const DEFAULT_ALLOWED_GROUPS = [
  "电影",
  "剧集",
  "连续剧",
  "电视剧",
  "综艺",
  "动漫",
  "纪录片",
  "少儿",
  "动画",
];

/**
 * Built-in placeholder MacCMS v10 template entries used only when neither
 * `VOD_SOURCES_URL` nor `VOD_SOURCES_JSON` provides live sources.
 */
export const DEFAULT_SOURCES = [
  {
    key: "template-xml",
    id: "9a3b4e20-6c1d-4f2a-9e8b-100000000001",
    title: "示例点播源 A（请配置 VOD_SOURCES_URL 或 VOD_SOURCES_JSON）",
    name: "TemplateVOD_A",
    api: "https://example-maccms-source-a.invalid/api.php/provide/vod/",
    format: "xml",
    top: true,
    search: true,
    note: "模板占位源，请在环境变量 VOD_SOURCES_URL 或 VOD_SOURCES_JSON 中接入真实源",
  },
  {
    key: "template-json",
    id: "9a3b4e20-6c1d-4f2a-9e8b-100000000002",
    title: "示例点播源 B（备用模板）",
    name: "TemplateVOD_B",
    api: "https://example-maccms-source-b.invalid/api.php/provide/vod/",
    format: "json",
    top: false,
    search: true,
    note: "模板占位源，请在环境变量 VOD_SOURCES_URL 或 VOD_SOURCES_JSON 中接入真实源",
  },
];

const AD_URI_KEYWORDS = [
  "/ad/",
  "/ads/",
  "advert",
  "guanggao",
  "promo",
  "bocai",
  "macau",
  "casino",
  "bet365",
  "qipai",
];

const REMOTE_SOURCES_CACHE_TTL_MS = 15 * 60 * 1000;
let cachedRemoteSources = { url: "", expiresAt: 0, sources: null };

// ---------------------------------------------------------------------------
// RFC 3986 URL helpers (safe across Cloudflare Workers & JXA test harness)
// ---------------------------------------------------------------------------

export function parseHttpUrl(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  const match = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?(#.*)?$/i.exec(trimmed);
  if (!match) return null;
  const protocol = match[1].toLowerCase() + ":";
  const host = match[2];
  const pathname = match[3] || "/";
  const search = match[4] || "";
  const hash = match[5] || "";
  const origin = `${protocol}//${host}`;
  const hostname = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return { protocol, host, hostname, origin, pathname, search, hash, href: trimmed };
}

function normalizeDotSegments(path) {
  const isTrailingSlash = path.endsWith("/");
  const segments = path.split("/");
  const stack = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  let out = "/" + stack.join("/");
  if (isTrailingSlash && out !== "/" && !out.endsWith("/")) {
    out += "/";
  }
  return out;
}

export function resolveUrl(target, baseUrl) {
  if (!target || typeof target !== "string") return "";
  const rel = target.trim();
  if (/^https?:\/\//i.test(rel)) return rel;
  if (/^(data|blob|javascript):/i.test(rel)) return rel;

  const base = parseHttpUrl(baseUrl);
  if (!base) return rel;

  if (rel.startsWith("//")) {
    return `${base.protocol}${rel}`;
  }
  if (rel.startsWith("?")) {
    return `${base.origin}${base.pathname}${rel}`;
  }
  if (rel.startsWith("#")) {
    return `${base.origin}${base.pathname}${base.search}${rel}`;
  }

  let rawPathAndQuery = rel;
  let queryPart = "";
  const qIdx = rel.indexOf("?");
  if (qIdx !== -1) {
    rawPathAndQuery = rel.slice(0, qIdx);
    queryPart = rel.slice(qIdx);
  }
  const hashIdx = queryPart.indexOf("#");
  if (hashIdx !== -1) {
    queryPart = queryPart.slice(0, hashIdx);
  }

  let resolvedPath;
  if (rawPathAndQuery.startsWith("/")) {
    resolvedPath = normalizeDotSegments(rawPathAndQuery);
  } else {
    const lastSlash = base.pathname.lastIndexOf("/");
    const baseDir = lastSlash >= 0 ? base.pathname.slice(0, lastSlash + 1) : "/";
    resolvedPath = normalizeDotSegments(baseDir + rawPathAndQuery);
  }

  return `${base.origin}${resolvedPath}${queryPart}`;
}

export function getQueryParams(rawSearch) {
  const params = {};
  if (!rawSearch) return params;
  const clean = rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch;
  if (!clean) return params;
  const pairs = clean.split("&");
  for (let i = 0; i < pairs.length; i++) {
    const part = pairs[i];
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq === -1) {
      params[decodeURIComponent(part)] = "";
    } else {
      const k = decodeURIComponent(part.slice(0, eq).replace(/\+/g, " "));
      const v = decodeURIComponent(part.slice(eq + 1).replace(/\+/g, " "));
      params[k] = v;
    }
  }
  return params;
}

export function isBlockedHost(hostname) {
  if (!hostname) return true;
  const h = hostname.toLowerCase();
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h === "::1" ||
    h.startsWith("fe80:") ||
    h.startsWith("fc") ||
    h.startsWith("fd")
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

export function isAllowedImageHost(hostname) {
  if (!hostname || typeof hostname !== "string") return false;
  const h = hostname.trim().toLowerCase();
  if (!h) return false;
  return (
    h === "doubanio.com" ||
    h === "douban.com" ||
    h.endsWith(".doubanio.com") ||
    h.endsWith(".douban.com")
  );
}

export function proxifyImageUrl(rawUrl, basePrefix) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  const parsed = parseHttpUrl(rawUrl);
  if (!parsed || isBlockedHost(parsed.hostname) || !isAllowedImageHost(parsed.hostname)) {
    return rawUrl;
  }
  return `${basePrefix}/img?url=${encodeURIComponent(parsed.href)}`;
}

// ---------------------------------------------------------------------------
// Path-token & Configuration Helpers
// ---------------------------------------------------------------------------

/**
 * Strips an optional `/t/<TOKEN>` prefix from `pathname` and returns
 * `{ pathToken, routePath }`.
 */
export function extractPathToken(pathname) {
  const m = /^\/t\/([^/]+)(\/.*)?$/.exec(pathname || "/");
  if (!m) {
    return { pathToken: "", routePath: pathname || "/" };
  }
  return {
    pathToken: decodeURIComponent(m[1]),
    routePath: m[2] || "/",
  };
}

/**
 * Builds the Worker prefix that embeds the active token in the URL path so
 * downstream clients (especially Syncnext) can append `?ac=...` safely.
 */
export function buildBasePrefix(workerOrigin, token = "") {
  if (!token) return workerOrigin;
  return `${workerOrigin}/t/${encodeURIComponent(token)}`;
}

export function normalizeSourceList(parsed) {
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const normalized = parsed
    .filter((item) => item && item.key && item.api)
    .map((item, idx) => ({
      key: String(item.key).trim(),
      id: String(item.id || `9a3b4e20-6c1d-4f2a-9e8b-${String(idx + 1).padStart(12, "0")}`),
      title: String(item.title || item.name || item.key),
      name: String(item.name || item.key),
      api: String(item.api).trim(),
      format: item.format === "xml" ? "xml" : "json",
      top: Boolean(item.top !== undefined ? item.top : item.Top),
      search: item.search !== undefined ? Boolean(item.search) : item.Search !== undefined ? Boolean(item.Search) : true,
      note: String(item.note || "Apple TV 直连源"),
    }));
  return normalized.length > 0 ? normalized : null;
}

export function getVodSources(env) {
  const raw = env && env.VOD_SOURCES_JSON;
  if (raw && typeof raw === "string" && raw.trim()) {
    try {
      const normalized = normalizeSourceList(JSON.parse(raw));
      if (normalized) return normalized;
    } catch (_err) {
      // Fall back to default template sources if VOD_SOURCES_JSON is malformed
    }
  }
  return DEFAULT_SOURCES;
}

export async function loadVodSources(env) {
  const remoteUrl = env && env.VOD_SOURCES_URL ? String(env.VOD_SOURCES_URL).trim() : "";
  const parsedRemote = parseHttpUrl(remoteUrl);
  if (parsedRemote && !isBlockedHost(parsedRemote.hostname)) {
    const now = Date.now();
    if (
      cachedRemoteSources.url === parsedRemote.href &&
      cachedRemoteSources.sources &&
      now < cachedRemoteSources.expiresAt
    ) {
      return cachedRemoteSources.sources;
    }
    try {
      const headers = { "User-Agent": "appletv-cn-gateway/1.1" };
      if (env.GITHUB_TOKEN) {
        headers["Authorization"] = `Bearer ${String(env.GITHUB_TOKEN).trim()}`;
      }
      const resp = await fetch(parsedRemote.href, { redirect: "follow", headers });
      if (resp.ok) {
        const parsed = await resp.json();
        const normalized = normalizeSourceList(parsed);
        if (normalized) {
          cachedRemoteSources = {
            url: parsedRemote.href,
            expiresAt: now + REMOTE_SOURCES_CACHE_TTL_MS,
            sources: normalized,
          };
          return normalized;
        }
      }
    } catch (_err) {
      if (cachedRemoteSources.url === parsedRemote.href && cachedRemoteSources.sources) {
        return cachedRemoteSources.sources;
      }
    }
  }
  return getVodSources(env);
}

export function buildBlockedRegex(env) {
  const pattern =
    (env && env.BLOCKED_CATEGORY_REGEX && String(env.BLOCKED_CATEGORY_REGEX).trim()) ||
    DEFAULT_BLOCKED_CATEGORY_REGEX;
  try {
    return new RegExp(pattern, "i");
  } catch (_err) {
    return new RegExp(DEFAULT_BLOCKED_CATEGORY_REGEX, "i");
  }
}

export function isCategoryBlocked(name, regex) {
  if (!name) return false;
  const rx = regex || new RegExp(DEFAULT_BLOCKED_CATEGORY_REGEX, "i");
  return rx.test(String(name));
}

// ---------------------------------------------------------------------------
// Syncnext & Forward Manifest Builders
// ---------------------------------------------------------------------------

/**
 * Generates Syncnext-compatible source entries.
 * Always pins `AutoPrimary` (`/vod/auto/...`) first for real-time failover,
 * followed by up to 10 individual healthy sources for global search & fallback.
 */
export function buildSyncnextSources(sources, workerOrigin, token = "") {
  const basePrefix = buildBasePrefix(workerOrigin, token);
  const autoEntry = {
    id: "00000000-0000-4000-8000-00000000a070",
    Top: true,
    note: "自动优选+实时故障切换+去切片广告",
    GEO: "Only-China",
    Search: true,
    title: "智能主力源（自动防断线）",
    name: "AutoPrimary",
    api: `${basePrefix}/vod/auto/api.php/provide/vod/at/xml`,
  };

  const individual = (sources || []).slice(0, 10).map((src) => ({
    id: src.id,
    Top: false,
    note: src.note || "直连去广告",
    GEO: "Only-China",
    Search: src.search !== false,
    title: src.title,
    name: src.name,
    api: `${basePrefix}/vod/${encodeURIComponent(src.key)}/api.php/provide/vod/at/xml`,
  }));

  return [autoEntry].concat(individual);
}

export function buildForwardManifest(workerOrigin, token = "") {
  const basePrefix = buildBasePrefix(workerOrigin, token);
  return {
    title: "Apple TV 极简云端聚合",
    description: "自动屏蔽杂乱分类并清除 M3U8 切片贴片广告，音视频直连 CDN。",
    icon: "https://raw.githubusercontent.com/huangxd-/ForwardWidgets/main/icon.png",
    widgets: [
      {
        id: "appletv.cn.clean.vod",
        title: "家庭极简影视（去广告）",
        description: "自动切换健康源、仅保留电影/剧集/综艺/动漫/纪录片/少儿分类并过滤切片广告。",
        requiredVersion: "0.0.1",
        version: "1.1.0",
        author: "appletv-cn-cloud",
        url: `${basePrefix}/forward/vod-widget.js`,
      },
    ],
  };
}

export function buildForwardWidgetJs(sources, workerOrigin, token = "") {
  const basePrefix = buildBasePrefix(workerOrigin, token);
  const sourceOptions = [{ title: "智能主力源（自动防断线）", value: "auto" }].concat(
    (sources || []).slice(0, 10).map((s) => ({ title: s.title, value: s.key }))
  );

  return `var WidgetMetadata = {
  id: "appletv.cn.clean.vod",
  title: "家庭极简影视（去广告）",
  description: "经 Cloudflare Worker 自动换源、过滤分类与 M3U8 切片广告的家庭影院模块",
  author: "appletv-cn-cloud",
  site: "${workerOrigin}",
  version: "1.1.0",
  requiredVersion: "0.0.1",
  detailCacheDuration: 300,
  modules: [
    {
      title: "最新影视",
      description: "按分类浏览去广告影视列表",
      requiresWebView: false,
      functionName: "loadVodList",
      sectionMode: false,
      cacheDuration: 300,
      params: [
        {
          name: "sourceKey",
          title: "片源线路",
          type: "enumeration",
          value: "auto",
          enumOptions: ${JSON.stringify(sourceOptions)}
        },
        {
          name: "pg",
          title: "页码",
          type: "page",
          value: "1"
        },
        {
          name: "t",
          title: "分类 ID",
          type: "input",
          description: "留空显示全部纯净分类",
          value: ""
        }
      ]
    },
    {
      title: "片名搜索",
      description: "搜索影视剧集",
      requiresWebView: false,
      functionName: "searchVod",
      sectionMode: false,
      cacheDuration: 120,
      params: [
        {
          name: "wd",
          title: "关键词",
          type: "input",
          value: ""
        },
        {
          name: "pg",
          title: "页码",
          type: "page",
          value: "1"
        }
      ]
    }
  ]
};

function buildApiUrl(sourceKey, query) {
  var key = encodeURIComponent(sourceKey || "auto");
  return "${basePrefix}/vod/" + key + "/api.php/provide/vod/?" + query;
}

function mapVodItems(list) {
  if (!Array.isArray(list)) return [];
  return list.map(function (item) {
    return {
      id: String(item.vod_id),
      type: "url",
      title: item.vod_name || "",
      posterPath: item.vod_pic || "",
      releaseDate: item.vod_year || "",
      description: item.vod_remarks || item.type_name || "",
      link: buildApiUrl("auto", "ac=detail&ids=" + encodeURIComponent(String(item.vod_id)))
    };
  });
}

async function loadVodList(params) {
  var pg = (params && params.pg) || "1";
  var t = (params && params.t) ? "&t=" + encodeURIComponent(params.t) : "";
  var sourceKey = (params && params.sourceKey) || "auto";
  var resp = await Widget.http.get(buildApiUrl(sourceKey, "ac=detail&pg=" + encodeURIComponent(pg) + t));
  var data = typeof resp.data === "string" ? JSON.parse(resp.data) : resp.data;
  return mapVodItems(data && data.list);
}

async function searchVod(params) {
  var wd = (params && params.wd) || "";
  var pg = (params && params.pg) || "1";
  if (!wd) return [];
  var resp = await Widget.http.get(buildApiUrl("auto", "ac=detail&wd=" + encodeURIComponent(wd) + "&pg=" + encodeURIComponent(pg)));
  var data = typeof resp.data === "string" ? JSON.parse(resp.data) : resp.data;
  return mapVodItems(data && data.list);
}
`;
}

// ---------------------------------------------------------------------------
// Zero-Install Web Cinema UI (/web)
// ---------------------------------------------------------------------------

/**
 * Generates a self-contained HTML5 cinema page for Mac/iPad browsers.
 * Supports VOD browsing/search/episode playback (native Safari HLS + hls.js
 * fallback for Chrome) and IPv4 Live IPTV playback/IINA deep-linking.
 */
export function buildWebPlayerHtml(workerOrigin, token = "") {
  const basePrefix = buildBasePrefix(workerOrigin, token);
  const safeBaseJson = JSON.stringify(basePrefix);
  const safeOriginJson = JSON.stringify(workerOrigin);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
<meta name="apple-mobile-web-app-title" content="客厅影院" />
<meta name="theme-color" content="#0b0d12" />
<title>客厅影院 · 网页免装版</title>
<style>
  :root {
    --bg: #0b0d12;
    --surface: #141821;
    --surface-2: #1c222f;
    --border: rgba(255, 255, 255, 0.08);
    --text: #f3f4f6;
    --muted: #9ca3af;
    --accent: #e5a93b;
    --accent-dim: rgba(229, 169, 59, 0.16);
    --danger: #ef4444;
    --radius: 12px;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  button, input, select {
    font-family: inherit;
    color: inherit;
  }
  .topbar {
    position: sticky;
    top: 0;
    z-index: 40;
    padding-top: env(safe-area-inset-top);
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
    background: rgba(11, 13, 18, 0.86);
    border-bottom: 1px solid var(--border);
  }
  .topbar-inner {
    max-width: 1360px;
    margin: 0 auto;
    padding: 12px 20px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 18px;
    font-weight: 700;
    letter-spacing: -0.02em;
    margin-right: 8px;
  }
  .brand-dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--accent);
    box-shadow: 0 0 12px var(--accent);
  }
  .tabs {
    display: inline-flex;
    background: var(--surface);
    padding: 3px;
    border-radius: 10px;
    border: 1px solid var(--border);
  }
  .tab-btn {
    border: 0;
    background: transparent;
    padding: 7px 14px;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 600;
    color: var(--muted);
    cursor: pointer;
    transition: all 0.16s ease;
  }
  .tab-btn.active {
    background: var(--accent);
    color: #111318;
  }
  .search-wrap {
    flex: 1;
    min-width: 210px;
    max-width: 420px;
    display: flex;
    align-items: center;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 0 10px;
  }
  .search-wrap input {
    flex: 1;
    min-width: 0;
    width: auto;
    border: 0;
    outline: none;
    background: transparent;
    padding: 8px 6px;
    font-size: 13px;
  }
  .btn-ghost {
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    border-radius: 9px;
    padding: 7px 12px;
    font-size: 13px;
    cursor: pointer;
    transition: background 0.15s ease, border-color 0.15s ease;
    text-decoration: none;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .btn-ghost:hover {
    background: var(--surface-2);
    border-color: rgba(255, 255, 255, 0.2);
  }
  .btn-accent {
    border: 0;
    background: var(--accent);
    color: #111318;
    font-weight: 600;
    border-radius: 9px;
    padding: 7px 14px;
    font-size: 13px;
    cursor: pointer;
    text-decoration: none;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .select-source {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 7px 10px;
    font-size: 13px;
    max-width: 220px;
  }
  .container {
    max-width: 1360px;
    margin: 0 auto;
    padding: 18px 20px calc(60px + env(safe-area-inset-bottom));
  }
  .pills {
    display: flex;
    gap: 8px;
    overflow-x: auto;
    padding-bottom: 10px;
    margin-bottom: 16px;
    scrollbar-width: none;
  }
  .pills::-webkit-scrollbar { display: none; }
  .pill {
    flex: 0 0 auto;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--muted);
    padding: 6px 14px;
    border-radius: 999px;
    font-size: 13px;
    cursor: pointer;
    transition: all 0.15s ease;
  }
  .pill.active {
    background: var(--accent-dim);
    border-color: var(--accent);
    color: var(--accent);
    font-weight: 600;
  }
  .filter-panel {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 16px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 10px 14px;
    margin-bottom: 16px;
  }
  .filter-group {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }
  .filter-label {
    font-size: 12px;
    color: var(--muted);
    margin-right: 2px;
  }
  .mini-pill {
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--muted);
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 12px;
    cursor: pointer;
    transition: all 0.14s ease;
  }
  .mini-pill.active {
    background: var(--accent);
    color: #111318;
    border-color: var(--accent);
    font-weight: 600;
  }
  .rank-tag {
    position: absolute;
    left: 6px;
    top: 6px;
    background: rgba(11, 13, 18, 0.82);
    color: #fde68a;
    font-size: 11px;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 6px;
    border: 1px solid rgba(229, 169, 59, 0.35);
  }
  .modal-head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin: 8px 0 12px;
  }
  .section-title {
    font-size: 15px;
    font-weight: 600;
    color: var(--text);
  }
  .history-strip {
    display: flex;
    gap: 12px;
    overflow-x: auto;
    padding-bottom: 8px;
    margin-bottom: 20px;
  }
  .history-card {
    flex: 0 0 220px;
    display: flex;
    gap: 10px;
    align-items: center;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 8px;
    cursor: pointer;
    transition: border-color 0.15s ease;
  }
  .history-card:hover { border-color: var(--accent); }
  .history-card img {
    width: 44px;
    height: 60px;
    object-fit: cover;
    border-radius: 6px;
    background: var(--surface-2);
  }
  .history-meta {
    min-width: 0;
    flex: 1;
  }
  .history-title {
    font-size: 13px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .history-sub {
    font-size: 12px;
    color: var(--accent);
    margin-top: 3px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(156px, 1fr));
    gap: 18px 14px;
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
    cursor: pointer;
    transition: transform 0.18s ease, border-color 0.18s ease;
  }
  .card:hover {
    transform: translateY(-3px);
    border-color: rgba(229, 169, 59, 0.55);
  }
  .poster-box {
    position: relative;
    aspect-ratio: 2 / 3;
    background: linear-gradient(145deg, #1b2232 0%, #111520 100%);
    overflow: hidden;
  }
  .poster-box img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .poster-box img.img-failed, .history-card img.img-failed {
    opacity: 0;
  }
  .badge {
    position: absolute;
    right: 6px;
    bottom: 6px;
    background: rgba(11, 13, 18, 0.82);
    color: var(--accent);
    font-size: 11px;
    padding: 2px 7px;
    border-radius: 6px;
    max-width: 88%;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .card-body { padding: 9px 10px 10px; }
  .card-title {
    font-size: 13.5px;
    font-weight: 600;
    line-height: 1.35;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .card-sub {
    font-size: 11.5px;
    color: var(--muted);
    margin-top: 3px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .pager {
    display: flex;
    justify-content: center;
    align-items: center;
    gap: 12px;
    margin-top: 26px;
  }
  .status-bar {
    padding: 18px 0;
    color: var(--muted);
    font-size: 13px;
    text-align: center;
  }
  .live-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 12px 14px;
    margin-bottom: 16px;
  }
  .live-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
    gap: 12px;
  }
  .live-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 11px;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .live-card-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .live-name {
    font-size: 15px;
    font-weight: 600;
  }
  .live-tag {
    font-size: 11px;
    color: var(--muted);
    background: var(--surface-2);
    padding: 2px 7px;
    border-radius: 6px;
  }
  .live-lines {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .line-btn {
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    border-radius: 7px;
    padding: 5px 10px;
    font-size: 12px;
    cursor: pointer;
    text-decoration: none;
  }
  .line-btn:hover { border-color: var(--accent); color: var(--accent); }
  .modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 90;
    background: rgba(5, 7, 10, 0.92);
    backdrop-filter: blur(8px);
    display: none;
    align-items: flex-start;
    justify-content: center;
    overflow-y: auto;
    padding: 24px 16px 48px;
  }
  .modal-backdrop.open { display: flex; }
  .modal-box {
    width: 100%;
    max-width: 1020px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 16px;
    overflow: hidden;
  }
  .modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 14px 18px;
    border-bottom: 1px solid var(--border);
  }
  .modal-title {
    font-size: 16px;
    font-weight: 700;
  }
  .video-stage {
    position: relative;
    background: #000;
    aspect-ratio: 16 / 9;
    width: 100%;
  }
  .video-stage video {
    width: 100%;
    height: 100%;
    display: block;
    background: #000;
  }
  .player-helper {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 18px;
    background: #10141c;
    border-bottom: 1px solid var(--border);
    font-size: 12.5px;
    color: var(--muted);
  }
  .player-helper.warn {
    color: #fca5a5;
    background: rgba(239, 68, 68, 0.08);
  }
  .modal-body { padding: 16px 18px 20px; }
  .ep-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 10px;
    max-height: 240px;
    overflow-y: auto;
  }
  .ep-btn {
    border: 1px solid var(--border);
    background: var(--surface-2);
    border-radius: 8px;
    padding: 6px 12px;
    font-size: 12.5px;
    cursor: pointer;
  }
  .ep-btn.active {
    background: var(--accent);
    color: #111318;
    border-color: var(--accent);
    font-weight: 600;
  }
  .vod-desc {
    margin-top: 14px;
    font-size: 12.5px;
    line-height: 1.6;
    color: var(--muted);
  }
  .hidden { display: none !important; }
  @media (max-width: 640px) {
    .topbar-inner { padding: 10px 12px; gap: 8px; }
    .search-wrap { order: 3; min-width: 0; max-width: none; flex: 1 1 100%; }
    .select-source { order: 4; max-width: none; width: 100%; }
    .container { padding: 12px 12px calc(48px + env(safe-area-inset-bottom)); }
    .grid { grid-template-columns: repeat(auto-fill, minmax(128px, 1fr)); gap: 12px 10px; }
    .modal-backdrop { padding: 10px 8px 32px; }
  }
</style>
</head>
<body>
<header class="topbar">
  <div class="topbar-inner">
    <div class="brand"><span class="brand-dot"></span><span>客厅影院</span></div>
    <div class="tabs">
      <button class="tab-btn active" id="tabVod" type="button">在线点播</button>
      <button class="tab-btn" id="tabLive" type="button">电视直播</button>
    </div>
    <div class="search-wrap" id="searchBox">
      <input id="searchInput" type="search" placeholder="搜剧名、电影、综艺、动漫（回车）..." />
      <button class="btn-ghost" id="searchBtn" type="button" style="border:0;padding:4px 8px;">搜索</button>
    </div>
    <select class="select-source" id="sourceSelect" title="切换点播线路">
      <option value="auto">智能主力源（自动防断线）</option>
    </select>
  </div>
</header>

<main class="container">
  <section id="vodView">
    <div id="historySection" class="hidden">
      <div class="section-head">
        <span class="section-title">最近观看</span>
        <button class="btn-ghost" id="clearHistoryBtn" type="button" style="padding:4px 10px;font-size:12px;">清空记录</button>
      </div>
      <div class="history-strip" id="historyStrip"></div>
    </div>

    <div class="pills" id="discoverTabs">
      <button class="pill active" data-kind="tv" type="button">最近热播剧</button>
      <button class="pill" data-kind="library" type="button">全部片源</button>
      <button class="pill" data-kind="kids" type="button">儿童动画</button>
      <button class="pill" data-kind="streaming" type="button">奈飞 / 迪士尼 / 海外</button>
      <button class="pill" data-kind="movie" type="button">热门电影</button>
      <button class="pill" data-kind="variety" type="button">热门综艺</button>
      <button class="pill" data-kind="anime" type="button">热门动漫</button>
    </div>

    <div class="filter-panel" id="filterPanel">
      <div class="filter-group" id="regionGroup">
        <span class="filter-label">地区</span>
        <button class="mini-pill active" data-region="all" type="button">全部地区</button>
        <button class="mini-pill" data-region="cn" type="button">大陆</button>
        <button class="mini-pill" data-region="hk_tw" type="button">港澳台</button>
        <button class="mini-pill" data-region="jp_kr" type="button">日韩</button>
        <button class="mini-pill" data-region="west" type="button">欧美</button>
      </div>
      <div class="filter-group" id="yearGroup">
        <span class="filter-label">年份</span>
        <button class="mini-pill active" data-year="all" type="button">全部年份</button>
        <button class="mini-pill" data-year="2026" type="button">2026</button>
        <button class="mini-pill" data-year="2025" type="button">2025</button>
        <button class="mini-pill" data-year="2024" type="button">2024</button>
        <button class="mini-pill" data-year="2023" type="button">2023</button>
        <button class="mini-pill" data-year="earlier" type="button">2022及更早</button>
      </div>
      <div class="filter-group" id="sortGroup">
        <span class="filter-label">排序</span>
        <button class="mini-pill active" data-sort="hot" type="button">最近热播</button>
        <button class="mini-pill" data-sort="latest" type="button">最新更新</button>
        <button class="mini-pill" data-sort="rating" type="button">评分优先</button>
      </div>
    </div>

    <div class="filter-panel hidden" id="kidsPanel">
      <div class="filter-group" id="kidsSubGroup" style="width:100%;">
        <span class="filter-label">儿童专题</span>
        <button class="mini-pill active" data-kids-sub="all" type="button">全部儿童</button>
        <button class="mini-pill" data-kids-sub="cn" type="button">中文动画</button>
        <button class="mini-pill" data-kids-sub="en" type="button">英文原声</button>
        <button class="mini-pill" data-kids-sub="disney" type="button">迪士尼·皮克斯</button>
        <button class="mini-pill" data-kids-sub="phonics" type="button">英文儿歌与拼读</button>
      </div>
      <div class="filter-group" id="kidsQuickChips" style="width:100%;">
        <span class="filter-label">中英双语片单</span>
        <button class="mini-pill" data-quick="布鲁伊" type="button">布鲁伊 Bluey</button>
        <button class="mini-pill" data-quick="小猪佩奇" type="button">小猪佩奇 Peppa</button>
        <button class="mini-pill" data-quick="汪汪队立大功" type="button">汪汪队</button>
        <button class="mini-pill" data-quick="海底小纵队" type="button">海底小纵队</button>
        <button class="mini-pill" data-quick="小羊肖恩" type="button">小羊肖恩</button>
        <button class="mini-pill" data-quick="海绵宝宝" type="button">海绵宝宝</button>
        <button class="mini-pill" data-quick="猫和老鼠" type="button">猫和老鼠</button>
        <button class="mini-pill" data-quick="熊出没" type="button">熊出没</button>
        <button class="mini-pill" data-quick="喜羊羊与灰太狼" type="button">喜羊羊</button>
        <button class="mini-pill" data-quick="超级飞侠" type="button">超级飞侠</button>
        <button class="mini-pill" data-quick="大耳朵图图" type="button">大耳朵图图</button>
        <button class="mini-pill" data-quick="冰雪奇缘" type="button">冰雪奇缘</button>
        <button class="mini-pill" data-quick="疯狂动物城" type="button">疯狂动物城</button>
        <button class="mini-pill" data-quick="English Singsing" type="button">English Singsing</button>
        <button class="mini-pill" data-quick="Dave and Ava" type="button">Dave and Ava</button>
      </div>
    </div>

    <div class="filter-panel hidden" id="streamingPanel">
      <div class="filter-group" id="streamingSubGroup" style="width:100%;">
        <span class="filter-label">海外平台</span>
        <button class="mini-pill active" data-stream-sub="all" type="button">全部海外</button>
        <button class="mini-pill" data-stream-sub="netflix" type="button">Netflix 奈飞</button>
        <button class="mini-pill" data-stream-sub="disney" type="button">Disney+ 迪士尼</button>
        <button class="mini-pill" data-stream-sub="hbo" type="button">HBO / Max</button>
        <button class="mini-pill" data-stream-sub="appletv" type="button">Apple TV+</button>
        <button class="mini-pill" data-stream-sub="other_stream" type="button">Amazon / BBC</button>
      </div>
    </div>

    <div class="pills hidden" id="categoryPills"></div>
    <div class="grid" id="vodGrid"></div>
    <div class="status-bar" id="vodStatus">正在加载最近热播剧...</div>
    <div class="pager hidden" id="vodPager">
      <button class="btn-ghost" id="prevPageBtn" type="button">上一页</button>
      <span id="pageLabel" style="font-size:13px;color:var(--muted);">第 1 页</span>
      <button class="btn-ghost" id="nextPageBtn" type="button">下一页</button>
    </div>
  </section>

  <section id="liveView" class="hidden">
    <div class="live-toolbar">
      <div id="liveToolbarHint" style="font-size:13px;color:var(--muted);">
        提示：Mac 上点击频道即可试播；部分纯 HTTP 直播台在 HTTPS 网页下可能被浏览器拦截，推荐用 Safari 或右侧 <b>IINA 一键直连</b>（全台毫秒换台）。
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <a class="btn-accent" id="openIinaAllBtn" href="#">在 IINA 中打开完整直播单</a>
        <button class="btn-ghost" id="copyIptvUrlBtn" type="button">复制 M3U 地址</button>
      </div>
    </div>
    <div class="pills" id="livePills"></div>
    <div class="live-grid" id="liveGrid"></div>
    <div class="status-bar" id="liveStatus"></div>
  </section>
</main>

<div class="modal-backdrop" id="playerModal">
  <div class="modal-box">
    <div class="modal-head">
      <div class="modal-title" id="modalTitle">正在加载...</div>
      <div class="modal-head-actions">
        <select class="select-source" id="modalSourceSelect" title="切换当前剧集采集源" style="padding:5px 8px;font-size:12px;max-width:170px;"></select>
        <button class="btn-ghost" id="closeModalBtn" type="button">关闭 (Esc)</button>
      </div>
    </div>
    <div class="video-stage">
      <video id="videoEl" controls playsinline autoplay></video>
    </div>
    <div class="player-helper" id="playerHelper">
      <span id="playerHintText">推荐使用 Mac / iPad 原生 Safari 观看（零跨域兼容 + 支持隔空投送 AirPlay）。</span>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn-ghost" id="copyStreamBtn" type="button" style="padding:4px 10px;font-size:12px;">复制当前播放地址</button>
        <a class="btn-ghost" id="openIinaStreamBtn" href="#" style="padding:4px 10px;font-size:12px;">用 IINA 打开</a>
      </div>
    </div>
    <div class="modal-body">
      <div id="versionSection" class="hidden" style="margin-bottom:12px;">
        <div style="font-size:13px;color:var(--muted);">版本 / 配音 / 季数切换</div>
        <div class="ep-grid" id="versionGrid" style="max-height:96px;"></div>
      </div>
      <div style="font-size:13px;color:var(--muted);" id="episodeHeader">选集</div>
      <div class="ep-grid" id="episodeGrid"></div>
      <div class="vod-desc" id="vodDesc"></div>
    </div>
  </div>
</div>

<script>
(function () {
  var BASE = ${safeBaseJson};
  var WORKER_ORIGIN = ${safeOriginJson};
  var HISTORY_KEY = "appletv_cn_web_history_v1";
  var IS_MOBILE = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || "");

  var state = {
    mode: "vod",
    discoverKind: "tv",
    kidsSub: "all",
    streamSub: "all",
    region: "all",
    year: "all",
    sort: "hot",
    sourceKey: "auto",
    sourceList: [{ key: "auto", title: "智能主力源（自动防断线）" }],
    tid: "",
    wd: "",
    pg: 1,
    pageCount: 1,
    liveChannels: [],
    liveGroup: "央视",
    hlsInstance: null,
    hlsLoadPromise: null,
    currentStreamUrl: "",
    currentVodItem: null,
    currentSearchTitle: "",
    currentVersions: [],
    currentEpisodes: [],
    currentEpisodeIdx: 0
  };

  function byId(id) { return document.getElementById(id); }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function proxifyCover(url) {
    if (!url || typeof url !== "string") return "";
    if (/^https?:\\/\\/([^/]+\\.)?douban(?:io)?\\.com\\//i.test(url)) {
      return BASE + "/img?url=" + encodeURIComponent(url);
    }
    return url;
  }

  function clientRegionBucket(areaText, typeNameText) {
    var combined = String(areaText || "") + " " + String(typeNameText || "");
    if (/香港|台湾|港台|港澳台|中国香港|中国台湾|澳门/i.test(combined)) return "hk_tw";
    if (/中国大陆|大陆|内地|国产|中国(?!香港|台湾|澳门)/i.test(combined)) return "cn";
    if (/日本|韩国|日韩|朝鲜/i.test(combined)) return "jp_kr";
    if (/美国|英国|欧美|法国|德国|加拿大|澳大利亚|西班牙|意大利|俄罗斯|欧洲|美洲/i.test(combined)) return "west";
    return "other";
  }

  function clientMatchesYear(yearVal, yf) {
    if (!yf || yf === "all") return true;
    var m = /(19\d{2}|20\d{2})/.exec(String(yearVal || ""));
    var ny = m ? Number(m[1]) : 0;
    if (yf === "earlier") return ny > 0 && ny <= 2022;
    return ny === Number(yf);
  }

  function clientRankMacCms(list, sortMode) {
    var arr = (list || []).slice();
    arr.sort(function (a, b) {
      var ya = Number((/(19\d{2}|20\d{2})/.exec(String(a.vod_year || "")) || [0, 0])[1]);
      var yb = Number((/(19\d{2}|20\d{2})/.exec(String(b.vod_year || "")) || [0, 0])[1]);
      var ha = Number(a.vod_hits || 0);
      var hb = Number(b.vod_hits || 0);
      var ra = parseFloat(a.vod_douban_score || a.vod_score || 0) || 0;
      var rb = parseFloat(b.vod_douban_score || b.vod_score || 0) || 0;
      var ta = Date.parse(String(a.vod_time || "").replace(" ", "T")) || 0;
      var tb = Date.parse(String(b.vod_time || "").replace(" ", "T")) || 0;
      if (sortMode === "latest") return (tb - ta) || (hb - ha);
      if (sortMode === "rating") return (rb - ra) || (yb - ya) || (hb - ha);
      var rA = ya >= 2026 ? 2 : ya >= 2025 ? 1 : 0;
      var rB = yb >= 2026 ? 2 : yb >= 2025 ? 1 : 0;
      if (rB !== rA) return rB - rA;
      if (hb !== ha) return hb - ha;
      if (rb !== ra) return rb - ra;
      return tb - ta;
    });
    return arr;
  }

  function loadHistory() {
    try {
      var raw = localStorage.getItem(HISTORY_KEY);
      var arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (e) {
      return [];
    }
  }

  function saveHistoryItem(item, epName, epIdx) {
    try {
      var list = loadHistory().filter(function (x) {
        return !(String(x.vod_id) === String(item.vod_id) && x.sourceKey === state.sourceKey);
      });
      list.unshift({
        vod_id: item.vod_id,
        vod_name: item.vod_name,
        vod_pic: item.vod_pic || "",
        vod_remarks: item.vod_remarks || "",
        vod_play_from: item.vod_play_from || "",
        vod_play_url: item.vod_play_url || "",
        vod_content: item.vod_content || item.vod_blurb || "",
        sourceKey: state.sourceKey,
        epName: epName || "",
        epIdx: epIdx || 0,
        ts: Date.now()
      });
      localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, 12)));
      renderHistory();
    } catch (e) {}
  }

  function renderHistory() {
    var list = loadHistory();
    var sec = byId("historySection");
    var strip = byId("historyStrip");
    if (!list.length || state.wd) {
      sec.classList.add("hidden");
      return;
    }
    sec.classList.remove("hidden");
    strip.innerHTML = "";
    list.forEach(function (entry) {
      var div = document.createElement("div");
      div.className = "history-card";
      div.innerHTML =
        '<img referrerpolicy="no-referrer" src="' + escapeHtml(proxifyCover(entry.vod_pic)) + '" alt="" loading="lazy" onerror="this.classList.add(\\'img-failed\\')" />' +
        '<div class="history-meta">' +
          '<div class="history-title">' + escapeHtml(entry.vod_name) + '</div>' +
          '<div class="history-sub">续播：' + escapeHtml(entry.epName || "第1集") + '</div>' +
        '</div>';
      div.addEventListener("click", function () {
        openVodModal(entry, entry.epIdx || 0);
      });
      strip.appendChild(div);
    });
  }

  function parseXmlVodResponse(xmlText) {
    var doc = new DOMParser().parseFromString(xmlText, "text/xml");
    var classes = [];
    var tys = doc.querySelectorAll("class > ty");
    for (var i = 0; i < tys.length; i++) {
      classes.push({
        type_id: tys[i].getAttribute("id") || "",
        type_name: (tys[i].textContent || "").trim()
      });
    }
    var listEl = doc.querySelector("list");
    var videos = doc.querySelectorAll("list > video");
    var items = [];
    function tagText(node, tag) {
      var el = node.querySelector(tag);
      return el ? (el.textContent || "").trim() : "";
    }
    for (var j = 0; j < videos.length; j++) {
      var v = videos[j];
      var dd = v.querySelector("dl > dd");
      items.push({
        vod_id: tagText(v, "id"),
        type_id: tagText(v, "tid"),
        type_name: tagText(v, "type"),
        vod_name: tagText(v, "name"),
        vod_pic: tagText(v, "pic"),
        vod_year: tagText(v, "year"),
        vod_remarks: tagText(v, "note"),
        vod_content: tagText(v, "des"),
        vod_play_from: dd ? (dd.getAttribute("flag") || "m3u8") : "m3u8",
        vod_play_url: dd ? (dd.textContent || "").trim() : ""
      });
    }
    return {
      page: Number((listEl && listEl.getAttribute("page")) || 1),
      pagecount: Number((listEl && listEl.getAttribute("pagecount")) || 1),
      class: classes,
      list: items
    };
  }

  async function fetchVodApi(queryStr, overrideKey) {
    var sk = overrideKey || state.sourceKey || "auto";
    var url = BASE + "/vod/" + encodeURIComponent(sk) + "/api.php/provide/vod/?" + queryStr;
    var resp = await fetch(url);
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    var text = await resp.text();
    if (text.trim().charAt(0) === "<") {
      return parseXmlVodResponse(text);
    }
    return JSON.parse(text);
  }

  function syncSourceSelects() {
    [byId("sourceSelect"), byId("modalSourceSelect")].forEach(function (sel) {
      if (!sel) return;
      sel.innerHTML = "";
      state.sourceList.forEach(function (s) {
        var opt = document.createElement("option");
        opt.value = s.key;
        opt.textContent = s.title;
        sel.appendChild(opt);
      });
      sel.value = state.sourceKey;
    });
  }

  async function initSources() {
    try {
      var resp = await fetch(BASE + "/syncnext/sources.json");
      if (!resp.ok) return;
      var arr = await resp.json();
      state.sourceList = arr.map(function (src) {
        var key = "auto";
        var m = /\\/vod\\/([^/]+)\\/api\\.php/.exec(src.api || "");
        if (m) key = decodeURIComponent(m[1]);
        return { key: key, title: src.title || src.name || key };
      });
      syncSourceSelects();
    } catch (e) {}
  }

  function updateFilterVisibility() {
    var isSearching = Boolean(state.wd);
    var isKids = !isSearching && state.discoverKind === "kids";
    var isStreaming = !isSearching && state.discoverKind === "streaming";
    var isLibrary = !isSearching && state.discoverKind === "library";
    if (byId("filterPanel")) byId("filterPanel").classList.toggle("hidden", isKids || isStreaming);
    if (byId("kidsPanel")) byId("kidsPanel").classList.toggle("hidden", !isKids);
    if (byId("streamingPanel")) byId("streamingPanel").classList.toggle("hidden", !isStreaming);
    if (byId("categoryPills")) byId("categoryPills").classList.toggle("hidden", !isLibrary);
  }

  async function loadCategories() {
    try {
      var data = await fetchVodApi("ac=list&pg=1");
      var pills = byId("categoryPills");
      pills.innerHTML = "";
      var allBtn = document.createElement("button");
      allBtn.type = "button";
      allBtn.className = "pill" + (state.tid === "" ? " active" : "");
      allBtn.textContent = "全部片源";
      allBtn.addEventListener("click", function () {
        state.tid = "";
        state.wd = "";
        state.pg = 1;
        byId("searchInput").value = "";
        loadCategories();
        loadVodGrid();
      });
      pills.appendChild(allBtn);

      (data.class || []).forEach(function (cls) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "pill" + (String(state.tid) === String(cls.type_id) ? " active" : "");
        btn.textContent = cls.type_name;
        btn.addEventListener("click", function () {
          state.tid = String(cls.type_id);
          state.wd = "";
          state.pg = 1;
          byId("searchInput").value = "";
          loadCategories();
          loadVodGrid();
        });
        pills.appendChild(btn);
      });
    } catch (e) {}
  }

  function renderVodCards(cards, isHotDiscover) {
    var grid = byId("vodGrid");
    grid.innerHTML = "";
    cards.forEach(function (cardData) {
      var title = cardData.title || cardData.vod_name || "";
      var cover = cardData.cover || cardData.vod_pic || "";
      var year = cardData.year || cardData.vod_year || "";
      var regionLabel = cardData.regionLabel || "";
      var typeName = cardData.type_name || "";
      var rating = cardData.rating || "";
      var remarks = cardData.remarks || cardData.vod_remarks || "";
      var subText = [year, regionLabel || typeName].filter(Boolean).join(" · ") || "高清在线";

      var card = document.createElement("div");
      card.className = "card";
      card.innerHTML =
        '<div class="poster-box">' +
          '<img referrerpolicy="no-referrer" src="' + escapeHtml(proxifyCover(cover)) + '" alt="' + escapeHtml(title) + '" loading="lazy" onerror="this.classList.add(\\'img-failed\\')" />' +
          (rating ? '<span class="rank-tag">豆瓣 ' + escapeHtml(rating) + '</span>' : "") +
          (remarks ? '<span class="badge">' + escapeHtml(remarks) + '</span>' : "") +
        '</div>' +
        '<div class="card-body">' +
          '<div class="card-title">' + escapeHtml(title) + '</div>' +
          '<div class="card-sub">' + escapeHtml(subText) + '</div>' +
        '</div>';
      card.addEventListener("click", function () {
        if (cardData.vod_play_url) {
          openVodModal(cardData, 0);
        } else if (isHotDiscover || cardData.fromDouban) {
          openHotCardAndResolve(cardData);
        } else {
          openVodModal(cardData, 0);
        }
      });
      grid.appendChild(card);
    });
  }

  async function loadVodGrid() {
    var grid = byId("vodGrid");
    var status = byId("vodStatus");
    var pager = byId("vodPager");
    grid.innerHTML = "";
    pager.classList.add("hidden");
    renderHistory();
    updateFilterVisibility();

    var useLibraryMode = Boolean(state.wd) || state.discoverKind === "library";

    if (!useLibraryMode) {
      status.textContent = "正在加载片单...";
      try {
        var subParam = state.discoverKind === "kids"
          ? state.kidsSub
          : (state.discoverKind === "streaming" ? state.streamSub : "all");
        var dUrl =
          BASE +
          "/discover/hot?kind=" + encodeURIComponent(state.discoverKind) +
          "&sub=" + encodeURIComponent(subParam) +
          "&region=" + encodeURIComponent(state.region) +
          "&year=" + encodeURIComponent(state.year) +
          "&sort=" + encodeURIComponent(state.sort) +
          "&pg=" + encodeURIComponent(state.pg);
        var resp = await fetch(dUrl);
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        var data = await resp.json();
        var items = data.items || [];
        state.pageCount = Math.max(1, Number(data.pageCount || 1));

        if (!items.length) {
          status.textContent = "当前筛选下暂无结果，可切换子分类或点「全部片源」查看。";
          return;
        }
        status.textContent = "";
        renderVodCards(items, true);
        byId("pageLabel").textContent = "第 " + state.pg + " / " + state.pageCount + " 页";
        byId("prevPageBtn").disabled = state.pg <= 1;
        byId("nextPageBtn").disabled = state.pg >= state.pageCount;
        pager.classList.remove("hidden");
      } catch (err) {
        status.textContent = "片单加载失败（" + err.message + "），请切换「全部片源」。";
      }
      return;
    }

    status.textContent = state.wd ? "正在全库搜索「" + state.wd + "」..." : "正在加载全部片源...";
    try {
      var q = "ac=detail&pg=" + encodeURIComponent(state.pg);
      if (state.wd) {
        q += "&wd=" + encodeURIComponent(state.wd);
      } else if (state.tid) {
        q += "&t=" + encodeURIComponent(state.tid);
      }
      var rawData = await fetchVodApi(q);
      var rawList = rawData.list || [];
      state.pageCount = Math.max(1, Number(rawData.pagecount || 1));

      if (state.wd && !rawList.length && state.sourceKey === "auto") {
        var altKeys = getOrderedSourceKeys("").slice(0, 6);
        for (var ai = 0; ai < altKeys.length; ai++) {
          if (altKeys[ai] === "auto") continue;
          try {
            var altData = await fetchVodApi(q, altKeys[ai]);
            if (altData && Array.isArray(altData.list) && altData.list.length > 0) {
              rawList = altData.list;
              state.pageCount = Math.max(1, Number(altData.pagecount || 1));
              break;
            }
          } catch (e) {}
        }
      }

      var filtered = rawList.filter(function (it) {
        if (state.region !== "all" && clientRegionBucket(it.vod_area, it.type_name) !== state.region) return false;
        if (!clientMatchesYear(it.vod_year, state.year)) return false;
        return true;
      });
      filtered = clientRankMacCms(filtered, state.sort);

      if (!filtered.length) {
        status.textContent = state.wd
          ? "当前筛选条件下未匹配到「" + state.wd + "」，可尝试重置地区/年份或在右上角换源。"
          : "本页无符合当前地区/年份筛选的片源，可翻下一页或放宽年份条件。";
        if (state.pg < state.pageCount) {
          byId("pageLabel").textContent = "第 " + state.pg + " / " + state.pageCount + " 页";
          byId("prevPageBtn").disabled = state.pg <= 1;
          byId("nextPageBtn").disabled = false;
          pager.classList.remove("hidden");
        }
        return;
      }

      status.textContent = "";
      renderVodCards(filtered, false);
      byId("pageLabel").textContent = "第 " + state.pg + " / " + state.pageCount + " 页";
      byId("prevPageBtn").disabled = state.pg <= 1;
      byId("nextPageBtn").disabled = state.pg >= state.pageCount;
      pager.classList.remove("hidden");
    } catch (err2) {
      status.textContent = "加载失败（" + err2.message + "），可在右上角切换备用片源线路。";
    }
  }

  function getOrderedSourceKeys(preferredKey) {
    var ordered = [];
    if (preferredKey) ordered.push(preferredKey);
    var priorityRe = /wujin|modu|ffzy|lzcaiji|rycj|ikun/i;
    state.sourceList.forEach(function (s) {
      if (ordered.indexOf(s.key) === -1 && priorityRe.test(s.key)) {
        ordered.push(s.key);
      }
    });
    state.sourceList.forEach(function (s) {
      if (ordered.indexOf(s.key) === -1) {
        ordered.push(s.key);
      }
    });
    return ordered;
  }

  function getSourceShortTitle(key) {
    for (var i = 0; i < state.sourceList.length; i++) {
      if (state.sourceList[i].key === key) {
        return String(state.sourceList[i].title || key).replace(/（.*?）/g, "").trim();
      }
    }
    return key;
  }

  function collectVodMatches(items, title, year) {
    if (!items || !items.length) return [];
    var target = String(title || "").replace(/[\s：:·\-]/g, "").toLowerCase();
    var scored = [];
    items.forEach(function (it) {
      var rawName = String(it.vod_name || "");
      var cand = rawName.replace(/[\s：:·\-]/g, "").toLowerCase();
      var titleScore = 0;
      if (target && cand === target) titleScore = 100;
      else if (target && cand.indexOf(target) === 0) titleScore = 60;
      else if (target && cand.indexOf(target) !== -1) titleScore = 30;
      if (titleScore < 30) return;

      var totalScore = titleScore;
      if (year && String(it.vod_year || "") === String(year)) totalScore += 20;
      if (/电影解说|解说/i.test(rawName)) totalScore -= 50;
      if (extractEpisodes(it).length > 0) totalScore += 15;
      scored.push({ it: it, score: totalScore });
    });
    scored.sort(function (a, b) { return b.score - a.score; });
    return scored.map(function (entry) { return entry.it; });
  }

  function renderVersionGrid() {
    var sec = byId("versionSection");
    var grid = byId("versionGrid");
    if (!sec || !grid) return;
    if (!state.currentVersions || state.currentVersions.length <= 1) {
      sec.classList.add("hidden");
      grid.innerHTML = "";
      return;
    }
    sec.classList.remove("hidden");
    grid.innerHTML = "";
    state.currentVersions.forEach(function (ver) {
      var btn = document.createElement("button");
      btn.type = "button";
      var isCurrent = state.currentVodItem &&
        String(state.currentVodItem.vod_id) === String(ver.item.vod_id) &&
        String(state.currentVodItem.vod_name) === String(ver.item.vod_name);
      btn.className = "ep-btn" + (isCurrent ? " active" : "");
      btn.textContent = ver.label;
      btn.addEventListener("click", function () {
        if (byId("modalSourceSelect")) byId("modalSourceSelect").value = ver.sourceKey;
        openVodModal(ver.item, 0, true);
      });
      grid.appendChild(btn);
    });
  }

  async function resolveAndPlayTitle(title, year, preferredKey, fallbackCover) {
    state.currentSearchTitle = title;
    state.currentVersions = [];
    if (byId("versionSection")) byId("versionSection").classList.add("hidden");
    byId("modalTitle").textContent = title + "（正在匹配可播片源...）";
    byId("episodeHeader").textContent = "正在检索可用集数...";
    byId("episodeGrid").innerHTML = "";
    byId("vodDesc").textContent = "";
    byId("playerModal").classList.add("open");
    resetPlayerHelper(false, "正在从健康片源中自动匹配播放地址与国语/原声版本...");

    var keysToTry = getOrderedSourceKeys(preferredKey).slice(0, 6);
    var responses = await Promise.all(
      keysToTry.map(function (k) {
        return fetchVodApi("ac=detail&wd=" + encodeURIComponent(title), k)
          .then(function (data) { return { key: k, data: data }; })
          .catch(function () { return null; });
      })
    );

    var collected = [];
    var seenKeys = {};
    for (var i = 0; i < responses.length; i++) {
      var r = responses[i];
      if (!r || !r.data) continue;
      var matches = collectVodMatches(r.data.list || [], title, year);
      for (var j = 0; j < matches.length; j++) {
        var mItem = matches[j];
        if (extractEpisodes(mItem).length === 0) continue;
        var dedupKey = r.key + "|" + String(mItem.vod_name || "");
        if (seenKeys[dedupKey]) continue;
        seenKeys[dedupKey] = true;
        if (fallbackCover && !mItem.vod_pic) mItem.vod_pic = fallbackCover;
        collected.push({
          sourceKey: r.key,
          label: String(mItem.vod_name || title) + "（" + getSourceShortTitle(r.key) + "）",
          item: mItem
        });
        if (collected.length >= 8) break;
      }
      if (collected.length >= 8) break;
    }

    if (collected.length > 0) {
      state.currentVersions = collected;
      if (byId("modalSourceSelect")) byId("modalSourceSelect").value = collected[0].sourceKey;
      openVodModal(collected[0].item, 0, true);
      return;
    }

    byId("modalTitle").textContent = title + "（暂未搜到片源）";
    byId("episodeHeader").textContent = "未找到可播集数";
    resetPlayerHelper(true, "当前默认源暂无该片（可能尚未入库），可尝试右上角或「全部片源」切换其他线路。");
  }

  function openHotCardAndResolve(cardData) {
    resolveAndPlayTitle(cardData.title, cardData.year, state.sourceKey, cardData.cover);
  }

  function extractEpisodes(item) {
    var groups = String(item.vod_play_url || "").split("$$$");
    var chosen = groups[0] || "";
    for (var i = 0; i < groups.length; i++) {
      if (groups[i].indexOf(".m3u8") !== -1 || groups[i].indexOf("/m3u8?url=") !== -1) {
        chosen = groups[i];
        break;
      }
    }
    var eps = [];
    chosen.split("#").forEach(function (part) {
      var seg = part.trim();
      if (!seg) return;
      var dollar = seg.indexOf("$");
      if (dollar === -1) {
        if (/^https?:\\/\\//i.test(seg)) eps.push({ name: "正片", url: seg });
      } else {
        var name = seg.slice(0, dollar).trim() || "正片";
        var url = seg.slice(dollar + 1).trim();
        if (/^https?:\\/\\//i.test(url)) eps.push({ name: name, url: url });
      }
    });
    return eps;
  }

  function ensureHlsJs() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (state.hlsLoadPromise) return state.hlsLoadPromise;
    state.hlsLoadPromise = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = "https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js";
      s.onload = function () { resolve(window.Hls); };
      s.onerror = function () { reject(new Error("hls.js 加载失败")); };
      document.head.appendChild(s);
    });
    return state.hlsLoadPromise;
  }

  function resetPlayerHelper(isWarn, text) {
    var helper = byId("playerHelper");
    helper.className = isWarn ? "player-helper warn" : "player-helper";
    byId("playerHintText").textContent = text;
  }

  async function playStreamUrl(url, titleLabel) {
    state.currentStreamUrl = url;
    var video = byId("videoEl");
    byId("openIinaStreamBtn").href = "iina://weblink?url=" + encodeURIComponent(url);

    if (state.hlsInstance) {
      try { state.hlsInstance.destroy(); } catch (e) {}
      state.hlsInstance = null;
    }
    video.pause();
    video.removeAttribute("src");
    video.load();

    if (titleLabel) {
      byId("modalTitle").textContent = titleLabel;
    }

    var nativeHls = video.canPlayType("application/vnd.apple.mpegurl");
    if (nativeHls === "probably" || nativeHls === "maybe") {
      resetPlayerHelper(
        false,
        IS_MOBILE
          ? "iPhone / iPad 直接点击即可播放，支持全屏、画中画与隔空投送 AirPlay。"
          : "Safari 原生 HLS 播放中（已自动跳过贴片广告，支持右上角隔空投送 AirPlay）。"
      );
      video.src = url;
      video.play().catch(function () {});
      return;
    }

    resetPlayerHelper(false, "正在通过 hls.js 加载视频流（如遇 Chrome 跨域拦截，建议换 Safari 或点右侧 IINA 打开）。");
    try {
      var HlsLib = await ensureHlsJs();
      if (!HlsLib || !HlsLib.isSupported()) {
        resetPlayerHelper(true, "当前浏览器不支持 MSE HLS，请点击右侧「用 IINA 打开」或改用 Safari。");
        return;
      }
      var hls = new HlsLib({ enableWorker: true, lowLatencyMode: false });
      state.hlsInstance = hls;
      hls.loadSource(url);
      hls.attachMedia(video);
      hls.on(HlsLib.Events.MANIFEST_PARSED, function () {
        video.play().catch(function () {});
      });
      hls.on(HlsLib.Events.ERROR, function (_ev, data) {
        if (data && data.fatal) {
          resetPlayerHelper(
            true,
            "该片源 CDN 拒绝 Chrome 跨域读取；请直接改用 Mac 自带 Safari 播放，或点击右侧「用 IINA 打开」。"
          );
        }
      });
    } catch (err) {
      resetPlayerHelper(true, "加载播放器失败（" + err.message + "），请改用 Safari 或点击右侧「用 IINA 打开」。");
    }
  }

  function renderEpisodeGrid() {
    var grid = byId("episodeGrid");
    grid.innerHTML = "";
    state.currentEpisodes.forEach(function (ep, idx) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ep-btn" + (idx === state.currentEpisodeIdx ? " active" : "");
      btn.textContent = ep.name;
      btn.addEventListener("click", function () {
        selectEpisode(idx);
      });
      grid.appendChild(btn);
    });
  }

  function selectEpisode(idx) {
    if (!state.currentEpisodes.length) return;
    var safeIdx = Math.max(0, Math.min(idx, state.currentEpisodes.length - 1));
    state.currentEpisodeIdx = safeIdx;
    var ep = state.currentEpisodes[safeIdx];
    renderEpisodeGrid();
    if (state.currentVodItem) {
      saveHistoryItem(state.currentVodItem, ep.name, safeIdx);
      playStreamUrl(ep.url, state.currentVodItem.vod_name + " · " + ep.name);
    } else {
      playStreamUrl(ep.url, ep.name);
    }
  }

  function openVodModal(item, startIdx, preserveVersions) {
    state.currentVodItem = item;
    state.currentSearchTitle = item.vod_name || "";
    if (!preserveVersions) {
      state.currentVersions = [];
    }
    renderVersionGrid();
    if (byId("modalSourceSelect")) {
      byId("modalSourceSelect").style.display = "";
    }
    state.currentEpisodes = extractEpisodes(item);
    byId("episodeHeader").textContent = "选集（共 " + state.currentEpisodes.length + " 集）";
    var rawDesc = String(item.vod_content || item.vod_blurb || "").replace(/<[^>]+>/g, " ").trim();
    byId("vodDesc").textContent = rawDesc || "暂无简介";
    byId("playerModal").classList.add("open");

    if (!state.currentEpisodes.length) {
      byId("modalTitle").textContent = item.vod_name || "未找到 M3U8 播放地址";
      byId("episodeGrid").innerHTML = "";
      resetPlayerHelper(true, "当前片源未包含可直连的 .m3u8 地址，可关闭后切换右上角备用源搜索。");
      return;
    }
    selectEpisode(startIdx || 0);
  }

  function closeModal() {
    byId("playerModal").classList.remove("open");
    var video = byId("videoEl");
    if (state.hlsInstance) {
      try { state.hlsInstance.destroy(); } catch (e) {}
      state.hlsInstance = null;
    }
    video.pause();
    video.removeAttribute("src");
    video.load();
  }

  function parseM3uToChannels(m3uText) {
    var lines = String(m3uText || "").replace(/\\r\\n/g, "\\n").split("\\n");
    var map = {};
    var order = [];
    var pending = null;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line || line.indexOf("#EXTM3U") === 0) continue;
      if (line.indexOf("#EXTINF:") === 0) {
        var gm = /group-title="([^"]*)"/i.exec(line);
        var comma = line.lastIndexOf(",");
        var title = comma >= 0 ? line.slice(comma + 1).trim() : "频道";
        pending = { group: (gm && gm[1]) || "其他", title: title };
        continue;
      }
      if (line.charAt(0) === "#") continue;
      if (/^https?:\\/\\//i.test(line) && pending) {
        var key = pending.group + "::" + pending.title;
        if (!map[key]) {
          map[key] = { group: pending.group, title: pending.title, urls: [] };
          order.push(map[key]);
        }
        map[key].urls.push(line);
        pending = null;
      }
    }
    return order;
  }

  async function loadLiveChannels() {
    var status = byId("liveStatus");
    var iptvUrl = BASE + "/iptv/iplaytv.m3u";
    byId("openIinaAllBtn").href = "iina://weblink?url=" + encodeURIComponent(iptvUrl);

    if (state.liveChannels.length) {
      renderLiveUi();
      return;
    }
    status.textContent = "正在加载 IPv4 电视直播列表...";
    try {
      var resp = await fetch(iptvUrl);
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      var text = await resp.text();
      state.liveChannels = parseM3uToChannels(text);
      status.textContent = state.liveChannels.length ? "" : "直播列表为空";
      renderLiveUi();
    } catch (err) {
      status.textContent = "加载直播列表失败：" + err.message;
    }
  }

  function renderLiveUi() {
    var groups = [];
    state.liveChannels.forEach(function (ch) {
      if (groups.indexOf(ch.group) === -1) groups.push(ch.group);
    });
    if (groups.length && groups.indexOf(state.liveGroup) === -1) {
      state.liveGroup = groups[0];
    }

    var pills = byId("livePills");
    pills.innerHTML = "";
    groups.forEach(function (g) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pill" + (g === state.liveGroup ? " active" : "");
      btn.textContent = g;
      btn.addEventListener("click", function () {
        state.liveGroup = g;
        renderLiveUi();
      });
      pills.appendChild(btn);
    });

    var grid = byId("liveGrid");
    grid.innerHTML = "";
    state.liveChannels
      .filter(function (ch) { return ch.group === state.liveGroup; })
      .forEach(function (ch) {
        var card = document.createElement("div");
        card.className = "live-card";
        var top = document.createElement("div");
        top.className = "live-card-top";
        top.innerHTML =
          '<div class="live-name">' + escapeHtml(ch.title) + '</div>' +
          '<span class="live-tag">' + ch.urls.length + ' 条线路</span>';
        var linesDiv = document.createElement("div");
        linesDiv.className = "live-lines";

        ch.urls.forEach(function (u, idx) {
          var playBtn = document.createElement("button");
          playBtn.type = "button";
          playBtn.className = "line-btn";
          playBtn.textContent = "播放线路 " + (idx + 1);
          playBtn.addEventListener("click", function () {
            state.currentVodItem = null;
            state.currentSearchTitle = "";
            state.currentVersions = [];
            renderVersionGrid();
            if (byId("modalSourceSelect")) byId("modalSourceSelect").style.display = "none";
            state.currentEpisodes = [{ name: ch.title + "（线路 " + (idx + 1) + "）", url: u }];
            state.currentEpisodeIdx = 0;
            byId("episodeHeader").textContent = "备用线路";
            byId("vodDesc").textContent = "直播地址：" + u;
            renderEpisodeGrid();
            byId("playerModal").classList.add("open");
            playStreamUrl(u, ch.title + " · 线路 " + (idx + 1));
          });
          linesDiv.appendChild(playBtn);
        });

        if (!IS_MOBILE) {
          var iinaLink = document.createElement("a");
          iinaLink.className = "line-btn";
          iinaLink.href = "iina://weblink?url=" + encodeURIComponent(ch.urls[0]);
          iinaLink.textContent = "IINA";
          linesDiv.appendChild(iinaLink);
        }

        card.appendChild(top);
        card.appendChild(linesDiv);
        grid.appendChild(card);
      });
  }

  function switchTab(mode) {
    state.mode = mode;
    byId("tabVod").classList.toggle("active", mode === "vod");
    byId("tabLive").classList.toggle("active", mode === "live");
    byId("vodView").classList.toggle("hidden", mode !== "vod");
    byId("liveView").classList.toggle("hidden", mode !== "live");
    byId("searchBox").classList.toggle("hidden", mode !== "vod");
    byId("sourceSelect").classList.toggle("hidden", mode !== "vod");
    if (mode === "live") loadLiveChannels();
  }

  byId("tabVod").addEventListener("click", function () { switchTab("vod"); });
  byId("tabLive").addEventListener("click", function () { switchTab("live"); });

  function bindPillGroup(containerId, attrName, stateKey, onChange) {
    var box = byId(containerId);
    if (!box) return;
    box.addEventListener("click", function (e) {
      var btn = e.target.closest("button[" + attrName + "]");
      if (!btn) return;
      var val = btn.getAttribute(attrName);
      var all = box.querySelectorAll("button[" + attrName + "]");
      for (var i = 0; i < all.length; i++) {
        all[i].classList.toggle("active", all[i] === btn);
      }
      state[stateKey] = val;
      state.pg = 1;
      if (onChange) onChange(val);
      loadVodGrid();
    });
  }

  bindPillGroup("discoverTabs", "data-kind", "discoverKind", function (kind) {
    state.wd = "";
    byId("searchInput").value = "";
    if (kind === "library") loadCategories();
  });
  bindPillGroup("kidsSubGroup", "data-kids-sub", "kidsSub");
  bindPillGroup("streamingSubGroup", "data-stream-sub", "streamSub");
  bindPillGroup("regionGroup", "data-region", "region");
  bindPillGroup("yearGroup", "data-year", "year");
  bindPillGroup("sortGroup", "data-sort", "sort");

  if (byId("kidsQuickChips")) {
    byId("kidsQuickChips").addEventListener("click", function (e) {
      var btn = e.target.closest("button[data-quick]");
      if (!btn) return;
      var q = btn.getAttribute("data-quick") || "";
      state.wd = q;
      state.region = "all";
      state.year = "all";
      state.pg = 1;
      byId("searchInput").value = q;
      ["regionGroup", "yearGroup"].forEach(function (gid) {
        var g = byId(gid);
        if (!g) return;
        var pills = g.querySelectorAll("button.mini-pill");
        for (var i = 0; i < pills.length; i++) {
          var v = pills[i].getAttribute("data-region") || pills[i].getAttribute("data-year");
          pills[i].classList.toggle("active", v === "all");
        }
      });
      loadVodGrid();
    });
  }

  byId("sourceSelect").addEventListener("change", function (e) {
    state.sourceKey = e.target.value || "auto";
    state.tid = "";
    state.pg = 1;
    syncSourceSelects();
    if (state.discoverKind === "library") loadCategories();
    loadVodGrid();
  });

  byId("modalSourceSelect").addEventListener("change", function (e) {
    var newKey = e.target.value || "auto";
    if (state.currentSearchTitle) {
      resolveAndPlayTitle(
        state.currentSearchTitle,
        state.currentVodItem && state.currentVodItem.vod_year,
        newKey,
        state.currentVodItem && state.currentVodItem.vod_pic
      );
    }
  });

  function triggerSearch() {
    state.wd = byId("searchInput").value.trim();
    state.pg = 1;
    loadVodGrid();
  }

  byId("searchBtn").addEventListener("click", triggerSearch);
  byId("searchInput").addEventListener("keydown", function (e) {
    if (e.key === "Enter") triggerSearch();
  });
  byId("searchInput").addEventListener("input", function (e) {
    if (!e.target.value && state.wd) {
      state.wd = "";
      state.pg = 1;
      loadVodGrid();
    }
  });

  byId("prevPageBtn").addEventListener("click", function () {
    if (state.pg > 1) { state.pg -= 1; loadVodGrid(); window.scrollTo(0, 0); }
  });
  byId("nextPageBtn").addEventListener("click", function () {
    if (state.pg < state.pageCount) { state.pg += 1; loadVodGrid(); window.scrollTo(0, 0); }
  });
  byId("clearHistoryBtn").addEventListener("click", function () {
    localStorage.removeItem(HISTORY_KEY);
    renderHistory();
  });
  byId("closeModalBtn").addEventListener("click", closeModal);
  byId("playerModal").addEventListener("click", function (e) {
    if (e.target === byId("playerModal")) closeModal();
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && byId("playerModal").classList.contains("open")) {
      closeModal();
    }
  });

  byId("videoEl").addEventListener("ended", function () {
    if (state.currentVodItem && state.currentEpisodeIdx + 1 < state.currentEpisodes.length) {
      selectEpisode(state.currentEpisodeIdx + 1);
    }
  });

  function copyWithFeedback(btn, text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        var old = btn.textContent;
        btn.textContent = "已复制";
        setTimeout(function () { btn.textContent = old; }, 1400);
      }).catch(function () {});
    }
  }

  byId("copyStreamBtn").addEventListener("click", function () {
    if (state.currentStreamUrl) copyWithFeedback(this, state.currentStreamUrl);
  });
  byId("copyIptvUrlBtn").addEventListener("click", function () {
    copyWithFeedback(this, BASE + "/iptv/iplaytv.m3u");
  });

  if (IS_MOBILE) {
    if (byId("openIinaAllBtn")) byId("openIinaAllBtn").classList.add("hidden");
    if (byId("openIinaStreamBtn")) byId("openIinaStreamBtn").classList.add("hidden");
    if (byId("liveToolbarHint")) {
      byId("liveToolbarHint").textContent = "iPhone / iPad 直接点击即可播放，支持全屏、画中画与隔空投送 AirPlay。";
    }
  }

  syncSourceSelects();
  initSources();
  loadVodGrid();
})();
</script>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// MacCMS XML / JSON Filtering, JSON->XML Adapter & M3U8 URL Rewriting
// ---------------------------------------------------------------------------

export function rewriteM3u8LinksInText(text, workerOrigin, token = "") {
  if (!text || typeof text !== "string") return text;
  const basePrefix = buildBasePrefix(workerOrigin, token);
  return text.replace(/https?:\/\/[^\s"'<>\]$#]+?\.m3u8(?:\?[^\s"'<>\]$#]*)?/gi, (match) => {
    if (match.indexOf(`${basePrefix}/m3u8`) === 0 || match.indexOf(`${workerOrigin}/m3u8`) === 0) {
      return match;
    }
    return `${basePrefix}/m3u8?url=${encodeURIComponent(match)}`;
  });
}

function extractXmlTagText(block, tagName) {
  const re = new RegExp(`<${tagName}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tagName}>`, "i");
  const m = re.exec(block);
  return m ? m[1].trim() : "";
}

export function filterMacCmsXml(xmlText, workerOrigin, token = "", options = {}) {
  if (!xmlText || typeof xmlText !== "string") return xmlText;
  const enableAdFilter = options.enableAdFilter !== false;
  const blockedRegex = options.blockedRegex || new RegExp(DEFAULT_BLOCKED_CATEGORY_REGEX, "i");
  const blockedTypeIds = new Set();

  let out = xmlText.replace(/<ty\b([^>]*)>([\s\S]*?)<\/ty>/gi, (full, attrs, inner) => {
    const cleanName = inner.replace(/<!\[CDATA\[|\]\]>/g, "").trim();
    const idMatch = /\bid=["']?([^"'\s>]+)["']?/i.exec(attrs);
    const tid = idMatch ? idMatch[1].trim() : "";
    if (isCategoryBlocked(cleanName, blockedRegex)) {
      if (tid) blockedTypeIds.add(tid);
      return "";
    }
    return full;
  });

  out = out.replace(/<video\b[^>]*>[\s\S]*?<\/video>/gi, (videoBlock) => {
    const tid = extractXmlTagText(videoBlock, "tid");
    const typeName = extractXmlTagText(videoBlock, "type");
    const title = extractXmlTagText(videoBlock, "name");
    if ((tid && blockedTypeIds.has(tid)) || isCategoryBlocked(typeName, blockedRegex) || isCategoryBlocked(title, blockedRegex)) {
      return "";
    }
    if (!enableAdFilter) return videoBlock;
    return videoBlock.replace(/(<dd\b[^>]*>)([\s\S]*?)(<\/dd>)/gi, (_m, open, body, close) => {
      return `${open}${rewriteM3u8LinksInText(body, workerOrigin, token)}${close}`;
    });
  });

  return out;
}

export function filterMacCmsJson(jsonInput, workerOrigin, token = "", options = {}) {
  const enableAdFilter = options.enableAdFilter !== false;
  const blockedRegex = options.blockedRegex || new RegExp(DEFAULT_BLOCKED_CATEGORY_REGEX, "i");
  const data = typeof jsonInput === "string" ? JSON.parse(jsonInput) : Object.assign({}, jsonInput);
  const blockedTypeIds = new Set();

  if (Array.isArray(data.class)) {
    data.class = data.class.filter((cls) => {
      if (!cls) return false;
      const tid = cls.type_id !== undefined ? String(cls.type_id) : "";
      const tname = cls.type_name || "";
      if (isCategoryBlocked(tname, blockedRegex)) {
        if (tid) blockedTypeIds.add(tid);
        return false;
      }
      return true;
    });
  }

  if (Array.isArray(data.list)) {
    data.list = data.list
      .filter((item) => {
        if (!item) return false;
        const tid = item.type_id !== undefined ? String(item.type_id) : "";
        const tname = item.type_name || "";
        const vname = item.vod_name || "";
        if ((tid && blockedTypeIds.has(tid)) || isCategoryBlocked(tname, blockedRegex) || isCategoryBlocked(vname, blockedRegex)) {
          return false;
        }
        return true;
      })
      .map((item) => {
        if (!enableAdFilter || !item.vod_play_url) return item;
        return Object.assign({}, item, {
          vod_play_url: rewriteM3u8LinksInText(String(item.vod_play_url), workerOrigin, token),
        });
      });
  }

  return data;
}

function escapeXmlAttr(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function wrapCdata(str) {
  const safe = String(str || "").replace(/\]\]>/g, "]]]]><![CDATA[>");
  return `<![CDATA[${safe}]]>`;
}

/**
 * Selects the M3U8 play group when `vod_play_from` / `vod_play_url` contain
 * multiple `$$$`-separated player groups, or falls back to the first group.
 */
function pickM3u8PlayGroup(playFrom, playUrl) {
  const urls = String(playUrl || "").split("$$$");
  const froms = String(playFrom || "").split("$$$");
  if (urls.length === 1) {
    return { flag: (froms[0] || "m3u8").trim(), urlText: urls[0] };
  }
  for (let i = 0; i < urls.length; i++) {
    if (/\.m3u8/i.test(urls[i])) {
      return { flag: (froms[i] || "m3u8").trim(), urlText: urls[i] };
    }
  }
  return { flag: (froms[0] || "m3u8").trim(), urlText: urls[0] || "" };
}

/**
 * Converts a filtered MacCMS JSON payload into standard MacCMS v10 `<rss>` XML
 * so Syncnext can seamlessly consume JSON-only upstream sources.
 */
export function jsonToMacCmsXml(data) {
  const obj = typeof data === "string" ? JSON.parse(data) : data || {};
  const page = Number(obj.page || 1);
  const pagecount = Number(obj.pagecount || 1);
  const pagesize = Number(obj.limit || 20);
  const recordcount = Number(obj.total || (Array.isArray(obj.list) ? obj.list.length : 0));

  const classesXml = (Array.isArray(obj.class) ? obj.class : [])
    .map((cls) => `<ty id="${escapeXmlAttr(cls.type_id)}">${escapeXmlAttr(cls.type_name)}</ty>`)
    .join("");

  const videosXml = (Array.isArray(obj.list) ? obj.list : [])
    .map((item) => {
      const picked = pickM3u8PlayGroup(item.vod_play_from, item.vod_play_url);
      const ddBlock = picked.urlText
        ? `<dl><dd flag="${escapeXmlAttr(picked.flag)}">${wrapCdata(picked.urlText)}</dd></dl>`
        : "<dl></dl>";
      return [
        "<video>",
        `<last>${escapeXmlAttr(item.vod_time || "")}</last>`,
        `<id>${escapeXmlAttr(item.vod_id)}</id>`,
        `<tid>${escapeXmlAttr(item.type_id)}</tid>`,
        `<name>${wrapCdata(item.vod_name || "")}</name>`,
        `<type>${escapeXmlAttr(item.type_name || "")}</type>`,
        `<pic>${escapeXmlAttr(item.vod_pic || "")}</pic>`,
        `<lang>${escapeXmlAttr(item.vod_lang || "")}</lang>`,
        `<area>${escapeXmlAttr(item.vod_area || "")}</area>`,
        `<year>${escapeXmlAttr(item.vod_year || "")}</year>`,
        `<state>${escapeXmlAttr(item.vod_state || "0")}</state>`,
        `<note>${wrapCdata(item.vod_remarks || "")}</note>`,
        `<actor>${wrapCdata(item.vod_actor || "")}</actor>`,
        `<director>${wrapCdata(item.vod_director || "")}</director>`,
        ddBlock,
        `<des>${wrapCdata(item.vod_content || item.vod_blurb || "")}</des>`,
        "</video>",
      ].join("");
    })
    .join("");

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<rss version="5.1">',
    `<list page="${escapeXmlAttr(page)}" pagecount="${escapeXmlAttr(pagecount)}" pagesize="${escapeXmlAttr(pagesize)}" recordcount="${escapeXmlAttr(recordcount)}">`,
    videosXml,
    "</list>",
    `<class>${classesXml}</class>`,
    "</rss>",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// M3U8 Discontinuity Ad Stripper
// ---------------------------------------------------------------------------

function getDirPrefix(urlStr) {
  const parsed = parseHttpUrl(urlStr);
  if (!parsed) return "";
  const idx = parsed.pathname.lastIndexOf("/");
  const dir = idx >= 0 ? parsed.pathname.slice(0, idx + 1) : "/";
  const parts = dir.split("/").filter(Boolean);
  return `${parsed.hostname}/${parts.slice(0, 2).join("/")}`;
}

function getHostname(urlStr) {
  const parsed = parseHttpUrl(urlStr);
  return parsed ? parsed.hostname : "";
}

function hasAdKeyword(urlStr) {
  const lower = String(urlStr || "").toLowerCase();
  for (let i = 0; i < AD_URI_KEYWORDS.length; i++) {
    if (lower.indexOf(AD_URI_KEYWORDS[i]) !== -1) return true;
  }
  return false;
}

function resolveTagUriAttribute(line, baseUrl, rewriteAsM3u8Proxy, basePrefix) {
  return line.replace(/URI="([^"]+)"/i, (_m, uri) => {
    const abs = resolveUrl(uri, baseUrl);
    if (rewriteAsM3u8Proxy && /\.m3u8(\?|$)/i.test(abs)) {
      return `URI="${basePrefix}/m3u8?url=${encodeURIComponent(abs)}"`;
    }
    return `URI="${abs}"`;
  });
}

export function cleanM3u8Playlist(playlistText, baseUrl, workerOrigin, token = "", options = {}) {
  if (!playlistText || typeof playlistText !== "string") return playlistText;
  const enableAdFilter = options.enableAdFilter !== false;
  const maxAdSeconds = Number(options.maxBlockSeconds || 45);
  const maxAdSegments = Number(options.maxBlockSegments || 10);
  const basePrefix = buildBasePrefix(workerOrigin, token);

  const rawLines = playlistText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const isMaster = rawLines.some((l) => l.trim().startsWith("#EXT-X-STREAM-INF"));

  if (isMaster) {
    const outMaster = [];
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i].trim();
      if (!line) continue;
      if (line.startsWith("#EXT-X-MEDIA") && /URI="/i.test(line)) {
        outMaster.push(resolveTagUriAttribute(line, baseUrl, true, basePrefix));
      } else if (line.startsWith("#")) {
        outMaster.push(line);
      } else {
        const abs = resolveUrl(line, baseUrl);
        if (enableAdFilter && /\.m3u8(\?|$)/i.test(abs)) {
          outMaster.push(`${basePrefix}/m3u8?url=${encodeURIComponent(abs)}`);
        } else {
          outMaster.push(abs);
        }
      }
    }
    return outMaster.join("\n") + "\n";
  }

  const headerLines = [];
  const blocks = [];
  let currentBlock = { segments: [], duration: 0 };
  let pendingTags = [];
  let pendingExtinf = null;
  let pendingDuration = 0;
  let seenFirstSegmentOrDiscontinuity = false;
  let hasEndlist = false;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].trim();
    if (!line) continue;

    if (line === "#EXT-X-ENDLIST") {
      hasEndlist = true;
      continue;
    }

    if (line === "#EXT-X-DISCONTINUITY") {
      seenFirstSegmentOrDiscontinuity = true;
      if (currentBlock.segments.length > 0) {
        blocks.push(currentBlock);
        currentBlock = { segments: [], duration: 0 };
      }
      continue;
    }

    if (line.startsWith("#EXTINF:")) {
      seenFirstSegmentOrDiscontinuity = true;
      pendingExtinf = line;
      const durMatch = /^#EXTINF:([0-9]+(?:\.[0-9]+)?)/.exec(line);
      pendingDuration = durMatch ? parseFloat(durMatch[1]) : 0;
      continue;
    }

    if (line.startsWith("#EXT-X-KEY") || line.startsWith("#EXT-X-MAP")) {
      const resolvedTag = resolveTagUriAttribute(line, baseUrl, false, basePrefix);
      if (!seenFirstSegmentOrDiscontinuity) {
        headerLines.push(resolvedTag);
      } else {
        pendingTags.push(resolvedTag);
      }
      continue;
    }

    if (line.startsWith("#")) {
      if (!seenFirstSegmentOrDiscontinuity) {
        headerLines.push(line);
      } else {
        pendingTags.push(line);
      }
      continue;
    }

    seenFirstSegmentOrDiscontinuity = true;
    const absUri = resolveUrl(line, baseUrl);
    currentBlock.segments.push({
      tags: pendingTags,
      extinf: pendingExtinf,
      duration: pendingDuration,
      uri: absUri,
    });
    currentBlock.duration += pendingDuration;
    pendingTags = [];
    pendingExtinf = null;
    pendingDuration = 0;
  }

  if (currentBlock.segments.length > 0) {
    blocks.push(currentBlock);
  }

  if (blocks.length === 0) {
    return playlistText;
  }

  const totalDuration = blocks.reduce((acc, b) => acc + b.duration, 0);
  let keptBlocks = blocks;

  if (enableAdFilter && blocks.length > 1) {
    const hostDurations = {};
    const prefixDurations = {};

    for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
      const blk = blocks[bIdx];
      for (let sIdx = 0; sIdx < blk.segments.length; sIdx++) {
        const seg = blk.segments[sIdx];
        const h = getHostname(seg.uri);
        const p = getDirPrefix(seg.uri);
        hostDurations[h] = (hostDurations[h] || 0) + (seg.duration || 1);
        prefixDurations[p] = (prefixDurations[p] || 0) + (seg.duration || 1);
      }
    }

    let dominantHost = "";
    let maxHostDur = -1;
    for (const h of Object.keys(hostDurations)) {
      if (hostDurations[h] > maxHostDur) {
        maxHostDur = hostDurations[h];
        dominantHost = h;
      }
    }

    let dominantPrefix = "";
    let maxPrefixDur = -1;
    for (const p of Object.keys(prefixDurations)) {
      if (prefixDurations[p] > maxPrefixDur) {
        maxPrefixDur = prefixDurations[p];
        dominantPrefix = p;
      }
    }

    const candidateBlocks = [];
    for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
      const blk = blocks[bIdx];
      const segCount = blk.segments.length;
      const firstSeg = blk.segments[0];
      const blkHost = getHostname(firstSeg.uri);
      const blkPrefix = getDirPrefix(firstSeg.uri);
      const keywordMatch = blk.segments.some((s) => hasAdKeyword(s.uri));
      const isShortBlock = blk.duration <= maxAdSeconds && segCount <= maxAdSegments;
      const hostOrPrefixDrift = blkHost !== dominantHost || blkPrefix !== dominantPrefix;

      const prevBlk = bIdx > 0 ? blocks[bIdx - 1] : null;
      const nextBlk = bIdx < blocks.length - 1 ? blocks[bIdx + 1] : null;
      const isShortMidrollSplice =
        blk.duration <= 35 &&
        segCount <= 8 &&
        ((prevBlk && prevBlk.duration >= 60) || (nextBlk && nextBlk.duration >= 60));

      const looksLikeAd =
        keywordMatch || (isShortBlock && (hostOrPrefixDrift || isShortMidrollSplice));

      if (!looksLikeAd) {
        candidateBlocks.push(blk);
      }
    }

    const keptDuration = candidateBlocks.reduce((acc, b) => acc + b.duration, 0);
    if (
      candidateBlocks.length > 0 &&
      (totalDuration === 0 || keptDuration > totalDuration * 0.5)
    ) {
      keptBlocks = candidateBlocks;
    }
  }

  const output = [];
  if (!headerLines.some((l) => l.startsWith("#EXTM3U"))) {
    output.push("#EXTM3U");
  }
  for (let i = 0; i < headerLines.length; i++) {
    output.push(headerLines[i]);
  }

  for (let bIdx = 0; bIdx < keptBlocks.length; bIdx++) {
    if (bIdx > 0) {
      output.push("#EXT-X-DISCONTINUITY");
    }
    const blk = keptBlocks[bIdx];
    for (let sIdx = 0; sIdx < blk.segments.length; sIdx++) {
      const seg = blk.segments[sIdx];
      for (let tIdx = 0; tIdx < seg.tags.length; tIdx++) {
        output.push(seg.tags[tIdx]);
      }
      if (seg.extinf) {
        output.push(seg.extinf);
      }
      output.push(seg.uri);
    }
  }

  if (hasEndlist) {
    output.push("#EXT-X-ENDLIST");
  }
  return output.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Upstream VOD Fetcher with Auto-Failover
// ---------------------------------------------------------------------------

async function fetchWithTimeout(url, options, timeoutMs = 6000) {
  if (typeof AbortController === "undefined") {
    return fetch(url, options);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, Object.assign({}, options, { signal: controller.signal }));
  } finally {
    clearTimeout(timer);
  }
}

async function queryUpstreamVod(source, upstreamParams, wantsXml) {
  const parsedApi = parseHttpUrl(source.api);
  if (!parsedApi || isBlockedHost(parsedApi.hostname)) {
    return { ok: false, error: "Invalid upstream VOD URL" };
  }

  let upstreamBase = source.api.replace(/\/+$/, "").replace(/\/at\/(?:xml|json)$/i, "");
  // Prefer JSON when source prefers json (since jsonToMacCmsXml converts cleanly for Syncnext),
  // unless source is XML-only.
  const requestAsXml = wantsXml && source.format === "xml";
  if (requestAsXml) {
    upstreamBase += "/at/xml";
  }

  const upstreamUrl =
    upstreamParams.length > 0
      ? `${upstreamBase}${upstreamBase.indexOf("?") === -1 ? "?" : "&"}${upstreamParams.join("&")}`
      : upstreamBase;

  const resp = await fetchWithTimeout(
    upstreamUrl,
    {
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
        Accept: "application/json, application/xml, text/xml, */*",
      },
    },
    6000
  );
  if (!resp.ok) {
    return { ok: false, error: `HTTP ${resp.status}` };
  }
  const rawBody = await resp.text();
  const trimmed = rawBody.trim();
  if (!trimmed) {
    return { ok: false, error: "Empty response" };
  }

  if (trimmed.startsWith("<")) {
    if (!/<video\b/i.test(trimmed) && !/<ty\b/i.test(trimmed)) {
      return { ok: false, error: "XML missing video/class nodes" };
    }
    return { ok: true, kind: "xml", body: rawBody };
  }

  try {
    const parsed = JSON.parse(trimmed);
    const hasList = Array.isArray(parsed.list) && parsed.list.length > 0;
    const hasClass = Array.isArray(parsed.class) && parsed.class.length > 0;
    if (!hasList && !hasClass) {
      return { ok: false, error: "JSON has empty list and class" };
    }
    return { ok: true, kind: "json", data: parsed };
  } catch (_err) {
    return { ok: false, error: "Unparseable upstream body" };
  }
}

// ---------------------------------------------------------------------------
// Hot Discovery, Region Normalization & Year/Heat Filtering (/discover/hot)
// ---------------------------------------------------------------------------

const DOUBAN_HOT_CACHE_TTL_MS = 30 * 60 * 1000;
const hotDiscoverCache = new Map();
const REGION_LABELS = {
  cn: "大陆",
  hk_tw: "港澳台",
  jp_kr: "日韩",
  west: "欧美",
  other: "其他",
};
const DISCOVER_NOISE_TYPE_RE = /体育|足球|NBA|CBA|LPL|WCBA|德甲|英超|西甲|意甲|法甲|篮球|明星|短片|解说|预告/i;
const KIDS_UNSAFE_TITLE_RE =
  /瑞克和莫蒂|恶搞之家|南方公园|极恶老大|辛普森|进击的巨人|电锯人|鬼灭|咒术|逆天邪神|斗破|完美世界|吞噬星空|一念永恒|凡人修仙|灵境行者|长生未央|掌中听澜|杀手|谋杀|血腥|恐怖|丧尸|解说/i;

/**
 * Maps upstream area/category strings into one of:
 * `"cn"`, `"hk_tw"`, `"jp_kr"`, `"west"`, `"other"`.
 */
export function normalizeRegionBucket(areaText = "", typeNameText = "") {
  const combined = `${areaText || ""} ${typeNameText || ""}`;
  if (/香港|台湾|港台|港澳台|中国香港|中国台湾|澳门/i.test(combined)) {
    return "hk_tw";
  }
  if (/中国大陆|大陆|内地|国产|中国(?!香港|台湾|澳门)/i.test(combined)) {
    return "cn";
  }
  if (/日本|韩国|日韩|朝鲜/i.test(combined)) {
    return "jp_kr";
  }
  if (/美国|英国|欧美|法国|德国|加拿大|澳大利亚|西班牙|意大利|俄罗斯|荷兰|瑞典|挪威|丹麦|爱尔兰|欧洲|美洲|巴西|墨西哥/i.test(combined)) {
    return "west";
  }
  return "other";
}

export function matchesYearFilter(yearValue, yearFilter = "all") {
  const yf = String(yearFilter || "all").trim().toLowerCase();
  if (!yf || yf === "all") return true;
  const m = /(19\d{2}|20\d{2})/.exec(String(yearValue || ""));
  const numYear = m ? Number(m[1]) : 0;
  if (yf === "earlier") {
    return numYear > 0 && numYear <= 2022;
  }
  const target = Number(yf);
  if (!target) return true;
  return numYear === target;
}

function toTimestampMs(timeStr) {
  if (!timeStr) return 0;
  const normalized = String(timeStr).trim().replace(" ", "T");
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? 0 : ms;
}

function extractRatingNum(item) {
  const d = parseFloat(item && (item.vod_douban_score || item.rating || item.vod_score || 0));
  return Number.isNaN(d) ? 0 : d;
}

/**
 * Ranks MacCMS items by `"hot"` (recent-year boost + hits + score + recency),
 * `"latest"` (update time), or `"rating"` (score + hits).
 */
export function rankHotMacCmsItems(items, sortMode = "hot") {
  const arr = Array.isArray(items) ? items.slice() : [];
  const mode = String(sortMode || "hot").toLowerCase();

  arr.sort((a, b) => {
    const ya = Number((/(19\d{2}|20\d{2})/.exec(String(a.vod_year || a.year || "")) || [0, 0])[1]);
    const yb = Number((/(19\d{2}|20\d{2})/.exec(String(b.vod_year || b.year || "")) || [0, 0])[1]);
    const ha = Number(a.vod_hits || 0);
    const hb = Number(b.vod_hits || 0);
    const ra = extractRatingNum(a);
    const rb = extractRatingNum(b);
    const ta = toTimestampMs(a.vod_time);
    const tb = toTimestampMs(b.vod_time);

    if (mode === "latest") {
      if (tb !== ta) return tb - ta;
      return hb - ha;
    }
    if (mode === "rating") {
      if (rb !== ra) return rb - ra;
      if (yb !== ya) return yb - ya;
      return hb - ha;
    }

    // Default "hot": prioritize recent airing years (2025/2026) combined with hits & score
    const recentA = ya >= 2026 ? 2 : ya >= 2025 ? 1 : 0;
    const recentB = yb >= 2026 ? 2 : yb >= 2025 ? 1 : 0;
    if (recentB !== recentA) return recentB - recentA;
    if (hb !== ha) return hb - ha;
    if (rb !== ra) return rb - ra;
    if (yb !== ya) return yb - ya;
    return tb - ta;
  });

  return arr;
}

/**
 * Normalizes Douban Rexxar (`subject_collection_items`), `search_subjects`
 * (`subjects`), and `new_search_subjects` (`data`) JSON payloads into unified
 * Web Cinema card objects.
 */
export function parseDoubanHotItems(payload, defaultRegionBucket = "other") {
  const obj = typeof payload === "string" ? JSON.parse(payload) : payload || {};
  const list = [];

  if (Array.isArray(obj.subject_collection_items)) {
    for (let i = 0; i < obj.subject_collection_items.length; i++) {
      const it = obj.subject_collection_items[i];
      if (!it || !it.title) continue;
      const subtitle = String(it.card_subtitle || "").trim();
      const yearMatch = /(19\d{2}|20\d{2})/.exec(subtitle);
      const year = it.year ? String(it.year) : yearMatch ? yearMatch[1] : "";
      const detected = normalizeRegionBucket(subtitle, "");
      const region = detected !== "other" ? detected : defaultRegionBucket;
      const rawRating = it.rating && it.rating.value ? Number(it.rating.value) : 0;
      const rating = rawRating > 0 ? rawRating.toFixed(1) : "";
      const cover =
        (it.pic && (it.pic.normal || it.pic.large)) ||
        (it.cover && it.cover.url) ||
        "";

      list.push({
        id: String(it.id || `${i}`),
        title: String(it.title).trim(),
        cover,
        year,
        region,
        regionLabel: REGION_LABELS[region] || "其他",
        rating,
        subtitle,
        remarks: it.episodes_info ? String(it.episodes_info).trim() : "",
        fromDouban: true,
        hotRank: i,
      });
    }
  } else if (Array.isArray(obj.subjects)) {
    for (let i = 0; i < obj.subjects.length; i++) {
      const it = obj.subjects[i];
      if (!it || !it.title) continue;
      const region = defaultRegionBucket;
      const rating = it.rate ? String(it.rate).trim() : "";
      list.push({
        id: String(it.id || `${i}`),
        title: String(it.title).trim(),
        cover: String(it.cover || ""),
        year: "",
        region,
        regionLabel: REGION_LABELS[region] || "其他",
        rating,
        subtitle: it.episodes_info ? String(it.episodes_info).trim() : "",
        remarks: it.episodes_info ? String(it.episodes_info).trim() : "",
        fromDouban: true,
        hotRank: i,
      });
    }
  } else if (Array.isArray(obj.data)) {
    for (let i = 0; i < obj.data.length; i++) {
      const it = obj.data[i];
      if (!it || !it.title) continue;
      const region = defaultRegionBucket;
      const rating = it.rate ? String(it.rate).trim() : "";
      const people = []
        .concat(Array.isArray(it.directors) ? it.directors : [])
        .concat(Array.isArray(it.casts) ? it.casts.slice(0, 3) : [])
        .filter(Boolean);
      list.push({
        id: String(it.id || `${i}`),
        title: String(it.title).trim(),
        cover: String(it.cover || ""),
        year: "",
        region,
        regionLabel: REGION_LABELS[region] || "其他",
        rating,
        subtitle: people.join(" / "),
        remarks: it.episodes_info ? String(it.episodes_info).trim() : "",
        fromDouban: true,
        hotRank: i,
      });
    }
  }

  return list;
}

function getDoubanSpecs(kind, region, sub = "all") {
  if (kind === "kids") {
    if (sub === "phonics") {
      return [];
    }
    if (sub === "cn") {
      return [
        {
          url: "https://movie.douban.com/j/new_search_subjects?sort=U&range=0,10&tags=%E5%8A%A8%E7%94%BB,%E5%84%BF%E7%AB%A5&countries=%E4%B8%AD%E5%9B%BD%E5%A4%A7%E9%99%86&start=0",
          defRegion: "cn",
        },
      ];
    }
    if (sub === "en") {
      return [
        {
          url: "https://movie.douban.com/j/new_search_subjects?sort=U&range=0,10&tags=%E5%8A%A8%E7%94%BB,%E5%84%BF%E7%AB%A5&countries=%E7%BE%8E%E5%9B%BD&start=0",
          defRegion: "west",
        },
        {
          url: "https://movie.douban.com/j/new_search_subjects?sort=U&range=0,10&tags=%E5%8A%A8%E7%94%BB,%E5%84%BF%E7%AB%A5&countries=%E8%8B%B1%E5%9B%BD&start=0",
          defRegion: "west",
        },
        {
          url: "https://movie.douban.com/j/new_search_subjects?sort=U&range=0,10&tags=%E5%8A%A8%E7%94%BB,%E5%84%BF%E7%AB%A5&countries=%E6%BE%B3%E5%A4%A7%E5%88%A9%E4%BA%9A&start=0",
          defRegion: "west",
        },
      ];
    }
    if (sub === "disney") {
      return [
        {
          url: "https://movie.douban.com/j/new_search_subjects?sort=U&range=0,10&tags=%E7%9A%AE%E5%85%8B%E6%96%AF&start=0",
          defRegion: "west",
        },
        {
          url: "https://movie.douban.com/j/new_search_subjects?sort=U&range=0,10&tags=%E8%BF%AA%E5%A3%AB%E5%B0%BC&start=0",
          defRegion: "west",
        },
      ];
    }
    return [
      {
        url: "https://movie.douban.com/j/new_search_subjects?sort=U&range=0,10&tags=%E5%8A%A8%E7%94%BB,%E5%84%BF%E7%AB%A5&start=0",
        defRegion: "other",
      },
    ];
  }

  if (kind === "streaming") {
    if (sub === "netflix") {
      return [
        {
          url: "https://movie.douban.com/j/new_search_subjects?sort=T&range=0,10&tags=Netflix&start=0",
          defRegion: "west",
        },
      ];
    }
    if (sub === "disney") {
      return [
        {
          url: "https://movie.douban.com/j/new_search_subjects?sort=T&range=0,10&tags=Disney%2B&start=0",
          defRegion: "west",
        },
        {
          url: "https://movie.douban.com/j/new_search_subjects?sort=T&range=0,10&tags=%E8%BF%AA%E5%A3%AB%E5%B0%BC&start=0",
          defRegion: "west",
        },
      ];
    }
    if (sub === "hbo") {
      return [
        {
          url: "https://movie.douban.com/j/new_search_subjects?sort=T&range=0,10&tags=HBO&start=0",
          defRegion: "west",
        },
      ];
    }
    if (sub === "appletv") {
      return [
        {
          url: "https://movie.douban.com/j/new_search_subjects?sort=T&range=0,10&tags=Apple%20TV%2B&start=0",
          defRegion: "west",
        },
      ];
    }
    if (sub === "other_stream") {
      return [
        {
          url: "https://movie.douban.com/j/new_search_subjects?sort=T&range=0,10&tags=Amazon&start=0",
          defRegion: "west",
        },
        {
          url: "https://movie.douban.com/j/new_search_subjects?sort=T&range=0,10&tags=BBC&start=0",
          defRegion: "west",
        },
      ];
    }
    return [
      {
        url: "https://m.douban.com/rexxar/api/v2/subject_collection/tv_american/items?start=0&count=40",
        defRegion: "west",
      },
      {
        url: "https://movie.douban.com/j/new_search_subjects?sort=T&range=0,10&tags=Netflix&start=0",
        defRegion: "west",
      },
      {
        url: "https://movie.douban.com/j/new_search_subjects?sort=T&range=0,10&tags=Disney%2B&start=0",
        defRegion: "west",
      },
    ];
  }

  if (kind === "movie") {
    if (region === "cn") {
      return [{ url: "https://movie.douban.com/j/search_subjects?type=movie&tag=%E5%8D%8E%E8%AF%AD&sort=recommend&page_limit=50&page_start=0", defRegion: "cn" }];
    }
    if (region === "hk_tw") {
      return [{ url: "https://movie.douban.com/j/search_subjects?type=movie&tag=%E5%8D%8E%E8%AF%AD&sort=recommend&page_limit=50&page_start=0", defRegion: "other" }];
    }
    if (region === "jp_kr") {
      return [
        { url: "https://movie.douban.com/j/search_subjects?type=movie&tag=%E9%9F%A9%E5%9B%BD&sort=recommend&page_limit=30&page_start=0", defRegion: "jp_kr" },
        { url: "https://movie.douban.com/j/search_subjects?type=movie&tag=%E6%97%A5%E6%9C%AC&sort=recommend&page_limit=30&page_start=0", defRegion: "jp_kr" },
      ];
    }
    if (region === "west") {
      return [{ url: "https://movie.douban.com/j/search_subjects?type=movie&tag=%E6%AC%A7%E7%BE%8E&sort=recommend&page_limit=50&page_start=0", defRegion: "west" }];
    }
    return [{ url: "https://m.douban.com/rexxar/api/v2/subject_collection/movie_hot_gaia/items?start=0&count=50", defRegion: "other" }];
  }

  if (kind === "variety") {
    return [{ url: "https://m.douban.com/rexxar/api/v2/subject_collection/tv_variety_show/items?start=0&count=50", defRegion: "other" }];
  }

  if (kind === "anime") {
    return [{ url: "https://m.douban.com/rexxar/api/v2/subject_collection/tv_animation/items?start=0&count=50", defRegion: "other" }];
  }

  // Default kind === "tv"
  if (region === "cn") {
    return [{ url: "https://m.douban.com/rexxar/api/v2/subject_collection/tv_domestic/items?start=0&count=50", defRegion: "cn" }];
  }
  if (region === "hk_tw") {
    return [
      { url: "https://movie.douban.com/j/search_subjects?type=tv&tag=%E6%B8%AF%E5%89%A7&sort=recommend&page_limit=30&page_start=0", defRegion: "hk_tw" },
      { url: "https://movie.douban.com/j/search_subjects?type=tv&tag=%E5%8F%B0%E5%89%A7&sort=recommend&page_limit=30&page_start=0", defRegion: "hk_tw" },
    ];
  }
  if (region === "jp_kr") {
    return [
      { url: "https://movie.douban.com/j/search_subjects?type=tv&tag=%E9%9F%A9%E5%89%A7&sort=recommend&page_limit=30&page_start=0", defRegion: "jp_kr" },
      { url: "https://movie.douban.com/j/search_subjects?type=tv&tag=%E6%97%A5%E5%89%A7&sort=recommend&page_limit=30&page_start=0", defRegion: "jp_kr" },
    ];
  }
  if (region === "west") {
    return [{ url: "https://m.douban.com/rexxar/api/v2/subject_collection/tv_american/items?start=0&count=50", defRegion: "west" }];
  }
  return [{ url: "https://m.douban.com/rexxar/api/v2/subject_collection/tv_hot/items?start=0&count=50", defRegion: "other" }];
}

async function fetchDoubanHotPool(kind, region, sub = "all") {
  const cacheKey = `${kind}:${region}:${sub}`;
  const now = Date.now();
  const hit = hotDiscoverCache.get(cacheKey);
  if (hit && now < hit.expiresAt) {
    return hit.items;
  }

  const specs = getDoubanSpecs(kind, region, sub);
  if (!specs.length) {
    return [];
  }
  const merged = [];
  const seenTitles = new Set();

  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    const referer =
      spec.url.indexOf("m.douban.com") !== -1
        ? "https://m.douban.com/tv/"
        : spec.url.indexOf("new_search_subjects") !== -1
        ? "https://movie.douban.com/tag/"
        : "https://movie.douban.com/tv/";
    const resp = await fetchWithTimeout(
      spec.url,
      {
        redirect: "follow",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
          Referer: referer,
          Accept: "application/json, text/plain, */*",
        },
      },
      5000
    );
    if (!resp.ok) continue;
    const data = await resp.json();
    const parsed = parseDoubanHotItems(data, spec.defRegion);
    for (let j = 0; j < parsed.length; j++) {
      const item = parsed[j];
      const normTitle = item.title.toLowerCase();
      if (seenTitles.has(normTitle)) continue;
      seenTitles.add(normTitle);
      item.hotRank = merged.length;
      merged.push(item);
    }
  }

  if (merged.length > 0) {
    hotDiscoverCache.set(cacheKey, { expiresAt: now + DOUBAN_HOT_CACHE_TTL_MS, items: merged });
  }
  return merged;
}

function matchMacCmsClassForDiscover(typeName, kind, region, sub = "all") {
  const t = String(typeName || "");
  if (!t || DISCOVER_NOISE_TYPE_RE.test(t)) return false;

  if (kind === "kids") {
    if (sub === "phonics") return /儿童|儿歌|少儿|早教|幼教|有声动漫/i.test(t);
    return /儿童|儿歌|少儿|早教|幼教/i.test(t);
  }
  if (kind === "streaming") {
    if (sub === "netflix") return /netflix|奈飞/i.test(t);
    return /netflix|奈飞|欧美剧|海外剧|欧美动漫/i.test(t);
  }
  if (kind === "movie") {
    return /电影|动作|喜剧|爱情|科幻|恐怖|剧情|战争|惊悚|家庭|古装|历史|悬疑|犯罪|灾难|记录片|纪录片|动画片/.test(t);
  }
  if (kind === "variety") {
    if (!/综艺/.test(t)) return false;
  } else if (kind === "anime") {
    if (!/动漫|动画/.test(t)) return false;
  } else {
    // tv
    if (!/剧|连续剧/.test(t)) return false;
  }

  if (region === "cn") return !/香港|台湾|港台|日本|韩国|日韩|欧美|海外|泰国/.test(t);
  if (region === "hk_tw") return /香港|台湾|港台|连续剧/.test(t);
  if (region === "jp_kr") return /日|韩|连续剧/.test(t);
  if (region === "west") return /欧美|海外|连续剧/.test(t);
  return true;
}

function pickDiscoverCandidateSources(sources, kind, sub) {
  const list = Array.isArray(sources) ? sources.slice() : [];
  if (kind !== "kids" && kind !== "streaming") return list;

  const scoreSource = (s) => {
    const api = String((s && s.api) || "").toLowerCase();
    if (api.indexOf("wujinapi") !== -1) return 0;
    if (kind === "kids" && (api.indexOf("moduapi") !== -1 || api.indexOf("ffzyapi") !== -1)) return 1;
    if (kind === "streaming" && (api.indexOf("ffzyapi") !== -1 || api.indexOf("rycjapi") !== -1)) return 1;
    if (sub === "phonics" || sub === "netflix") return 3;
    return 2;
  };
  list.sort((a, b) => scoreSource(a) - scoreSource(b));
  return list;
}

function selectTargetTypeIds(classes, kind, region, sub) {
  let ids = classes
    .filter((c) => matchMacCmsClassForDiscover(c.type_name, kind, region, sub))
    .map((c) => String(c.type_id));
  if (ids.length > 0) return { ids, matchedSub: sub };

  if (kind === "streaming" && sub === "netflix") {
    ids = classes
      .filter((c) => matchMacCmsClassForDiscover(c.type_name, "streaming", region, "all"))
      .map((c) => String(c.type_id));
    if (ids.length > 0) return { ids, matchedSub: "all" };
  }
  return { ids: [], matchedSub: sub };
}

const KIDS_SAFE_KEYWORDS = {
  cn: ["熊出没", "喜羊羊", "超级飞侠", "猪猪侠", "大耳朵图图", "哪吒"],
  en: ["布鲁伊", "小猪佩奇", "海底小纵队", "小羊肖恩", "帕丁顿熊", "汪汪队"],
  disney: ["冰雪奇缘", "疯狂动物城", "寻梦环游记", "玩具总动员", "头脑特工队", "海底总动员"],
  phonics: ["English Singsing", "Dave and Ava", "海底小纵队", "布鲁伊", "小猪佩奇"],
  all: ["布鲁伊", "小猪佩奇", "熊出没", "汪汪队", "冰雪奇缘", "疯狂动物城"],
};

async function fetchKidsKeywordSafeFallback(sources, workerOrigin, token, env, sub, sort) {
  const blockedRegex = buildBlockedRegex(env);
  const adFilterEnabled = String(env.ENABLE_AD_FILTER || "true").toLowerCase() !== "false";
  const orderedCandidates = pickDiscoverCandidateSources(sources, "kids", sub).slice(0, 2);
  if (!orderedCandidates.length) return [];

  const keywords = (KIDS_SAFE_KEYWORDS[sub] || KIDS_SAFE_KEYWORDS.all).slice(0, 4);

  for (let cIdx = 0; cIdx < orderedCandidates.length; cIdx++) {
    const candidate = orderedCandidates[cIdx];
    const responses = await Promise.all(
      keywords.map((kw) =>
        queryUpstreamVod(candidate, ["ac=detail", "pg=1", `wd=${encodeURIComponent(kw)}`], false).catch(() => null)
      )
    );
    const collected = [];
    const seenNames = new Set();
    for (let rIdx = 0; rIdx < responses.length; rIdx++) {
      const res = responses[rIdx];
      if (!res || !res.ok || res.kind !== "json") continue;
      const cleaned = filterMacCmsJson(res.data, workerOrigin, token, {
        enableAdFilter: adFilterEnabled,
        blockedRegex,
      });
      for (const item of cleaned.list || []) {
        if (DISCOVER_NOISE_TYPE_RE.test(item.type_name || "")) continue;
        if (KIDS_UNSAFE_TITLE_RE.test(item.vod_name || "")) continue;
        const key = String(item.vod_name || "").trim().toLowerCase();
        if (!key || seenNames.has(key)) continue;
        seenNames.add(key);
        const itemRegion = normalizeRegionBucket(item.vod_area, item.type_name);
        collected.push(
          Object.assign({}, item, {
            id: String(item.vod_id),
            title: item.vod_name,
            cover: item.vod_pic || "",
            year: item.vod_year || "",
            region: itemRegion,
            regionLabel: REGION_LABELS[itemRegion] || (item.type_name || "少儿"),
            rating: extractRatingNum(item) > 0 ? extractRatingNum(item).toFixed(1) : "",
            remarks: item.vod_remarks || "",
            fromDouban: false,
          })
        );
      }
    }
    if (collected.length > 0) {
      return rankHotMacCmsItems(collected, sort);
    }
  }
  return [];
}

async function fetchMacCmsHotFallback(sources, workerOrigin, token, env, kind, region, year, sort, pg, sub = "all") {
  const blockedRegex = buildBlockedRegex(env);
  const adFilterEnabled = String(env.ENABLE_AD_FILTER || "true").toLowerCase() !== "false";
  const orderedCandidates = pickDiscoverCandidateSources(sources, kind, sub).slice(0, 3);
  if (!orderedCandidates.length) return [];

  const applyRegionCheck = kind !== "kids" && kind !== "streaming" && region !== "all";

  for (let cIdx = 0; cIdx < orderedCandidates.length; cIdx++) {
    const candidate = orderedCandidates[cIdx];
    let targetTypeIds = [];
    let effectiveSub = sub;

    const listRes = await queryUpstreamVod(candidate, ["ac=list", "pg=1"], false);
    if (listRes.ok && listRes.kind === "json" && Array.isArray(listRes.data.class)) {
      const filteredList = filterMacCmsJson(listRes.data, workerOrigin, token, {
        enableAdFilter: false,
        blockedRegex,
      });
      const sel = selectTargetTypeIds(filteredList.class || [], kind, region, sub);
      targetTypeIds = sel.ids;
      effectiveSub = sel.matchedSub;
    }

    // Never scan general mixed/donghua pages for kids when candidate lacks a native kids category
    if (kind === "kids" && targetTypeIds.length === 0) {
      continue;
    }

    const collected = [];
    const seenNames = new Set();
    const tidTargets = targetTypeIds.length > 0 ? targetTypeIds.slice(0, 2) : [""];
    const startPg = targetTypeIds.length > 0 ? pg : Math.max(1, (pg - 1) * 2 + 1);
    const pagesPerTid = targetTypeIds.length > 1 ? 1 : 2;

    for (let tIdx = 0; tIdx < tidTargets.length; tIdx++) {
      const tid = tidTargets[tIdx];
      const typeParam = tid ? [`t=${encodeURIComponent(tid)}`] : [];
      for (let p = startPg; p < startPg + pagesPerTid; p++) {
        const res = await queryUpstreamVod(candidate, ["ac=detail", `pg=${p}`].concat(typeParam), false);
        if (!res.ok || res.kind !== "json") break;
        const cleaned = filterMacCmsJson(res.data, workerOrigin, token, {
          enableAdFilter: adFilterEnabled,
          blockedRegex,
        });
        for (const item of cleaned.list || []) {
          if (DISCOVER_NOISE_TYPE_RE.test(item.type_name || "")) continue;
          if (kind === "kids" && KIDS_UNSAFE_TITLE_RE.test(item.vod_name || "")) continue;
          if (!matchMacCmsClassForDiscover(item.type_name, kind, "all", effectiveSub)) continue;
          const itemRegion = normalizeRegionBucket(item.vod_area, item.type_name);
          if (applyRegionCheck && itemRegion !== region) continue;
          if (!matchesYearFilter(item.vod_year, year)) continue;
          const key = String(item.vod_name || "").trim().toLowerCase();
          if (!key || seenNames.has(key)) continue;
          seenNames.add(key);
          collected.push(
            Object.assign({}, item, {
              id: String(item.vod_id),
              title: item.vod_name,
              cover: item.vod_pic || "",
              year: item.vod_year || "",
              region: itemRegion,
              regionLabel: REGION_LABELS[itemRegion] || (item.type_name || "海外"),
              rating: extractRatingNum(item) > 0 ? extractRatingNum(item).toFixed(1) : "",
              remarks: item.vod_remarks || "",
              fromDouban: false,
            })
          );
        }
      }
    }

    if (collected.length > 0) {
      return rankHotMacCmsItems(collected, sort);
    }
  }

  if (kind === "kids") {
    return fetchKidsKeywordSafeFallback(sources, workerOrigin, token, env, sub, sort);
  }

  return [];
}

// ---------------------------------------------------------------------------
// HTTP Response & Cloudflare Worker Entrypoint
// ---------------------------------------------------------------------------

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: Object.assign(
      {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
      },
      extraHeaders
    ),
  });
}

function textResponse(body, contentType, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: Object.assign(
      {
        "Content-Type": contentType,
        "Access-Control-Allow-Origin": "*",
      },
      extraHeaders
    ),
  });
}

export default {
  async fetch(request, env = {}) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-Access-Token",
        },
      });
    }

    const parsedReq = parseHttpUrl(request.url);
    if (!parsedReq) {
      return jsonResponse({ error: "Invalid request URL" }, 400);
    }

    const workerOrigin = parsedReq.origin;
    const { pathToken, routePath } = extractPathToken(parsedReq.pathname);
    const query = getQueryParams(parsedReq.search);
    const expectedToken = env.ACCESS_TOKEN ? String(env.ACCESS_TOKEN).trim() : "";
    const providedToken =
      pathToken || query.token || request.headers.get("X-Access-Token") || "";

    const sources = await loadVodSources(env);
    const adFilterEnabled = String(env.ENABLE_AD_FILTER || "true").toLowerCase() !== "false";

    if (routePath === "/" || routePath === "/health") {
      return jsonResponse({
        service: "appletv-cn-gateway",
        status: "ok",
        authRequired: Boolean(expectedToken),
        adFilterEnabled,
        sourceCount: sources.length,
        sourcesMode: env.VOD_SOURCES_URL ? "remote-auto-healing" : "static",
        endpoints: [
          "/health",
          "/web",
          "/img?url=<encoded>",
          "/discover/hot",
          "/syncnext/sources.json",
          "/forward/widgets.fwd",
          "/forward/vod-widget.js",
          "/vod/auto/api.php/provide/vod/at/xml",
          "/vod/<sourceKey>/api.php/provide/vod/at/xml",
          "/m3u8?url=<encoded>",
          "/iptv/iplaytv.m3u",
        ],
      });
    }

    if (expectedToken && providedToken !== expectedToken) {
      return jsonResponse({ error: "Unauthorized: invalid or missing token" }, 401);
    }

    const activeToken = expectedToken ? providedToken : "";
    const basePrefix = buildBasePrefix(workerOrigin, activeToken);

    if (routePath === "/img") {
      const targetUrl = query.url;
      const parsedImg = parseHttpUrl(targetUrl);
      if (!parsedImg || isBlockedHost(parsedImg.hostname)) {
        return jsonResponse({ error: "Invalid or blocked image URL" }, 400);
      }
      if (!isAllowedImageHost(parsedImg.hostname)) {
        return jsonResponse({ error: "Forbidden image host" }, 403);
      }
      try {
        const upstream = await fetchWithTimeout(
          parsedImg.href,
          {
            redirect: "follow",
            cf: { cacheEverything: true, cacheTtl: 86400 },
            headers: {
              "User-Agent":
                "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
              Referer: "https://movie.douban.com/",
              Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
            },
          },
          8000
        );
        const contentType = (upstream.headers.get("Content-Type") || "").toLowerCase();
        if (!upstream.ok || !contentType.startsWith("image/")) {
          return jsonResponse(
            { error: "Upstream image unavailable", status: upstream.status },
            502
          );
        }
        return new Response(upstream.body, {
          status: 200,
          headers: {
            "Content-Type": upstream.headers.get("Content-Type") || "image/jpeg",
            "Cache-Control": "public, max-age=86400, immutable",
            "Access-Control-Allow-Origin": "*",
            "X-Content-Type-Options": "nosniff",
          },
        });
      } catch (_err) {
        return jsonResponse({ error: "Upstream image fetch failed" }, 502);
      }
    }

    if (routePath === "/discover/hot") {
      const allowedKinds = ["tv", "movie", "variety", "anime", "kids", "streaming"];
      const kind = allowedKinds.includes(query.kind) ? query.kind : "tv";
      const region = ["all", "cn", "hk_tw", "jp_kr", "west"].includes(query.region) ? query.region : "all";
      const sub = String(query.sub || "all").trim().toLowerCase() || "all";
      const year = query.year || "all";
      const sort = ["hot", "latest", "rating"].includes(query.sort) ? query.sort : "hot";
      const pg = Math.max(1, Number(query.pg || 1));
      const pageSize = 20;

      const skipDouban =
        (kind === "kids" && sub === "phonics") ||
        ((kind === "kids" || kind === "streaming") && year !== "all");

      if (!skipDouban) {
        try {
          const doubanPool = await fetchDoubanHotPool(kind, region, sub);
          let filtered = doubanPool.filter((it) => {
            if (kind !== "kids" && kind !== "streaming" && region !== "all" && it.region !== region) {
              return false;
            }
            if (it.year && !matchesYearFilter(it.year, year)) return false;
            return true;
          });

          if (filtered.length > 0) {
            if (sort === "rating") {
              filtered = filtered.slice().sort((a, b) => (Number(b.rating || 0) - Number(a.rating || 0)) || (a.hotRank - b.hotRank));
            } else if (sort === "latest") {
              filtered = filtered.slice().sort((a, b) => (Number(b.year || 0) - Number(a.year || 0)) || (a.hotRank - b.hotRank));
            }
            const startIdx = (pg - 1) * pageSize;
            const pageItems = filtered
              .slice(startIdx, startIdx + pageSize)
              .map((it) => Object.assign({}, it, { cover: proxifyImageUrl(it.cover, basePrefix) }));
            return jsonResponse(
              {
                source: "douban",
                kind,
                sub,
                region,
                year,
                sort,
                page: pg,
                pageCount: Math.max(1, Math.ceil(filtered.length / pageSize)),
                total: filtered.length,
                items: pageItems,
              },
              200,
              { "Cache-Control": "public, max-age=300" }
            );
          }
        } catch (_err) {
          // Fall through to MacCMS heat-ranked discovery
        }
      }

      try {
        const fallbackItems = await fetchMacCmsHotFallback(
          sources,
          workerOrigin,
          activeToken,
          env,
          kind,
          region,
          year,
          sort,
          pg,
          sub
        );
        return jsonResponse(
          {
            source: "maccms-hot",
            kind,
            sub,
            region,
            year,
            sort,
            page: pg,
            pageCount: fallbackItems.length >= pageSize ? pg + 1 : pg,
            total: fallbackItems.length,
            items: fallbackItems
              .slice(0, pageSize)
              .map((it) => Object.assign({}, it, { cover: proxifyImageUrl(it.cover, basePrefix) })),
          },
          200,
          { "Cache-Control": "public, max-age=180" }
        );
      } catch (err) {
        return jsonResponse({ error: `Discover failed: ${err.message}` }, 502);
      }
    }

    if (routePath === "/web" || routePath === "/web/") {
      return textResponse(
        buildWebPlayerHtml(workerOrigin, activeToken),
        "text/html; charset=utf-8",
        200,
        { "Cache-Control": "no-store" }
      );
    }

    if (routePath === "/syncnext/sources.json") {
      return jsonResponse(buildSyncnextSources(sources, workerOrigin, activeToken), 200, {
        "Cache-Control": "public, max-age=300",
      });
    }

    if (routePath === "/forward/widgets.fwd") {
      return jsonResponse(buildForwardManifest(workerOrigin, activeToken), 200, {
        "Cache-Control": "public, max-age=300",
      });
    }

    if (routePath === "/forward/vod-widget.js") {
      return textResponse(
        buildForwardWidgetJs(sources, workerOrigin, activeToken),
        "application/javascript; charset=utf-8",
        200,
        { "Cache-Control": "public, max-age=300" }
      );
    }

    if (routePath === "/m3u8") {
      const targetUrl = query.url;
      const parsedTarget = parseHttpUrl(targetUrl);
      if (!parsedTarget || isBlockedHost(parsedTarget.hostname)) {
        return jsonResponse({ error: "Invalid or blocked target URL" }, 400);
      }

      try {
        const upstream = await fetchWithTimeout(
          parsedTarget.href,
          {
            redirect: "follow",
            headers: {
              "User-Agent":
                "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
              Referer: `${parsedTarget.origin}/`,
              Accept: "application/vnd.apple.mpegurl, application/x-mpegurl, */*",
            },
          },
          8000
        );
        if (!upstream.ok) {
          // Graceful fallback: let Apple TV fetch directly over home broadband if CDN blocks CF edge
          return new Response(null, {
            status: 302,
            headers: {
              Location: parsedTarget.href,
              "Cache-Control": "no-store",
              "X-Ad-Filter-Bypass": `upstream-http-${upstream.status}`,
            },
          });
        }
        const rawPlaylist = await upstream.text();
        if (!rawPlaylist.trim().startsWith("#EXTM3U")) {
          return new Response(null, {
            status: 302,
            headers: {
              Location: parsedTarget.href,
              "Cache-Control": "no-store",
              "X-Ad-Filter-Bypass": "non-m3u8-body",
            },
          });
        }
        const finalBaseUrl = upstream.url || parsedTarget.href;
        const cleaned = cleanM3u8Playlist(
          rawPlaylist,
          finalBaseUrl,
          workerOrigin,
          activeToken,
          {
            enableAdFilter: adFilterEnabled,
            maxBlockSeconds: env.AD_MAX_BLOCK_SECONDS,
            maxBlockSegments: env.AD_MAX_BLOCK_SEGMENTS,
          }
        );
        return textResponse(
          cleaned,
          "application/vnd.apple.mpegurl; charset=utf-8",
          200,
          { "Cache-Control": "public, max-age=300" }
        );
      } catch (err) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: parsedTarget.href,
            "Cache-Control": "no-store",
            "X-Ad-Filter-Bypass": "fetch-error",
          },
        });
      }
    }

    if (routePath === "/iptv/iplaytv.m3u") {
      const iptvUrl = env.IPTV_M3U_URL ? String(env.IPTV_M3U_URL).trim() : "";
      const parsedIptv = parseHttpUrl(iptvUrl);
      if (!parsedIptv || isBlockedHost(parsedIptv.hostname)) {
        return jsonResponse(
          { error: "IPTV_M3U_URL is not configured or invalid" },
          404
        );
      }
      const headers = { "User-Agent": "appletv-cn-gateway/1.1" };
      if (env.GITHUB_TOKEN) {
        headers["Authorization"] = `Bearer ${String(env.GITHUB_TOKEN).trim()}`;
      }
      try {
        const upstream = await fetchWithTimeout(parsedIptv.href, { redirect: "follow", headers }, 8000);
        if (!upstream.ok) {
          return jsonResponse(
            { error: `Upstream IPTV M3U returned HTTP ${upstream.status}` },
            502
          );
        }
        const body = await upstream.text();
        return textResponse(body, "audio/x-mpegurl; charset=utf-8", 200, {
          "Cache-Control": "public, max-age=600",
        });
      } catch (err) {
        return jsonResponse({ error: `Failed to fetch IPTV M3U: ${err.message}` }, 502);
      }
    }

    // MacCMS VOD proxy route: /vod/:sourceKey/api.php/provide/vod...
    const vodMatch = /^\/vod\/([^/]+)(\/api\.php\/provide\/vod.*)$/i.exec(routePath);
    if (vodMatch) {
      const sourceKey = decodeURIComponent(vodMatch[1]);
      const suffixPath = vodMatch[2];
      const wantsXml = /\/at\/xml\/?$/i.test(suffixPath);

      const candidateSources =
        sourceKey === "auto"
          ? sources.slice(0, 5)
          : sources.filter((s) => s.key === sourceKey);

      if (candidateSources.length === 0) {
        return jsonResponse({ error: `Unknown VOD source key: ${sourceKey}` }, 404);
      }

      const upstreamParams = [];
      for (const k of Object.keys(query)) {
        if (k === "token") continue;
        upstreamParams.push(`${encodeURIComponent(k)}=${encodeURIComponent(query[k])}`);
      }

      const blockedRegex = buildBlockedRegex(env);
      let lastError = "No upstream VOD sources responded";

      for (let i = 0; i < candidateSources.length; i++) {
        try {
          const result = await queryUpstreamVod(candidateSources[i], upstreamParams, wantsXml);
          if (!result.ok) {
            lastError = `${candidateSources[i].key}: ${result.error}`;
            continue;
          }

          if (result.kind === "xml") {
            const filteredXml = filterMacCmsXml(result.body, workerOrigin, activeToken, {
              enableAdFilter: adFilterEnabled,
              blockedRegex,
            });
            return textResponse(filteredXml, "application/xml; charset=utf-8", 200, {
              "Cache-Control": "public, max-age=180",
              "X-VOD-Source": candidateSources[i].key,
            });
          }

          const filteredJson = filterMacCmsJson(result.data, workerOrigin, activeToken, {
            enableAdFilter: adFilterEnabled,
            blockedRegex,
          });
          if (wantsXml) {
            const xmlBody = jsonToMacCmsXml(filteredJson);
            return textResponse(xmlBody, "application/xml; charset=utf-8", 200, {
              "Cache-Control": "public, max-age=180",
              "X-VOD-Source": candidateSources[i].key,
            });
          }
          return jsonResponse(filteredJson, 200, {
            "Cache-Control": "public, max-age=180",
            "X-VOD-Source": candidateSources[i].key,
          });
        } catch (err) {
          lastError = `${candidateSources[i].key}: ${err.message}`;
        }
      }

      return jsonResponse({ error: `All upstream VOD attempts failed (${lastError})` }, 502);
    }

    return jsonResponse({ error: "Not found" }, 404);
  },
};
