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
 * Always pins `KidsCurated` (`安谧小影院`) and `LivingRoomCurated` (`客厅精选`)
 * with `Top: true`, followed by `AutoPrimary` and up to 10 healthy fallback sources.
 */
export function buildSyncnextSources(sources, workerOrigin, token = "") {
  const basePrefix = buildBasePrefix(workerOrigin, token);
  const kidsEntry = {
    id: "00000000-0000-4000-8000-00000000c002",
    Top: true,
    note: "8岁专属·中英动画/迪士尼/儿歌",
    GEO: "Only-China",
    Search: true,
    title: "安谧小影院",
    name: "KidsCurated",
    api: `${basePrefix}/vod/kids/api.php/provide/vod/at/xml`,
  };

  const curatedEntry = {
    id: "00000000-0000-4000-8000-00000000c001",
    Top: true,
    note: "腾芒优爱·奈飞·综艺·电影",
    GEO: "Only-China",
    Search: true,
    title: "客厅精选",
    name: "LivingRoomCurated",
    api: `${basePrefix}/vod/curated/api.php/provide/vod/at/xml`,
  };

  const autoEntry = {
    id: "00000000-0000-4000-8000-00000000a070",
    Top: false,
    note: "自动优选+实时故障切换+去切片广告",
    GEO: "Only-China",
    Search: true,
    title: "智能主力源（备用全部片库）",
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

  return [kidsEntry, curatedEntry, autoEntry].concat(individual);
}

export function buildForwardManifest(workerOrigin, token = "") {
  const basePrefix = buildBasePrefix(workerOrigin, token);
  return {
    title: "Apple TV 极简云端聚合",
    description: "同步网页版精选频道（腾/芒/优/爱、Netflix/Disney+、综艺、儿童双语）与去广告 M3U8 边缘缓存播放。",
    icon: "https://raw.githubusercontent.com/huangxd-/ForwardWidgets/main/icon.png",
    widgets: [
      {
        id: "appletv.cn.clean.vod",
        title: "家庭极简影视（去广告）",
        description: "内置今日热播、腾芒优爱、海外平台、热门综艺、儿童双语动画与多源聚合播放（M3U8 边缘缓存加速）。",
        requiredVersion: "0.0.1",
        version: "2.0.0",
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
  description: "经 Cloudflare Worker 聚合推荐、M3U8 边缘缓存与切片去广告的 Apple TV 影院模块",
  author: "appletv-cn-cloud",
  site: "${workerOrigin}",
  version: "2.0.0",
  requiredVersion: "0.0.1",
  detailCacheDuration: 300,
  modules: [
    {
      title: "今日热播剧集",
      description: "同步豆瓣/全网热播剧榜，支持地区、年份与评分排序",
      requiresWebView: false,
      functionName: "loadTvHot",
      sectionMode: false,
      cacheDuration: 300,
      params: [
        {
          name: "region",
          title: "地区",
          type: "enumeration",
          value: "all",
          enumOptions: [
            { title: "全部地区", value: "all" },
            { title: "中国大陆", value: "cn" },
            { title: "港澳台", value: "hk_tw" },
            { title: "日韩", value: "jp_kr" },
            { title: "欧美", value: "west" }
          ]
        },
        {
          name: "year",
          title: "年份",
          type: "enumeration",
          value: "all",
          enumOptions: [
            { title: "全部年份", value: "all" },
            { title: "2026", value: "2026" },
            { title: "2025", value: "2025" },
            { title: "2024", value: "2024" },
            { title: "2023", value: "2023" },
            { title: "2022及更早", value: "earlier" }
          ]
        },
        {
          name: "sort",
          title: "排序",
          type: "enumeration",
          value: "hot",
          enumOptions: [
            { title: "热播推荐", value: "hot" },
            { title: "最新上线", value: "latest" },
            { title: "高分优先", value: "rating" }
          ]
        },
        { name: "pg", title: "页码", type: "page", value: "1" }
      ]
    },
    {
      title: "国内平台热播（腾/芒/优/爱）",
      description: "分别抓取腾讯视频、芒果TV、优酷、爱奇艺近期热播片单",
      requiresWebView: false,
      functionName: "loadCnPlatform",
      sectionMode: false,
      cacheDuration: 300,
      params: [
        {
          name: "sub",
          title: "平台",
          type: "enumeration",
          value: "tencent",
          enumOptions: [
            { title: "腾讯视频", value: "tencent" },
            { title: "芒果TV", value: "mango" },
            { title: "优酷", value: "youku" },
            { title: "爱奇艺", value: "iqiyi" },
            { title: "四大平台合集", value: "all" }
          ]
        },
        {
          name: "year",
          title: "年份",
          type: "enumeration",
          value: "all",
          enumOptions: [
            { title: "全部年份", value: "all" },
            { title: "2026", value: "2026" },
            { title: "2025", value: "2025" },
            { title: "2024", value: "2024" },
            { title: "2023", value: "2023" }
          ]
        },
        {
          name: "sort",
          title: "排序",
          type: "enumeration",
          value: "hot",
          enumOptions: [
            { title: "热播推荐", value: "hot" },
            { title: "最新上线", value: "latest" },
            { title: "高分优先", value: "rating" }
          ]
        },
        { name: "pg", title: "页码", type: "page", value: "1" }
      ]
    },
    {
      title: "海外平台热播（Netflix / Disney+）",
      description: "Netflix、Disney+、HBO、Apple TV+、Amazon/BBC 热播专栏",
      requiresWebView: false,
      functionName: "loadStreaming",
      sectionMode: false,
      cacheDuration: 300,
      params: [
        {
          name: "sub",
          title: "海外平台",
          type: "enumeration",
          value: "all",
          enumOptions: [
            { title: "全部海外", value: "all" },
            { title: "Netflix 奈飞", value: "netflix" },
            { title: "Disney+ 迪士尼", value: "disney" },
            { title: "HBO / Max", value: "hbo" },
            { title: "Apple TV+", value: "appletv" },
            { title: "Amazon / BBC", value: "other_stream" }
          ]
        },
        {
          name: "year",
          title: "年份",
          type: "enumeration",
          value: "all",
          enumOptions: [
            { title: "全部年份", value: "all" },
            { title: "2026", value: "2026" },
            { title: "2025", value: "2025" },
            { title: "2024", value: "2024" },
            { title: "2022及更早", value: "earlier" }
          ]
        },
        {
          name: "sort",
          title: "排序",
          type: "enumeration",
          value: "hot",
          enumOptions: [
            { title: "热播推荐", value: "hot" },
            { title: "高分优先", value: "rating" },
            { title: "最新上线", value: "latest" }
          ]
        },
        { name: "pg", title: "页码", type: "page", value: "1" }
      ]
    },
    {
      title: "热门综艺",
      description: "国产、港台、日韩及欧美热门综艺榜单",
      requiresWebView: false,
      functionName: "loadVariety",
      sectionMode: false,
      cacheDuration: 300,
      params: [
        {
          name: "region",
          title: "地区",
          type: "enumeration",
          value: "all",
          enumOptions: [
            { title: "全部地区", value: "all" },
            { title: "中国大陆", value: "cn" },
            { title: "港澳台", value: "hk_tw" },
            { title: "日韩", value: "jp_kr" },
            { title: "欧美", value: "west" }
          ]
        },
        {
          name: "year",
          title: "年份",
          type: "enumeration",
          value: "all",
          enumOptions: [
            { title: "全部年份", value: "all" },
            { title: "2026", value: "2026" },
            { title: "2025", value: "2025" },
            { title: "2024", value: "2024" }
          ]
        },
        {
          name: "sort",
          title: "排序",
          type: "enumeration",
          value: "hot",
          enumOptions: [
            { title: "热播推荐", value: "hot" },
            { title: "最新上线", value: "latest" },
            { title: "高分优先", value: "rating" }
          ]
        },
        { name: "pg", title: "页码", type: "page", value: "1" }
      ]
    },
    {
      title: "热门电影",
      description: "院线及热门流媒体高分电影",
      requiresWebView: false,
      functionName: "loadMovieHot",
      sectionMode: false,
      cacheDuration: 300,
      params: [
        {
          name: "region",
          title: "地区",
          type: "enumeration",
          value: "all",
          enumOptions: [
            { title: "全部地区", value: "all" },
            { title: "中国大陆", value: "cn" },
            { title: "港澳台", value: "hk_tw" },
            { title: "日韩", value: "jp_kr" },
            { title: "欧美", value: "west" }
          ]
        },
        {
          name: "year",
          title: "年份",
          type: "enumeration",
          value: "all",
          enumOptions: [
            { title: "全部年份", value: "all" },
            { title: "2026", value: "2026" },
            { title: "2025", value: "2025" },
            { title: "2024", value: "2024" },
            { title: "2022及更早", value: "earlier" }
          ]
        },
        {
          name: "sort",
          title: "排序",
          type: "enumeration",
          value: "hot",
          enumOptions: [
            { title: "热播推荐", value: "hot" },
            { title: "高分优先", value: "rating" },
            { title: "最新上线", value: "latest" }
          ]
        },
        { name: "pg", title: "页码", type: "page", value: "1" }
      ]
    },
    {
      title: "儿童动画与双语启蒙",
      description: "精选适龄中文/英文动画、迪士尼皮克斯及英文儿歌自然拼读",
      requiresWebView: false,
      functionName: "loadKids",
      sectionMode: false,
      cacheDuration: 300,
      params: [
        {
          name: "sub",
          title: "专题",
          type: "enumeration",
          value: "all",
          enumOptions: [
            { title: "全部儿童", value: "all" },
            { title: "中文动画", value: "cn" },
            { title: "英文原声", value: "en" },
            { title: "迪士尼·皮克斯", value: "disney" },
            { title: "英文儿歌与拼读", value: "phonics" }
          ]
        },
        { name: "pg", title: "页码", type: "page", value: "1" }
      ]
    },
    {
      title: "全部片源（按线路浏览）",
      description: "按采集线路与分类浏览全量片库",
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
      description: "跨全站检索影视剧集与动画",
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

function buildDiscoverUrl(params) {
  var kind = (params && params.kind) || "tv";
  var sub = (params && params.sub) || "all";
  var region = (params && params.region) || "all";
  var year = (params && params.year) || "all";
  var sort = (params && params.sort) || "hot";
  var pg = (params && params.pg) || "1";
  return (
    "${basePrefix}/discover/hot?kind=" + encodeURIComponent(kind) +
    "&sub=" + encodeURIComponent(sub) +
    "&region=" + encodeURIComponent(region) +
    "&year=" + encodeURIComponent(year) +
    "&sort=" + encodeURIComponent(sort) +
    "&pg=" + encodeURIComponent(pg)
  );
}

function parseVodPlayEpisodes(vodPlayUrl) {
  var raw = String(vodPlayUrl || "");
  var eps = [];
  var groups = raw.split("$$$");
  for (var gi = 0; gi < groups.length; gi++) {
    var segs = groups[gi].split("#");
    var m3u8Eps = [];
    for (var si = 0; si < segs.length; si++) {
      var seg = segs[si].trim();
      if (!seg) continue;
      var dollar = seg.indexOf("$");
      var name = dollar >= 0 ? seg.slice(0, dollar).trim() : ("第" + (m3u8Eps.length + 1) + "集");
      var url = dollar >= 0 ? seg.slice(dollar + 1).trim() : seg;
      if (/^https?:\\/\\//i.test(url) && (url.indexOf(".m3u8") !== -1 || url.indexOf("/m3u8") !== -1)) {
        m3u8Eps.push({ id: String(m3u8Eps.length), type: "url", title: name || "正片", videoUrl: url });
      }
    }
    if (m3u8Eps.length > eps.length) {
      eps = m3u8Eps;
    }
  }
  return eps;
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

function mapDiscoverItems(list) {
  if (!Array.isArray(list)) return [];
  return list.map(function (it) {
    var title = String(it.title || "").trim();
    return {
      id: String(it.id || title),
      type: "url",
      title: title,
      posterPath: it.cover || "",
      releaseDate: it.year || "",
      rating: it.rating ? String(it.rating) : "",
      description: [it.rating ? ("豆瓣 " + it.rating) : "", it.remarks || it.subtitle || ""].filter(Boolean).join(" · "),
      link: buildApiUrl("auto", "ac=detail&wd=" + encodeURIComponent(title)) + "&_exactTitle=" + encodeURIComponent(title)
    };
  });
}

async function loadDiscover(params) {
  var resp = await Widget.http.get(buildDiscoverUrl(params));
  var data = typeof resp.data === "string" ? JSON.parse(resp.data) : resp.data;
  return mapDiscoverItems(data && data.items);
}

async function loadTvHot(params) { return loadDiscover(Object.assign({}, params || {}, { kind: "tv" })); }
async function loadCnPlatform(params) { return loadDiscover(Object.assign({}, params || {}, { kind: "cn_platform" })); }
async function loadStreaming(params) { return loadDiscover(Object.assign({}, params || {}, { kind: "streaming" })); }
async function loadVariety(params) { return loadDiscover(Object.assign({}, params || {}, { kind: "variety" })); }
async function loadMovieHot(params) { return loadDiscover(Object.assign({}, params || {}, { kind: "movie" })); }
async function loadKids(params) { return loadDiscover(Object.assign({}, params || {}, { kind: "kids" })); }

async function loadDetail(link) {
  var rawUrl = (typeof link === "string" ? link : (link && link.link)) || "";
  if (!rawUrl) return null;
  var exactTitle = "";
  var matchExact = /&_exactTitle=([^&]+)/.exec(rawUrl);
  if (matchExact) {
    exactTitle = decodeURIComponent(matchExact[1] || "");
    rawUrl = rawUrl.replace(/&_exactTitle=[^&]+/, "");
  }
  var resp = await Widget.http.get(rawUrl);
  var data = typeof resp.data === "string" ? JSON.parse(resp.data) : resp.data;
  var list = (data && data.list) || [];
  if (!list.length) return null;
  var chosen = list[0];
  if (exactTitle) {
    var normTarget = exactTitle.toLowerCase();
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].vod_name || "").trim().toLowerCase() === normTarget) {
        chosen = list[i];
        break;
      }
    }
  }
  var episodes = parseVodPlayEpisodes(chosen.vod_play_url);
  return {
    id: String(chosen.vod_id || ""),
    type: "url",
    title: chosen.vod_name || exactTitle || "",
    posterPath: chosen.vod_pic || "",
    releaseDate: chosen.vod_year || "",
    description: String(chosen.vod_content || chosen.vod_blurb || chosen.vod_remarks || "").replace(/<[^>]+>/g, " ").trim(),
    videoUrl: episodes.length ? episodes[0].videoUrl : "",
    episodeItems: episodes
  };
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
<meta name="theme-color" content="#141414" />
<title>客厅影院 · 网页免装版</title>
<style>
  :root {
    --bg: #141414;
    --surface: #181818;
    --surface-2: #242424;
    --surface-3: #2f2f2f;
    --border: rgba(255, 255, 255, 0.14);
    --text: #ffffff;
    --muted: #b3b3b3;
    --dim: #808080;
    --nf-red: #e50914;
    --nf-red-hover: #f40612;
    --match-green: #46d369;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif;
    -webkit-font-smoothing: antialiased;
    overflow-x: hidden;
  }
  button, input, select {
    font-family: inherit;
    color: inherit;
  }
  a { color: inherit; text-decoration: none; }

  .nf-nav {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    z-index: 60;
    padding-top: env(safe-area-inset-top);
    background: linear-gradient(180deg, rgba(0, 0, 0, 0.85) 10%, rgba(0, 0, 0, 0));
    transition: background-color 0.28s ease, border-color 0.28s ease;
    border-bottom: 1px solid transparent;
  }
  .nf-nav.scrolled {
    background: rgba(20, 20, 20, 0.96);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    border-bottom-color: rgba(255, 255, 255, 0.08);
  }
  .nf-nav-inner {
    max-width: 1480px;
    margin: 0 auto;
    padding: 0 4%;
    min-height: 64px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
  }
  .nf-nav-left {
    display: flex;
    align-items: center;
    gap: 24px;
    min-width: 0;
  }
  .nf-brand {
    font-size: 21px;
    font-weight: 800;
    letter-spacing: -0.03em;
    color: var(--nf-red);
    white-space: nowrap;
    cursor: pointer;
    flex-shrink: 0;
  }
  .nf-links {
    display: flex;
    align-items: center;
    gap: 18px;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .nf-links::-webkit-scrollbar { display: none; }
  .nf-nav-link {
    border: 0;
    background: transparent;
    padding: 6px 2px;
    font-size: 14px;
    font-weight: 400;
    color: #e5e5e5;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
    transition: color 0.16s ease, opacity 0.16s ease;
  }
  .nf-nav-link:hover { color: #b3b3b3; }
  .nf-nav-link.active {
    color: #ffffff;
    font-weight: 700;
  }
  .nf-nav-right {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
  }

  .nf-search {
    display: flex;
    align-items: center;
    height: 36px;
    border: 1px solid transparent;
    border-radius: 4px;
    transition: all 0.24s ease;
    overflow: hidden;
  }
  .nf-search.open {
    background: rgba(0, 0, 0, 0.85);
    border-color: rgba(255, 255, 255, 0.82);
    padding-right: 4px;
  }
  .nf-icon-btn {
    border: 0;
    background: transparent;
    color: #ffffff;
    width: 34px;
    height: 34px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex-shrink: 0;
  }
  .nf-search input {
    width: 0;
    opacity: 0;
    border: 0;
    outline: none;
    background: transparent;
    color: #ffffff;
    font-size: 13px;
    padding: 0;
    transition: width 0.24s ease, opacity 0.2s ease, padding 0.2s ease;
  }
  .nf-search.open input {
    width: 210px;
    opacity: 1;
    padding: 6px 6px 6px 2px;
  }
  .nf-search-clear {
    border: 0;
    background: transparent;
    color: var(--muted);
    font-size: 16px;
    line-height: 1;
    padding: 0 6px;
    cursor: pointer;
    display: none;
  }
  .nf-search.open.has-val .nf-search-clear { display: inline-flex; }

  .nf-select {
    appearance: none;
    -webkit-appearance: none;
    background-color: rgba(0, 0, 0, 0.65);
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23ffffff' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'%3E%3C/polyline%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: right 10px center;
    border: 1px solid rgba(255, 255, 255, 0.34);
    border-radius: 4px;
    padding: 7px 28px 7px 11px;
    font-size: 13px;
    font-weight: 500;
    color: #ffffff;
    cursor: pointer;
    white-space: nowrap;
    transition: border-color 0.16s ease, background-color 0.16s ease;
  }
  .nf-select:hover, .nf-select:focus {
    background-color: rgba(24, 24, 24, 0.95);
    border-color: rgba(255, 255, 255, 0.78);
    outline: none;
  }
  .nf-source-select {
    max-width: 175px;
    background-color: rgba(20, 20, 20, 0.72);
    border-color: rgba(255, 255, 255, 0.22);
    font-size: 12.5px;
    padding: 6px 26px 6px 10px;
  }

  .btn-nf-white {
    border: 0;
    background: #ffffff;
    color: #141414;
    font-weight: 700;
    font-size: 15px;
    border-radius: 4px;
    padding: 10px 22px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    white-space: nowrap;
    flex-shrink: 0;
    transition: background 0.15s ease;
  }
  .btn-nf-white:hover { background: rgba(255, 255, 255, 0.82); }
  .btn-nf-gray {
    border: 0;
    background: rgba(109, 109, 110, 0.7);
    color: #ffffff;
    font-weight: 600;
    font-size: 15px;
    border-radius: 4px;
    padding: 10px 20px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    white-space: nowrap;
    flex-shrink: 0;
    transition: background 0.15s ease;
  }
  .btn-nf-gray:hover { background: rgba(109, 109, 110, 0.48); }
  .btn-nf-red {
    border: 0;
    background: var(--nf-red);
    color: #ffffff;
    font-weight: 600;
    font-size: 13px;
    border-radius: 4px;
    padding: 8px 16px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
    flex-shrink: 0;
    transition: background 0.15s ease;
  }
  .btn-nf-red:hover { background: var(--nf-red-hover); }
  .btn-ghost {
    border: 1px solid rgba(255, 255, 255, 0.24);
    background: rgba(255, 255, 255, 0.06);
    color: var(--text);
    border-radius: 4px;
    padding: 7px 13px;
    font-size: 13px;
    cursor: pointer;
    transition: background 0.15s ease, border-color 0.15s ease;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .btn-ghost:hover {
    background: rgba(255, 255, 255, 0.14);
    border-color: rgba(255, 255, 255, 0.52);
  }
  .btn-ghost:disabled { opacity: 0.4; cursor: default; }

  .nf-hero {
    position: relative;
    width: 100%;
    height: clamp(360px, 56vh, 540px);
    overflow: hidden;
    background: #0b0b0b;
    display: flex;
    align-items: flex-end;
    margin-bottom: 6px;
  }
  .nf-hero-bg {
    position: absolute;
    inset: -20px;
    z-index: 0;
    overflow: hidden;
  }
  .nf-hero-bg img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    filter: blur(42px) brightness(0.42) saturate(1.3);
    transform: scale(1.16);
    transition: opacity 0.35s ease;
  }
  .nf-hero-poster-wrap {
    position: absolute;
    right: 6%;
    top: 72px;
    bottom: 28px;
    aspect-ratio: 2 / 3;
    z-index: 1;
    border-radius: 6px;
    overflow: hidden;
    box-shadow: 0 24px 54px rgba(0, 0, 0, 0.78);
    -webkit-mask-image: linear-gradient(180deg, rgba(0,0,0,1) 68%, rgba(0,0,0,0.08) 100%);
    mask-image: linear-gradient(180deg, rgba(0,0,0,1) 68%, rgba(0,0,0,0.08) 100%);
  }
  .nf-hero-poster-wrap img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    background: var(--surface-2);
  }
  .nf-hero-scrim {
    position: absolute;
    inset: 0;
    z-index: 2;
    background:
      linear-gradient(90deg, #141414 14%, rgba(20, 20, 20, 0.86) 44%, rgba(20, 20, 20, 0.32) 76%, rgba(20, 20, 20, 0.55) 100%),
      linear-gradient(180deg, rgba(20, 20, 20, 0.15) 50%, #141414 100%);
  }
  .nf-hero-content {
    position: relative;
    z-index: 3;
    max-width: 1480px;
    width: 100%;
    margin: 0 auto;
    padding: 0 4% 44px;
  }
  .nf-hero-inner { max-width: 580px; }
  .nf-hero-kicker {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: #e5e5e5;
    margin-bottom: 10px;
  }
  .nf-badge-n {
    background: var(--nf-red);
    color: #ffffff;
    font-weight: 900;
    font-size: 11px;
    padding: 2px 6px;
    border-radius: 3px;
    letter-spacing: 0.04em;
  }
  .nf-hero-title {
    margin: 0 0 10px;
    font-size: clamp(28px, 3.8vw, 48px);
    font-weight: 800;
    line-height: 1.12;
    letter-spacing: -0.02em;
    text-shadow: 0 2px 16px rgba(0, 0, 0, 0.7);
  }
  .nf-hero-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    font-size: 14px;
    color: #dcdcdc;
    margin-bottom: 10px;
  }
  .nf-match {
    color: var(--match-green);
    font-weight: 700;
  }
  .nf-hero-sub {
    margin: 0 0 20px;
    font-size: 14.5px;
    line-height: 1.5;
    color: #d2d2d2;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .nf-hero-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    align-items: center;
  }
  .nf-hero-dots {
    position: absolute;
    right: 4%;
    bottom: 24px;
    z-index: 4;
    display: flex;
    gap: 6px;
  }
  .nf-hero-dot {
    width: 18px;
    height: 3px;
    border: 0;
    padding: 0;
    background: rgba(255, 255, 255, 0.3);
    cursor: pointer;
    transition: background 0.2s ease, width 0.2s ease;
  }
  .nf-hero-dot.active {
    background: #ffffff;
    width: 26px;
  }

  .nf-main { padding-bottom: calc(64px + env(safe-area-inset-bottom)); }
  .nf-rows-wrap {
    max-width: 1480px;
    margin: 0 auto;
    padding: 12px 0 0;
  }
  .nf-row {
    margin-bottom: 30px;
    position: relative;
  }
  .nf-row-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    padding: 0 4%;
    margin-bottom: 10px;
  }
  .nf-row-title-btn {
    border: 0;
    background: transparent;
    padding: 0;
    display: inline-flex;
    align-items: center;
    gap: 10px;
    cursor: pointer;
    color: #e5e5e5;
    font-size: 18px;
    font-weight: 700;
    letter-spacing: -0.01em;
  }
  .nf-row-title-btn:hover { color: #ffffff; }
  .nf-explore {
    font-size: 12.5px;
    font-weight: 600;
    color: #54b9c5;
    opacity: 0;
    transform: translateX(-4px);
    transition: opacity 0.2s ease, transform 0.2s ease;
  }
  .nf-row:hover .nf-explore, .nf-row-title-btn:hover .nf-explore {
    opacity: 1;
    transform: translateX(0);
  }
  .nf-row-action {
    border: 0;
    background: transparent;
    color: var(--dim);
    font-size: 12.5px;
    cursor: pointer;
    padding: 2px 4px;
  }
  .nf-row-action:hover { color: #ffffff; }
  .nf-scroller-box { position: relative; }
  .nf-scroller {
    display: flex;
    gap: 10px;
    overflow-x: auto;
    scroll-behavior: smooth;
    padding: 6px 4% 12px;
    scrollbar-width: none;
  }
  .nf-scroller::-webkit-scrollbar { display: none; }
  .nf-paddle {
    position: absolute;
    top: 6px;
    bottom: 12px;
    width: 44px;
    z-index: 12;
    border: 0;
    background: rgba(20, 20, 20, 0.62);
    color: #ffffff;
    font-size: 28px;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    opacity: 0;
    transition: opacity 0.18s ease, background 0.18s ease;
  }
  .nf-scroller-box:hover .nf-paddle { opacity: 1; }
  .nf-paddle:hover { background: rgba(20, 20, 20, 0.88); }
  .nf-paddle.left { left: 0; }
  .nf-paddle.right { right: 0; }

  .nf-card {
    position: relative;
    flex: 0 0 158px;
    border-radius: 4px;
    overflow: hidden;
    background: var(--surface-2);
    cursor: pointer;
    transition: transform 0.22s ease, box-shadow 0.22s ease;
  }
  .nf-card:hover {
    transform: scale(1.06);
    z-index: 10;
    box-shadow: 0 14px 32px rgba(0, 0, 0, 0.72);
  }
  .nf-grid-card {
    flex: none;
    width: 100%;
  }
  .nf-poster {
    position: relative;
    aspect-ratio: 2 / 3;
    background: linear-gradient(155deg, #252525 0%, #161616 100%);
    overflow: hidden;
  }
  .nf-poster img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .nf-poster img.img-failed,
  .nf-hero-bg img.img-failed,
  .nf-hero-poster-wrap img.img-failed {
    opacity: 0;
  }
  .nf-poster-shade {
    position: absolute;
    inset: 0;
    background: linear-gradient(180deg, rgba(0,0,0,0.02) 45%, rgba(0,0,0,0.88) 100%);
    pointer-events: none;
  }
  .nf-play-hover {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(0, 0, 0, 0.28);
    opacity: 0;
    transition: opacity 0.18s ease;
    pointer-events: none;
  }
  .nf-card:hover .nf-play-hover { opacity: 1; }
  .nf-play-circle {
    width: 44px;
    height: 44px;
    border-radius: 50%;
    background: rgba(20, 20, 20, 0.84);
    border: 2px solid #ffffff;
    display: flex;
    align-items: center;
    justify-content: center;
    color: #ffffff;
    font-size: 16px;
    padding-left: 2px;
  }
  .nf-score-tag {
    position: absolute;
    left: 7px;
    top: 7px;
    background: rgba(20, 20, 20, 0.84);
    color: var(--match-green);
    font-size: 11px;
    font-weight: 700;
    padding: 2px 6px;
    border-radius: 3px;
  }
  .nf-remark-tag {
    position: absolute;
    right: 7px;
    top: 7px;
    background: rgba(20, 20, 20, 0.84);
    color: #e5e5e5;
    font-size: 10.5px;
    padding: 2px 6px;
    border-radius: 3px;
    max-width: 72%;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .nf-card-info {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    padding: 10px 9px 8px;
  }
  .nf-card-title {
    font-size: 13px;
    font-weight: 600;
    line-height: 1.3;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    color: #ffffff;
    text-shadow: 0 1px 4px rgba(0, 0, 0, 0.9);
  }
  .nf-card-sub {
    font-size: 11px;
    color: #cccccc;
    margin-top: 2px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .nf-progress-track {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 3px;
    background: rgba(255, 255, 255, 0.25);
  }
  .nf-progress-fill {
    height: 100%;
    width: 48%;
    background: var(--nf-red);
  }

  .nf-top10-item {
    flex: 0 0 212px;
    display: flex;
    align-items: flex-end;
    position: relative;
    cursor: pointer;
    padding-left: 52px;
  }
  .nf-top10-num {
    position: absolute;
    left: 0;
    bottom: -6px;
    width: 68px;
    text-align: center;
    font-size: 96px;
    font-weight: 900;
    line-height: 0.84;
    letter-spacing: -0.08em;
    color: #141414;
    -webkit-text-stroke: 3px #6b6b6b;
    user-select: none;
    pointer-events: none;
    z-index: 1;
  }
  .nf-top10-item .nf-card {
    flex: 1;
    width: 100%;
    z-index: 2;
  }
  .nf-top10-item:hover .nf-top10-num { -webkit-text-stroke-color: #a3a3a3; }

  .nf-page-shell {
    max-width: 1480px;
    margin: 0 auto;
    padding: calc(78px + env(safe-area-inset-top)) 4% 0;
  }
  .nf-browse-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 14px 18px;
    margin-bottom: 18px;
  }
  .nf-browse-left {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 14px;
  }
  .nf-browse-title {
    margin: 0;
    font-size: 26px;
    font-weight: 700;
    letter-spacing: -0.02em;
    margin-right: 6px;
  }
  .nf-browse-right {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .nf-quick-rail {
    display: flex;
    align-items: center;
    gap: 8px;
    overflow-x: auto;
    padding-bottom: 12px;
    margin-bottom: 12px;
    scrollbar-width: none;
  }
  .nf-quick-rail::-webkit-scrollbar { display: none; }
  .nf-chip {
    flex: 0 0 auto;
    border: 1px solid rgba(255, 255, 255, 0.18);
    background: rgba(255, 255, 255, 0.05);
    color: #dcdcdc;
    padding: 5px 13px;
    border-radius: 999px;
    font-size: 12.5px;
    cursor: pointer;
    white-space: nowrap;
    transition: all 0.15s ease;
  }
  .nf-chip:hover {
    background: rgba(255, 255, 255, 0.14);
    border-color: rgba(255, 255, 255, 0.5);
    color: #ffffff;
  }
  .nf-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(164px, 1fr));
    gap: 20px 12px;
  }
  .nf-pager {
    display: flex;
    justify-content: center;
    align-items: center;
    gap: 14px;
    margin-top: 28px;
  }
  .nf-status {
    padding: 26px 0;
    color: var(--muted);
    font-size: 14px;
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
    border-radius: 6px;
    padding: 14px 16px;
    margin-bottom: 18px;
  }
  .live-pills {
    display: flex;
    gap: 8px;
    overflow-x: auto;
    padding-bottom: 10px;
    margin-bottom: 16px;
    scrollbar-width: none;
  }
  .live-pills::-webkit-scrollbar { display: none; }
  .pill {
    flex: 0 0 auto;
    border: 1px solid rgba(255, 255, 255, 0.18);
    background: var(--surface-2);
    color: var(--muted);
    padding: 6px 15px;
    border-radius: 999px;
    font-size: 13px;
    cursor: pointer;
    white-space: nowrap;
    transition: all 0.15s ease;
  }
  .pill.active {
    background: var(--nf-red);
    border-color: var(--nf-red);
    color: #ffffff;
    font-weight: 600;
  }
  .live-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
    gap: 12px;
  }
  .live-card {
    background: var(--surface);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 6px;
    padding: 13px;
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
  .live-name { font-size: 15px; font-weight: 600; }
  .live-tag {
    font-size: 11px;
    color: var(--muted);
    background: var(--surface-2);
    padding: 2px 8px;
    border-radius: 3px;
  }
  .live-lines { display: flex; flex-wrap: wrap; gap: 6px; }
  .line-btn {
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: var(--surface-2);
    color: var(--text);
    border-radius: 4px;
    padding: 5px 10px;
    font-size: 12px;
    cursor: pointer;
    white-space: nowrap;
  }
  .line-btn:hover { border-color: var(--nf-red); color: #ffffff; background: rgba(229, 9, 20, 0.18); }

  .modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 95;
    background: #0b0b0b;
    display: none;
    flex-direction: column;
    overflow-y: auto;
    -webkit-overflow-scrolling: touch;
  }
  .modal-backdrop.open { display: flex; }
  .theater-topbar {
    position: sticky;
    top: 0;
    z-index: 20;
    height: 58px;
    padding: 0 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    background: rgba(11, 11, 11, 0.88);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    flex-shrink: 0;
  }
  .theater-topbar-left {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
    flex: 1;
  }
  .theater-back-btn {
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.06);
    color: #f3f3f3;
    border-radius: 999px;
    padding: 6px 14px;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    transition: background 0.16s ease, border-color 0.16s ease;
    flex-shrink: 0;
  }
  .theater-back-btn:hover {
    background: rgba(255, 255, 255, 0.14);
    border-color: rgba(255, 255, 255, 0.35);
    color: #ffffff;
  }
  .modal-title {
    font-size: 16px;
    font-weight: 700;
    color: #ffffff;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .theater-ep-pill {
    font-size: 12px;
    font-weight: 600;
    color: #e5e5e5;
    background: rgba(255, 255, 255, 0.1);
    padding: 3px 10px;
    border-radius: 999px;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .theater-topbar-right {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
  }
  .theater-shell {
    width: 100%;
    max-width: 1600px;
    margin: 0 auto;
    padding: 20px 28px 56px;
    display: grid;
    grid-template-columns: minmax(0, 1fr) 340px;
    gap: 24px;
    align-items: start;
  }
  .theater-main {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .video-stage {
    position: relative;
    background: #000000;
    aspect-ratio: 16 / 9;
    max-height: 76vh;
    width: 100%;
    border-radius: 12px;
    overflow: hidden;
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.72);
  }
  .video-stage video {
    width: 100%;
    height: 100%;
    display: block;
    background: #000000;
  }
  .skip-intro-overlay {
    position: absolute;
    right: 20px;
    bottom: 68px;
    z-index: 10;
    border: 1px solid rgba(255, 255, 255, 0.55);
    background: rgba(16, 16, 16, 0.82);
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    color: #ffffff;
    font-size: 13px;
    font-weight: 600;
    padding: 8px 16px;
    border-radius: 6px;
    cursor: pointer;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.55);
    transition: transform 0.14s ease, background 0.14s ease;
  }
  .skip-intro-overlay:hover {
    background: #ffffff;
    color: #141414;
    transform: translateY(-1px);
  }
  .player-controls-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
    padding: 2px 2px 4px;
  }
  .player-ctrl-group {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .player-ctrl-btn, .player-util-btn {
    border: 1px solid transparent;
    background: rgba(255, 255, 255, 0.06);
    color: #d4d4d4;
    border-radius: 999px;
    padding: 5px 12px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
    text-decoration: none;
    display: inline-flex;
    align-items: center;
    transition: background 0.15s ease, color 0.15s ease;
  }
  .player-ctrl-btn:hover, .player-util-btn:hover {
    background: rgba(255, 255, 255, 0.15);
    color: #ffffff;
  }
  .player-rate-select {
    border: 1px solid transparent;
    background: rgba(255, 255, 255, 0.06);
    color: #d4d4d4;
    border-radius: 999px;
    padding: 5px 10px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
  }
  .player-rate-select:hover {
    background: rgba(255, 255, 255, 0.14);
    color: #ffffff;
  }
  .buffer-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    font-weight: 500;
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.07);
    color: #c8c8c8;
    white-space: nowrap;
  }
  .buffer-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #9ca3af;
    flex-shrink: 0;
  }
  .buffer-badge.ready {
    background: rgba(34, 197, 94, 0.14);
    color: #4ade80;
  }
  .buffer-badge.ready .buffer-dot {
    background: #22c55e;
    box-shadow: 0 0 8px rgba(34, 197, 94, 0.7);
  }
  .player-helper {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 9px 14px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.06);
    font-size: 12.5px;
    color: #d4d4d4;
  }
  .player-helper.warn {
    color: #fca5a5;
    background: rgba(229, 9, 20, 0.15);
    border: 1px solid rgba(229, 9, 20, 0.3);
  }
  .theater-info-card {
    padding-top: 8px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .theater-info-title {
    margin: 0;
    font-size: 24px;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: #ffffff;
  }
  .theater-meta-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .theater-meta-chip {
    font-size: 12px;
    color: #cccccc;
    background: rgba(255, 255, 255, 0.07);
    padding: 3px 9px;
    border-radius: 4px;
    white-space: nowrap;
  }
  .theater-score-chip {
    font-size: 12px;
    font-weight: 700;
    color: var(--match-green);
    background: rgba(70, 211, 105, 0.12);
    padding: 3px 9px;
    border-radius: 4px;
    white-space: nowrap;
  }
  .theater-cast-line {
    font-size: 13px;
    color: var(--muted);
    line-height: 1.5;
  }
  .vod-desc {
    margin: 0;
    max-width: 82ch;
    font-size: 13.5px;
    line-height: 1.75;
    color: #b8b8b8;
  }
  .theater-sidebar {
    background: #141414;
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 12px;
    padding: 16px;
    position: sticky;
    top: 74px;
    max-height: calc(100vh - 96px);
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .theater-sidebar-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .theater-sidebar-title {
    font-size: 15px;
    font-weight: 700;
    color: #ffffff;
  }
  .theater-count-badge {
    font-size: 12px;
    color: var(--muted);
    background: rgba(255, 255, 255, 0.07);
    padding: 2px 9px;
    border-radius: 999px;
    white-space: nowrap;
  }
  .theater-source-select {
    width: 100%;
    max-width: none;
    background: #1e1e1e;
    border-color: rgba(255, 255, 255, 0.12);
  }
  .theater-version-wrap {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    max-height: 92px;
    overflow-y: auto;
  }
  .ep-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 8px;
    overflow-y: auto;
    flex: 1;
    min-height: 0;
    padding-right: 2px;
  }
  .ep-grid.ep-grid-wide {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .ep-btn {
    min-height: 38px;
    border: 1px solid transparent;
    background: #202020;
    color: #dcdcdc;
    border-radius: 6px;
    padding: 7px 8px;
    font-size: 12.5px;
    text-align: center;
    cursor: pointer;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    transition: all 0.14s ease;
  }
  .ep-btn:hover {
    background: #2d2d2d;
    border-color: rgba(255, 255, 255, 0.28);
    color: #ffffff;
  }
  .ep-btn.active {
    background: var(--nf-red);
    color: #ffffff;
    border-color: var(--nf-red);
    font-weight: 600;
    box-shadow: 0 4px 14px rgba(229, 9, 20, 0.35);
  }
  .hidden { display: none !important; }

  @media (max-width: 768px) {
    .nf-nav-inner {
      flex-wrap: wrap;
      padding: 8px 4% 6px;
      gap: 6px 10px;
    }
    .nf-nav-left { display: contents; }
    .nf-brand { order: 1; font-size: 18px; }
    .nf-nav-right { order: 2; gap: 6px; }
    .nf-links {
      order: 3;
      width: 100%;
      padding: 4px 0 2px;
      gap: 14px;
    }
    .nf-search.open input { width: 130px; }
    .nf-source-select { max-width: 130px; font-size: 12px; }
    .nf-hero { height: 340px; margin-bottom: 0; }
    .nf-hero-poster-wrap { right: 4%; top: 96px; bottom: 18px; opacity: 0.45; }
    .nf-hero-content { padding: 0 4% 26px; }
    .nf-hero-dots { bottom: 12px; }
    .btn-nf-white, .btn-nf-gray { font-size: 13.5px; padding: 8px 15px; }
    .nf-page-shell { padding-top: calc(104px + env(safe-area-inset-top)); }
    .nf-browse-title { font-size: 21px; }
    .nf-card { flex: 0 0 122px; }
    .nf-top10-item { flex: 0 0 172px; padding-left: 42px; }
    .nf-top10-num { font-size: 76px; width: 54px; }
    .nf-grid { grid-template-columns: repeat(auto-fill, minmax(112px, 1fr)); gap: 14px 8px; }
    .nf-paddle { display: none; }
  }

  @media (max-width: 1080px) {
    .theater-shell {
      grid-template-columns: 1fr;
      padding: 16px 20px 44px;
      gap: 18px;
    }
    .theater-sidebar {
      position: static;
      max-height: none;
    }
    .ep-grid {
      grid-template-columns: repeat(auto-fill, minmax(76px, 1fr));
      max-height: 260px;
    }
    .ep-grid.ep-grid-wide {
      grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    }
  }

  @media (max-width: 768px) {
    .theater-topbar { padding: 0 12px; height: 50px; }
    .theater-back-btn { padding: 5px 11px; font-size: 12.5px; }
    .modal-title { font-size: 14.5px; }
    .theater-shell { padding: 0 0 40px; gap: 14px; }
    .video-stage { border-radius: 0; max-height: none; }
    .player-controls-bar {
      padding: 4px 12px;
      flex-wrap: nowrap;
      overflow-x: auto;
      scrollbar-width: none;
    }
    .player-controls-bar::-webkit-scrollbar { display: none; }
    .player-ctrl-group { flex-wrap: nowrap; flex-shrink: 0; }
    .theater-info-card { padding: 4px 14px 0; }
    .theater-info-title { font-size: 20px; }
    .theater-sidebar { margin: 0 12px; padding: 14px; }
    .skip-intro-overlay { right: 12px; bottom: 54px; font-size: 12px; padding: 6px 12px; }
  }
</style>
</head>
<body>
<header class="nf-nav" id="nfNav">
  <div class="nf-nav-inner">
    <div class="nf-nav-left">
      <div class="nf-brand" id="brandHomeBtn">客厅影院</div>
      <nav class="nf-links" id="navLinks">
        <button class="nf-nav-link active" data-view="home" type="button">首页</button>
        <button class="nf-nav-link" data-view="tv" type="button">剧集</button>
        <button class="nf-nav-link" data-view="movie" type="button">电影</button>
        <button class="nf-nav-link" data-view="kids" type="button">儿童动画</button>
        <button class="nf-nav-link" data-view="variety" type="button">综艺</button>
        <button class="nf-nav-link" data-view="streaming" type="button">海外平台</button>
        <button class="nf-nav-link" data-view="library" type="button">全部片源</button>
        <button class="nf-nav-link" data-view="live" type="button">电视直播</button>
      </nav>
    </div>
    <div class="nf-nav-right">
      <div class="nf-search" id="searchBox">
        <button class="nf-icon-btn" id="searchToggleBtn" type="button" title="搜索影视" aria-label="搜索">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
        </button>
        <input id="searchInput" type="search" placeholder="片名 / 动画 / 演员..." />
        <button class="nf-search-clear" id="searchClearBtn" type="button" aria-label="清空">&times;</button>
      </div>
      <select class="nf-select nf-source-select" id="sourceSelect" title="切换采集线路">
        <option value="auto">智能主力源（自动防断线）</option>
      </select>
    </div>
  </div>
</header>

<main class="nf-main">
  <section id="homeView">
    <div class="nf-hero" id="heroBillboard">
      <div class="nf-hero-bg"><img id="heroBgImg" referrerpolicy="no-referrer" alt="" /></div>
      <div class="nf-hero-poster-wrap"><img id="heroShowcaseImg" referrerpolicy="no-referrer" alt="" /></div>
      <div class="nf-hero-scrim"></div>
      <div class="nf-hero-content">
        <div class="nf-hero-inner">
          <div class="nf-hero-kicker"><span class="nf-badge-n">TOP 1</span><span id="heroKickerText">今日热门精选</span></div>
          <h1 class="nf-hero-title" id="heroTitle">正在载入今日热门精选...</h1>
          <div class="nf-hero-meta" id="heroMeta"></div>
          <p class="nf-hero-sub" id="heroSub">自动切换健康片源 · 跳过切片广告 · 音视频直连加速</p>
          <div class="nf-hero-actions">
            <button class="btn-nf-white" id="heroPlayBtn" type="button">&#9654; 立即播放</button>
            <button class="btn-nf-gray" id="heroInfoBtn" type="button">&#9432; 选集与换源</button>
          </div>
        </div>
      </div>
      <div class="nf-hero-dots" id="heroDots"></div>
    </div>

    <div class="nf-rows-wrap" id="homeRows">
      <div class="nf-status" id="homeLoadingHint">正在加载精选片单...</div>
    </div>
  </section>

  <section id="browseView" class="nf-page-shell hidden">
    <div class="nf-browse-bar">
      <div class="nf-browse-left">
        <h2 class="nf-browse-title" id="browseTitle">剧集</h2>
        <select class="nf-select hidden" id="catSelect" title="片源分类"></select>
        <select class="nf-select hidden" id="kidsSubSelect" title="儿童专题">
          <option value="all">全部儿童</option>
          <option value="cn">中文动画</option>
          <option value="en">英文原声</option>
          <option value="disney">迪士尼·皮克斯</option>
          <option value="phonics">英文儿歌与拼读</option>
        </select>
        <select class="nf-select hidden" id="streamSubSelect" title="海外平台">
          <option value="all">全部海外</option>
          <option value="netflix">Netflix 奈飞</option>
          <option value="disney">Disney+ 迪士尼</option>
          <option value="hbo">HBO / Max</option>
          <option value="appletv">Apple TV+</option>
          <option value="other_stream">Amazon / BBC</option>
        </select>
        <select class="nf-select hidden" id="cnPlatSubSelect" title="国内平台">
          <option value="tencent">腾讯视频</option>
          <option value="mango">芒果TV</option>
          <option value="youku">优酷</option>
          <option value="iqiyi">爱奇艺</option>
          <option value="all">四大平台合集</option>
        </select>
        <select class="nf-select hidden" id="regionSelect" title="地区筛选">
          <option value="all">全部地区</option>
          <option value="cn">中国大陆</option>
          <option value="hk_tw">港澳台</option>
          <option value="jp_kr">日韩</option>
          <option value="west">欧美</option>
        </select>
        <select class="nf-select hidden" id="yearSelect" title="年份筛选">
          <option value="all">全部年份</option>
          <option value="2026">2026</option>
          <option value="2025">2025</option>
          <option value="2024">2024</option>
          <option value="2023">2023</option>
          <option value="earlier">2022及更早</option>
        </select>
      </div>
      <div class="nf-browse-right">
        <select class="nf-select" id="sortSelect" title="排序方式">
          <option value="hot">热播推荐</option>
          <option value="latest">最新上线</option>
          <option value="rating">豆瓣高分</option>
          <option value="year_desc">年份最新</option>
        </select>
        <button class="btn-ghost hidden" id="resetFilterBtn" type="button">重置筛选</button>
      </div>
    </div>

    <div class="nf-quick-rail hidden" id="kidsQuickChips">
      <button class="nf-chip" data-quick="布鲁伊" type="button">布鲁伊 Bluey</button>
      <button class="nf-chip" data-quick="小猪佩奇" type="button">小猪佩奇 Peppa</button>
      <button class="nf-chip" data-quick="汪汪队立大功" type="button">汪汪队</button>
      <button class="nf-chip" data-quick="海底小纵队" type="button">海底小纵队</button>
      <button class="nf-chip" data-quick="小羊肖恩" type="button">小羊肖恩</button>
      <button class="nf-chip" data-quick="海绵宝宝" type="button">海绵宝宝</button>
      <button class="nf-chip" data-quick="猫和老鼠" type="button">猫和老鼠</button>
      <button class="nf-chip" data-quick="熊出没" type="button">熊出没</button>
      <button class="nf-chip" data-quick="喜羊羊与灰太狼" type="button">喜羊羊</button>
      <button class="nf-chip" data-quick="超级飞侠" type="button">超级飞侠</button>
      <button class="nf-chip" data-quick="大耳朵图图" type="button">大耳朵图图</button>
      <button class="nf-chip" data-quick="冰雪奇缘" type="button">冰雪奇缘</button>
      <button class="nf-chip" data-quick="疯狂动物城" type="button">疯狂动物城</button>
      <button class="nf-chip" data-quick="English Singsing" type="button">English Singsing</button>
      <button class="nf-chip" data-quick="Dave and Ava" type="button">Dave and Ava</button>
    </div>

    <div class="nf-grid" id="vodGrid"></div>
    <div class="nf-status" id="vodStatus"></div>
    <div class="nf-pager hidden" id="vodPager">
      <button class="btn-ghost" id="prevPageBtn" type="button">上一页</button>
      <span id="pageLabel" style="font-size:13px;color:var(--muted);">第 1 页</span>
      <button class="btn-ghost" id="nextPageBtn" type="button">下一页</button>
    </div>
  </section>

  <section id="liveView" class="nf-page-shell hidden">
    <div class="live-toolbar">
      <div id="liveToolbarHint" style="font-size:13px;color:var(--muted);">
        提示：Mac 上点击频道即可试播；部分纯 HTTP 直播台在 HTTPS 网页下可能被浏览器拦截，推荐用 Safari 或右侧 <b>IINA 一键直连</b>（全台毫秒换台）。
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <a class="btn-nf-red" id="openIinaAllBtn" href="#">在 IINA 中打开完整直播单</a>
        <button class="btn-ghost" id="copyIptvUrlBtn" type="button">复制 M3U 地址</button>
      </div>
    </div>
    <div class="live-pills" id="livePills"></div>
    <div class="live-grid" id="liveGrid"></div>
    <div class="nf-status" id="liveStatus"></div>
  </section>
</main>

<div class="modal-backdrop" id="playerModal">
  <header class="theater-topbar">
    <div class="theater-topbar-left">
      <button class="theater-back-btn" id="closeModalBtn" type="button" aria-label="返回">&larr; 返回</button>
      <div class="modal-title" id="modalTitle">正在加载...</div>
      <span class="theater-ep-pill hidden" id="modalEpPill"></span>
    </div>
    <div class="theater-topbar-right">
      <span id="bufferStatusBadge" class="buffer-badge"><span class="buffer-dot"></span>缓冲中</span>
    </div>
  </header>

  <div class="theater-shell">
    <div class="theater-main">
      <div class="video-stage">
        <video id="videoEl" controls playsinline autoplay preload="auto" x-webkit-airplay="allow"></video>
        <button class="skip-intro-overlay hidden" id="skipIntroOverlayBtn" type="button">跳过片头 &rarr;</button>
      </div>

      <div class="player-controls-bar" id="playerControlsBar">
        <div class="player-ctrl-group">
          <button class="player-ctrl-btn" type="button" data-seek="-15">-15s</button>
          <button class="player-ctrl-btn" type="button" data-seek="15">+15s</button>
          <button class="player-ctrl-btn" type="button" data-seek="30">+30s</button>
          <button class="player-ctrl-btn" type="button" data-seek="90">跳片头</button>
          <button class="player-ctrl-btn hidden" id="nextEpBtn" type="button">下一集 &rsaquo;</button>
          <select class="player-rate-select" id="playbackRateSelect" title="播放倍速">
            <option value="1">1.0x</option>
            <option value="1.25">1.25x</option>
            <option value="1.5">1.5x</option>
            <option value="2">2.0x</option>
          </select>
        </div>
        <div class="player-ctrl-group">
          <button class="player-util-btn" id="togglePlayerModeBtn" type="button">大缓存</button>
          <a class="player-util-btn" id="openIinaStreamBtn" href="#">IINA</a>
          <button class="player-util-btn" id="copyStreamBtn" type="button">复制链接</button>
        </div>
      </div>

      <div class="player-helper hidden" id="playerHelper">
        <span id="playerHintText"></span>
      </div>

      <section class="theater-info-card">
        <h1 class="theater-info-title" id="theaterInfoTitle"></h1>
        <div class="theater-meta-row" id="theaterMetaRow"></div>
        <div class="theater-cast-line hidden" id="theaterCastLine"></div>
        <p class="vod-desc" id="vodDesc"></p>
      </section>
    </div>

    <aside class="theater-sidebar">
      <div class="theater-sidebar-head">
        <span class="theater-sidebar-title" id="episodeHeader">选集</span>
        <span class="theater-count-badge" id="episodeCountBadge"></span>
      </div>
      <select class="nf-select theater-source-select" id="modalSourceSelect" title="切换当前剧集采集源"></select>
      <div id="versionSection" class="hidden">
        <div style="font-size:12px;color:var(--muted);margin-bottom:6px;">版本 / 配音 / 季数切换</div>
        <div class="theater-version-wrap" id="versionGrid"></div>
      </div>
      <div class="ep-grid" id="episodeGrid"></div>
    </aside>
  </div>
</div>

<script>
(function () {
  var BASE = ${safeBaseJson};
  var WORKER_ORIGIN = ${safeOriginJson};
  var HISTORY_KEY = "appletv_cn_web_history_v1";
  var PLAYER_MODE_KEY = "appletv_cn_player_mode_v1";
  var IS_MOBILE = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || "");

  function readSavedPlayerMode() {
    try {
      return localStorage.getItem(PLAYER_MODE_KEY) || "buffer";
    } catch (e) {
      return "buffer";
    }
  }

  var VIEW_TITLES = {
    tv: "剧集",
    movie: "电影",
    kids: "儿童动画 · 探索精选",
    streaming: "海外平台 · Netflix / Disney+",
    cn_platform: "国内平台 · 腾讯 / 芒果 / 优酷 / 爱奇艺",
    library: "全部片源",
    anime: "热门动漫",
    variety: "热门综艺"
  };

  var state = {
    view: "home",
    previousBrowseView: "tv",
    kidsSub: "all",
    streamSub: "all",
    cnPlatSub: "tencent",
    region: "all",
    year: "all",
    sort: "hot",
    sourceKey: "auto",
    sourceList: [{ key: "auto", title: "智能主力源（自动防断线）" }],
    tid: "",
    wd: "",
    pg: 1,
    pageCount: 1,
    hasMore: false,
    totalKnown: false,
    totalCount: 0,
    homeLoaded: false,
    heroSlides: [],
    heroIndex: 0,
    heroTimer: null,
    liveChannels: [],
    liveGroup: "央视",
    hlsInstance: null,
    hlsLoadPromise: null,
    playerMode: readSavedPlayerMode(),
    activeEngine: "",
    playSeq: 0,
    prefetchRunId: 0,
    prefetchAbort: null,
    prefetchProgress: null,
    bufferTimer: null,
    stallTimer: null,
    stallRecoverCount: 0,
    lastProgressTime: -1,
    prewarmTimer: null,
    prewarmedUrls: {},
    helperTimer: null,
    skipIntroDismissed: false,
    isCurrentLive: false,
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

  function bindImgFallback(root) {
    if (!root) return;
    var imgs = root.querySelectorAll("img");
    for (var i = 0; i < imgs.length; i++) {
      (function (img) {
        img.classList.remove("img-failed");
        img.onerror = function () { this.classList.add("img-failed"); };
      })(imgs[i]);
    }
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
    var m = /(19\\d{2}|20\\d{2})/.exec(String(yearVal || ""));
    var ny = m ? Number(m[1]) : 0;
    if (yf === "earlier") return ny > 0 && ny <= 2022;
    return ny === Number(yf);
  }

  function clientRankMacCms(list, sortMode) {
    var arr = (list || []).slice();
    arr.sort(function (a, b) {
      var ya = Number((/(19\\d{2}|20\\d{2})/.exec(String(a.vod_year || "")) || [0, 0])[1]);
      var yb = Number((/(19\\d{2}|20\\d{2})/.exec(String(b.vod_year || "")) || [0, 0])[1]);
      var ha = Number(a.vod_hits || 0);
      var hb = Number(b.vod_hits || 0);
      var ra = parseFloat(a.vod_douban_score || a.vod_score || 0) || 0;
      var rb = parseFloat(b.vod_douban_score || b.vod_score || 0) || 0;
      var ta = Date.parse(String(a.vod_time || "").replace(" ", "T")) || 0;
      var tb = Date.parse(String(b.vod_time || "").replace(" ", "T")) || 0;
      if (sortMode === "latest") return (tb - ta) || (hb - ha);
      if (sortMode === "rating") return (rb - ra) || (yb - ya) || (hb - ha);
      if (sortMode === "year_desc") return (yb - ya) || (rb - ra) || (hb - ha);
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
      renderHistoryRowInHome();
    } catch (e) {}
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

  async function loadCategories() {
    var sel = byId("catSelect");
    if (!sel) return;
    try {
      var data = await fetchVodApi("ac=list&pg=1");
      sel.innerHTML = "";
      var allOpt = document.createElement("option");
      allOpt.value = "";
      allOpt.textContent = "全部片源分类";
      sel.appendChild(allOpt);
      (data.class || []).forEach(function (cls) {
        var opt = document.createElement("option");
        opt.value = String(cls.type_id);
        opt.textContent = cls.type_name;
        sel.appendChild(opt);
      });
      sel.value = state.tid;
    } catch (e) {}
  }

  function createPosterCard(cardData, opts) {
    var options = opts || {};
    var title = cardData.title || cardData.vod_name || "";
    var cover = cardData.cover || cardData.vod_pic || "";
    var year = cardData.year || cardData.vod_year || "";
    var regionLabel = cardData.regionLabel || "";
    var typeName = cardData.type_name || "";
    var rating = cardData.rating || "";
    var remarks = cardData.remarks || cardData.vod_remarks || "";
    var subText = options.subOverride || [year, regionLabel || typeName].filter(Boolean).join(" · ") || "高清在线";

    var card = document.createElement("div");
    card.className = "nf-card" + (options.isGrid ? " nf-grid-card" : "");
    card.innerHTML =
      '<div class="nf-poster">' +
        '<img referrerpolicy="no-referrer" src="' + escapeHtml(proxifyCover(cover)) + '" alt="' + escapeHtml(title) + '" loading="lazy" />' +
        '<div class="nf-poster-shade"></div>' +
        (rating ? '<span class="nf-score-tag">豆瓣 ' + escapeHtml(rating) + '</span>' : "") +
        (remarks ? '<span class="nf-remark-tag">' + escapeHtml(remarks) + '</span>' : "") +
        '<div class="nf-play-hover"><div class="nf-play-circle">&#9654;</div></div>' +
        '<div class="nf-card-info">' +
          '<div class="nf-card-title">' + escapeHtml(title) + '</div>' +
          '<div class="nf-card-sub">' + escapeHtml(subText) + '</div>' +
        '</div>' +
        (options.isHistory ? '<div class="nf-progress-track"><div class="nf-progress-fill"></div></div>' : "") +
      '</div>';

    bindImgFallback(card);

    card.addEventListener("click", function () {
      if (options.isHistory) {
        openVodModal(cardData, cardData.epIdx || 0);
      } else if (cardData.vod_play_url) {
        openVodModal(cardData, 0);
      } else if (options.isDiscover || cardData.fromDouban) {
        openHotCardAndResolve(cardData);
      } else {
        openVodModal(cardData, 0);
      }
    });
    return card;
  }

  function renderHeroSlide(idx) {
    if (!state.heroSlides.length) return;
    state.heroIndex = ((idx % state.heroSlides.length) + state.heroSlides.length) % state.heroSlides.length;
    var item = state.heroSlides[state.heroIndex];
    var bgImg = byId("heroBgImg");
    var showcaseImg = byId("heroShowcaseImg");
    var coverSrc = proxifyCover(item.cover || "");
    bgImg.classList.remove("img-failed");
    showcaseImg.classList.remove("img-failed");
    bgImg.src = coverSrc;
    showcaseImg.src = coverSrc;
    bgImg.onerror = function () { this.classList.add("img-failed"); };
    showcaseImg.onerror = function () { this.classList.add("img-failed"); };

    byId("heroKickerText").textContent = "今日热播 TOP " + (state.heroIndex + 1);
    byId("heroTitle").textContent = item.title || "";
    var metaParts = [];
    if (item.rating) metaParts.push('<span class="nf-match">豆瓣 ' + escapeHtml(item.rating) + '</span>');
    if (item.year) metaParts.push('<span>' + escapeHtml(item.year) + '</span>');
    if (item.regionLabel) metaParts.push('<span>' + escapeHtml(item.regionLabel) + '</span>');
    if (item.remarks) metaParts.push('<span>' + escapeHtml(item.remarks) + '</span>');
    byId("heroMeta").innerHTML = metaParts.join("<span>&middot;</span>");
    byId("heroSub").textContent = item.subtitle || "点击立即播放，自动匹配多线路高清片源并支持国语 / 原声切换";

    var dotsBox = byId("heroDots");
    dotsBox.innerHTML = "";
    state.heroSlides.forEach(function (_s, dIdx) {
      var dot = document.createElement("button");
      dot.type = "button";
      dot.className = "nf-hero-dot" + (dIdx === state.heroIndex ? " active" : "");
      dot.addEventListener("click", function () {
        renderHeroSlide(dIdx);
        restartHeroTimer();
      });
      dotsBox.appendChild(dot);
    });
  }

  function restartHeroTimer() {
    if (state.heroTimer) {
      clearInterval(state.heroTimer);
      state.heroTimer = null;
    }
    if (state.heroSlides.length > 1) {
      state.heroTimer = setInterval(function () {
        if (state.view === "home" && !byId("playerModal").classList.contains("open")) {
          renderHeroSlide(state.heroIndex + 1);
        }
      }, 7000);
    }
  }

  function createSwimlane(id, title, items, opts) {
    var options = opts || {};
    var sec = document.createElement("div");
    sec.className = "nf-row";
    sec.id = id;

    var head = document.createElement("div");
    head.className = "nf-row-head";

    var titleBtn = document.createElement("button");
    titleBtn.type = "button";
    titleBtn.className = "nf-row-title-btn";
    titleBtn.innerHTML =
      '<span>' + escapeHtml(title) + '</span>' +
      (options.onExplore ? '<span class="nf-explore">探索全部 &rsaquo;</span>' : "");
    if (options.onExplore) {
      titleBtn.addEventListener("click", options.onExplore);
    }
    head.appendChild(titleBtn);

    if (options.clearAction) {
      var clrBtn = document.createElement("button");
      clrBtn.type = "button";
      clrBtn.className = "nf-row-action";
      clrBtn.textContent = "清空记录";
      clrBtn.addEventListener("click", options.clearAction);
      head.appendChild(clrBtn);
    }

    var box = document.createElement("div");
    box.className = "nf-scroller-box";
    var scroller = document.createElement("div");
    scroller.className = "nf-scroller";

    items.forEach(function (item, idx) {
      if (options.isTop10) {
        var wrap = document.createElement("div");
        wrap.className = "nf-top10-item";
        var num = document.createElement("div");
        num.className = "nf-top10-num";
        num.textContent = String(idx + 1);
        wrap.appendChild(num);
        var card = createPosterCard(item, { isDiscover: true });
        wrap.appendChild(card);
        wrap.addEventListener("click", function (ev) {
          if (ev.target === wrap || ev.target === num) {
            card.click();
          }
        });
        scroller.appendChild(wrap);
      } else {
        var subOv = options.isHistory ? ("续播：" + (item.epName || "第1集")) : "";
        scroller.appendChild(createPosterCard(item, {
          isDiscover: !options.isHistory,
          isHistory: options.isHistory,
          subOverride: subOv
        }));
      }
    });

    var leftBtn = document.createElement("button");
    leftBtn.type = "button";
    leftBtn.className = "nf-paddle left";
    leftBtn.innerHTML = "&lsaquo;";
    leftBtn.addEventListener("click", function () {
      scroller.scrollBy({ left: -Math.max(300, scroller.clientWidth * 0.8), behavior: "smooth" });
    });

    var rightBtn = document.createElement("button");
    rightBtn.type = "button";
    rightBtn.className = "nf-paddle right";
    rightBtn.innerHTML = "&rsaquo;";
    rightBtn.addEventListener("click", function () {
      scroller.scrollBy({ left: Math.max(300, scroller.clientWidth * 0.8), behavior: "smooth" });
    });

    box.appendChild(leftBtn);
    box.appendChild(scroller);
    box.appendChild(rightBtn);
    sec.appendChild(head);
    sec.appendChild(box);
    return sec;
  }

  function renderHistoryRowInHome() {
    var container = byId("homeRows");
    if (!container) return;
    var old = byId("rowContinueWatching");
    if (old && old.parentNode) old.parentNode.removeChild(old);
    var hist = loadHistory();
    if (!hist.length) return;
    var rowEl = createSwimlane("rowContinueWatching", "继续观看", hist, {
      isHistory: true,
      clearAction: function () {
        localStorage.removeItem(HISTORY_KEY);
        renderHistoryRowInHome();
      }
    });
    container.insertBefore(rowEl, container.firstChild);
  }

  async function fetchDiscoverSafe(qs) {
    try {
      var r = await fetch(BASE + "/discover/hot?" + qs);
      if (!r.ok) return [];
      var d = await r.json();
      return d.items || [];
    } catch (e) {
      return [];
    }
  }

  async function loadHomeView() {
    if (state.homeLoaded) {
      renderHistoryRowInHome();
      return;
    }
    var container = byId("homeRows");
    var loadingHint = byId("homeLoadingHint");

    var rowDefs = [
      { id: "rowTop10", title: "今日热播 Top 10", qs: "kind=tv&region=all&year=all&sort=hot", isTop10: true, targetView: "tv" },
      { id: "rowNetflix", title: "Netflix 奈飞精选", qs: "kind=streaming&sub=netflix&sort=hot", targetView: "streaming", sub: "netflix" },
      { id: "rowTencent", title: "腾讯视频热播", qs: "kind=cn_platform&sub=tencent&sort=hot", targetView: "cn_platform", sub: "tencent" },
      { id: "rowMango", title: "芒果TV热播", qs: "kind=cn_platform&sub=mango&sort=hot", targetView: "cn_platform", sub: "mango" },
      { id: "rowYouku", title: "优酷热播", qs: "kind=cn_platform&sub=youku&sort=hot", targetView: "cn_platform", sub: "youku" },
      { id: "rowIqiyi", title: "爱奇艺热播", qs: "kind=cn_platform&sub=iqiyi&sort=hot", targetView: "cn_platform", sub: "iqiyi" },
      { id: "rowDisney", title: "Disney+ 迪士尼与海外热剧", qs: "kind=streaming&sub=disney&sort=hot", targetView: "streaming", sub: "disney" },
      { id: "rowVariety", title: "热门综艺推荐", qs: "kind=variety&region=all&year=all&sort=hot", targetView: "variety" },
      { id: "rowMovies", title: "热门电影推荐", qs: "kind=movie&region=all&year=all&sort=hot", targetView: "movie" },
      { id: "rowKidsEn", title: "儿童动画 · 英文启蒙与迪士尼", qs: "kind=kids&sub=en&sort=hot", targetView: "kids", sub: "en" },
      { id: "rowKidsPhonics", title: "儿童英文儿歌与自然拼读", qs: "kind=kids&sub=phonics&sort=hot", targetView: "kids", sub: "phonics" },
      { id: "rowAnime", title: "热门动漫追番", qs: "kind=anime&region=all&year=all&sort=hot", targetView: "anime" }
    ];

    var heroBatch = await Promise.all(
      rowDefs.slice(0, 2).map(function (def) { return fetchDiscoverSafe(def.qs); })
    );
    state.homeLoaded = true;
    if (loadingHint) loadingHint.remove();
    container.innerHTML = "";
    renderHistoryRowInHome();

    var topItems = heroBatch[0] || [];
    if (topItems.length) {
      state.heroSlides = topItems.slice(0, 5);
      renderHeroSlide(0);
      restartHeroTimer();
    }

    function appendHomeRows(defs, results) {
      defs.forEach(function (def, idx) {
        var list = results[idx] || [];
        if (!list.length) return;
        var shown = def.isTop10 ? list.slice(0, 10) : list.slice(0, 16);
        var rowEl = createSwimlane(def.id, def.title, shown, {
          isTop10: Boolean(def.isTop10),
          onExplore: function () {
            if (def.targetView === "streaming" && def.sub) state.streamSub = def.sub;
            if (def.targetView === "kids" && def.sub) state.kidsSub = def.sub;
            if (def.targetView === "cn_platform" && def.sub) state.cnPlatSub = def.sub;
            navigateView(def.targetView, true);
          }
        });
        container.appendChild(rowEl);
      });
    }

    appendHomeRows(rowDefs.slice(0, 2), heroBatch);
    await new Promise(function (r) { setTimeout(r, 180); });
    var midResults = await Promise.all(
      rowDefs.slice(2, 6).map(function (def) { return fetchDiscoverSafe(def.qs); })
    );
    appendHomeRows(rowDefs.slice(2, 6), midResults);
    await new Promise(function (r) { setTimeout(r, 180); });
    var restResults = await Promise.all(
      rowDefs.slice(6).map(function (def) { return fetchDiscoverSafe(def.qs); })
    );
    appendHomeRows(rowDefs.slice(6), restResults);
  }

  function syncFilterControlsUI() {
    var v = state.view;
    var isSearch = Boolean(state.wd);
    byId("browseTitle").textContent = isSearch
      ? "搜索「" + state.wd + "」"
      : (VIEW_TITLES[v] || "精选片单");

    byId("catSelect").classList.toggle("hidden", isSearch || v !== "library");
    byId("kidsSubSelect").classList.toggle("hidden", isSearch || v !== "kids");
    byId("streamSubSelect").classList.toggle("hidden", isSearch || v !== "streaming");
    byId("cnPlatSubSelect").classList.toggle("hidden", isSearch || v !== "cn_platform");
    byId("regionSelect").classList.toggle("hidden", v === "kids" || v === "streaming" || v === "cn_platform");
    byId("yearSelect").classList.toggle("hidden", v === "kids");
    byId("kidsQuickChips").classList.toggle("hidden", isSearch || v !== "kids");

    byId("catSelect").value = state.tid;
    byId("kidsSubSelect").value = state.kidsSub;
    byId("streamSubSelect").value = state.streamSub;
    byId("cnPlatSubSelect").value = state.cnPlatSub;
    byId("regionSelect").value = state.region;
    byId("yearSelect").value = state.year;
    byId("sortSelect").value = state.sort;

    var hasActiveFilter =
      state.tid !== "" ||
      state.region !== "all" ||
      state.year !== "all" ||
      state.sort !== "hot" ||
      (v === "kids" && state.kidsSub !== "all") ||
      (v === "streaming" && state.streamSub !== "all");
    byId("resetFilterBtn").classList.toggle("hidden", !hasActiveFilter);
  }

  async function loadBrowseGrid() {
    var grid = byId("vodGrid");
    var status = byId("vodStatus");
    var pager = byId("vodPager");
    grid.innerHTML = "";
    pager.classList.add("hidden");
    syncFilterControlsUI();

    var useLibraryMode = Boolean(state.wd) || state.view === "library";

    if (!useLibraryMode) {
      status.textContent = "正在加载筛选结果...";
      try {
        var subParam = state.view === "kids"
          ? state.kidsSub
          : (state.view === "streaming"
            ? state.streamSub
            : (state.view === "cn_platform" ? state.cnPlatSub : "all"));
        var dUrl =
          BASE +
          "/discover/hot?kind=" + encodeURIComponent(state.view) +
          "&sub=" + encodeURIComponent(subParam) +
          "&region=" + encodeURIComponent(state.region) +
          "&year=" + encodeURIComponent(state.year) +
          "&sort=" + encodeURIComponent(state.sort) +
          "&pg=" + encodeURIComponent(state.pg);
        var resp = await fetch(dUrl);
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        var data = await resp.json();
        var items = data.items || [];
        state.hasMore = Boolean(data.hasMore);
        state.totalKnown = Boolean(data.totalKnown);
        state.totalCount = Number(data.total || 0);
        state.pageCount = Math.max(state.pg, Number(data.pageCount || 1));

        if (!items.length) {
          if (state.pg > 1) {
            status.textContent = "已浏览至最后一页，可点击「上一页」返回，或切换其他筛选条件。";
            byId("pageLabel").textContent = "第 " + state.pg + " 页（已到末尾）";
            byId("prevPageBtn").disabled = false;
            byId("nextPageBtn").disabled = true;
            pager.classList.remove("hidden");
            return;
          }
          status.textContent = "当前筛选条件下暂无片单，可点击右上角「重置筛选」或切换「全部片源」。";
          return;
        }
        status.textContent = "";
        items.forEach(function (it) {
          grid.appendChild(createPosterCard(it, { isDiscover: true, isGrid: true }));
        });
        if (state.totalKnown) {
          byId("pageLabel").textContent =
            "第 " + state.pg + " / " + state.pageCount + " 页" +
            (state.totalCount > 0 ? "（共 " + state.totalCount + " 部）" : "");
        } else if (state.hasMore) {
          byId("pageLabel").textContent = "第 " + state.pg + " 页 · 更多片源请翻页";
        } else {
          byId("pageLabel").textContent = "第 " + state.pg + " 页（已到末尾）";
        }
        byId("prevPageBtn").disabled = state.pg <= 1;
        byId("nextPageBtn").disabled = !(state.hasMore || state.pg < state.pageCount);
        pager.classList.remove("hidden");
      } catch (err) {
        status.textContent = "加载失败（" + err.message + "），请切换「全部片源」。";
      }
      return;
    }

    status.textContent = state.wd ? "正在全库搜索「" + state.wd + "」..." : "正在加载全部片源...";
    try {
      var isMultiPageFilter = !state.wd && (state.region !== "all" || state.year !== "all");
      var rawList = [];
      var rawPageCount = 1;

      if (isMultiPageFilter) {
        var basePg = (state.pg - 1) * 3 + 1;
        var pageNums = [basePg, basePg + 1, basePg + 2];
        var batch = await Promise.all(
          pageNums.map(function (pNum) {
            var qPart = "ac=detail&pg=" + encodeURIComponent(pNum) + (state.tid ? "&t=" + encodeURIComponent(state.tid) : "");
            return fetchVodApi(qPart).catch(function () { return null; });
          })
        );
        batch.forEach(function (res) {
          if (res && Array.isArray(res.list)) {
            rawList = rawList.concat(res.list);
            rawPageCount = Math.max(rawPageCount, Number(res.pagecount || 1));
          }
        });
        state.pageCount = Math.max(1, Math.ceil(rawPageCount / 3));
      } else {
        var q = "ac=detail&pg=" + encodeURIComponent(state.pg);
        if (state.wd) {
          q += "&wd=" + encodeURIComponent(state.wd);
        } else if (state.tid) {
          q += "&t=" + encodeURIComponent(state.tid);
        }
        var rawData = await fetchVodApi(q);
        rawList = rawData.list || [];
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
      }

      state.totalKnown = true;
      state.hasMore = state.pg < state.pageCount;

      var filtered = rawList.filter(function (it) {
        if (state.region !== "all" && clientRegionBucket(it.vod_area, it.type_name) !== state.region) return false;
        if (!clientMatchesYear(it.vod_year, state.year)) return false;
        return true;
      });
      filtered = clientRankMacCms(filtered, state.sort);

      if (!filtered.length) {
        status.textContent = state.wd
          ? "未找到与「" + state.wd + "」相关的片源，可尝试重置筛选或在右上角换源。"
          : "当前页暂无匹配筛选条件的结果，可翻下一页或点击「重置筛选」。";
        if (state.pg < state.pageCount) {
          byId("pageLabel").textContent = "第 " + state.pg + " / " + state.pageCount + " 页";
          byId("prevPageBtn").disabled = state.pg <= 1;
          byId("nextPageBtn").disabled = false;
          pager.classList.remove("hidden");
        }
        return;
      }

      status.textContent = "";
      filtered.forEach(function (it) {
        grid.appendChild(createPosterCard(it, { isDiscover: false, isGrid: true }));
      });
      byId("pageLabel").textContent = "第 " + state.pg + " / " + state.pageCount + " 页";
      byId("prevPageBtn").disabled = state.pg <= 1;
      byId("nextPageBtn").disabled = !(state.hasMore || state.pg < state.pageCount);
      pager.classList.remove("hidden");
    } catch (err2) {
      status.textContent = "加载失败（" + err2.message + "），可在右上角切换备用片源线路。";
    }
  }

  function updateNavbarScroll() {
    var nav = byId("nfNav");
    if (!nav) return;
    var solid = state.view !== "home" || window.scrollY > 24;
    nav.classList.toggle("scrolled", solid);
  }

  function navigateView(viewName, keepSubFilters) {
    state.view = viewName;
    state.pg = 1;
    if (viewName !== "home" && viewName !== "live") {
      state.previousBrowseView = viewName;
    }
    if (!keepSubFilters) {
      state.wd = "";
      byId("searchInput").value = "";
      byId("searchBox").classList.remove("has-val");
    }

    var links = byId("navLinks").querySelectorAll(".nf-nav-link");
    for (var i = 0; i < links.length; i++) {
      links[i].classList.toggle("active", links[i].getAttribute("data-view") === viewName);
    }

    byId("homeView").classList.toggle("hidden", viewName !== "home");
    byId("browseView").classList.toggle("hidden", viewName === "home" || viewName === "live");
    byId("liveView").classList.toggle("hidden", viewName !== "live");
    updateNavbarScroll();

    if (viewName === "home") {
      loadHomeView();
    } else if (viewName === "live") {
      loadLiveChannels();
    } else {
      if (viewName === "library") loadCategories();
      loadBrowseGrid();
    }
    window.scrollTo(0, 0);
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
    var target = String(title || "").replace(/[\\s：:·\\-]/g, "").toLowerCase();
    var scored = [];
    items.forEach(function (it) {
      var rawName = String(it.vod_name || "");
      var cand = rawName.replace(/[\\s：:·\\-]/g, "").toLowerCase();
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
    document.body.style.overflow = "hidden";
    if (byId("versionSection")) byId("versionSection").classList.add("hidden");
    byId("modalTitle").textContent = title;
    if (byId("modalEpPill")) {
      byId("modalEpPill").textContent = "";
      byId("modalEpPill").classList.add("hidden");
    }
    if (byId("theaterInfoTitle")) byId("theaterInfoTitle").textContent = title;
    if (byId("theaterMetaRow")) byId("theaterMetaRow").innerHTML = "";
    if (byId("theaterCastLine")) {
      byId("theaterCastLine").textContent = "";
      byId("theaterCastLine").classList.add("hidden");
    }
    if (byId("episodeCountBadge")) byId("episodeCountBadge").textContent = "";
    if (byId("nextEpBtn")) byId("nextEpBtn").classList.add("hidden");
    byId("episodeHeader").textContent = "选集";
    byId("episodeGrid").innerHTML = "";
    byId("vodDesc").textContent = "";
    byId("playerModal").classList.add("open");
    resetPlayerHelper(false, "正在从健康片源中自动匹配播放地址与国语 / 原声版本...");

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
    function loadScriptSrc(src) {
      return new Promise(function (resolve, reject) {
        var s = document.createElement("script");
        s.src = src;
        s.onload = function () { resolve(window.Hls); };
        s.onerror = function () { reject(new Error("script error")); };
        document.head.appendChild(s);
      });
    }
    state.hlsLoadPromise = loadScriptSrc("https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js")
      .catch(function () {
        return loadScriptSrc("https://unpkg.com/hls.js@1/dist/hls.min.js");
      })
      .catch(function () {
        state.hlsLoadPromise = null;
        throw new Error("hls.js 加载失败");
      });
    return state.hlsLoadPromise;
  }

  function resetPlayerHelper(isWarn, text) {
    var helper = byId("playerHelper");
    var hintEl = byId("playerHintText");
    if (!helper || !hintEl) return;
    if (state.helperTimer) {
      clearTimeout(state.helperTimer);
      state.helperTimer = null;
    }
    if (!text) {
      hintEl.textContent = "";
      helper.className = "player-helper hidden";
      return;
    }
    hintEl.textContent = text;
    if (isWarn) {
      helper.className = "player-helper warn";
    } else {
      helper.className = "player-helper";
      state.helperTimer = setTimeout(function () {
        if (!helper.classList.contains("warn")) {
          helper.className = "player-helper hidden";
        }
      }, 2600);
    }
  }

  function clearStallWatchdog() {
    if (state.stallTimer) {
      clearTimeout(state.stallTimer);
      state.stallTimer = null;
    }
  }

  function clearPlaybackTimers() {
    stopBackgroundPrefetch();
    if (state.bufferTimer) {
      clearInterval(state.bufferTimer);
      state.bufferTimer = null;
    }
    clearStallWatchdog();
    if (state.prewarmTimer) {
      clearTimeout(state.prewarmTimer);
      state.prewarmTimer = null;
    }
    if (state.helperTimer) {
      clearTimeout(state.helperTimer);
      state.helperTimer = null;
    }
  }

  var VOD_CACHE_NAME = "cinema-vod-seg-v1";
  var MAX_SEG_CACHE_BYTES = IS_MOBILE ? (250 * 1024 * 1024) : (1300 * 1024 * 1024);
  var MAX_MEM_FALLBACK_BYTES = IS_MOBILE ? (64 * 1024 * 1024) : (260 * 1024 * 1024);
  var segCachePromise = null;
  var segMetaByUrl = new Map();
  var segMemStore = new Map();
  var totalTrackedCacheBytes = 0;

  function getDiskCache() {
    if (typeof window === "undefined" || !window.caches || typeof window.caches.open !== "function") {
      return Promise.resolve(null);
    }
    if (!segCachePromise) {
      segCachePromise = window.caches.open(VOD_CACHE_NAME).catch(function () {
        return null;
      });
    }
    return segCachePromise;
  }

  async function readCachedSegment(url) {
    if (segMemStore.has(url)) {
      return segMemStore.get(url);
    }
    try {
      var cache = await getDiskCache();
      if (!cache) return null;
      var resp = await cache.match(url);
      if (!resp) return null;
      return await resp.arrayBuffer();
    } catch (e) {
      return null;
    }
  }

  async function hasCachedSegment(url) {
    if (segMetaByUrl.has(url) || segMemStore.has(url)) return true;
    try {
      var cache = await getDiskCache();
      if (!cache) return false;
      var resp = await cache.match(url);
      return Boolean(resp);
    } catch (e) {
      return false;
    }
  }

  async function writeCachedSegment(url, arrayBuf, groupUrl) {
    if (!url || !arrayBuf || !arrayBuf.byteLength) return false;
    var size = arrayBuf.byteLength;
    var prev = segMetaByUrl.get(url);
    if (prev) {
      totalTrackedCacheBytes = Math.max(0, totalTrackedCacheBytes - (prev.bytes || 0));
    }
    segMetaByUrl.set(url, { group: groupUrl || "", bytes: size, ts: Date.now() });
    totalTrackedCacheBytes += size;

    try {
      var cache = await getDiskCache();
      if (cache) {
        var cloned = arrayBuf.slice ? arrayBuf.slice(0) : arrayBuf;
        await cache.put(
          url,
          new Response(cloned, {
            status: 200,
            headers: { "Content-Type": "video/mp2t" }
          })
        );
        return true;
      }
    } catch (e) {
      if (e && e.name === "QuotaExceededError" && state.prefetchProgress) {
        state.prefetchProgress.capped = true;
      }
      return false;
    }

    // In-memory fallback only when CacheStorage is unavailable (e.g. private browsing)
    try {
      if (segMemStore.has(url)) segMemStore.delete(url);
      segMemStore.set(url, arrayBuf.slice ? arrayBuf.slice(0) : arrayBuf);
      var memBytes = 0;
      segMemStore.forEach(function (buf) { memBytes += (buf && buf.byteLength) || 0; });
      if (memBytes > MAX_MEM_FALLBACK_BYTES) {
        var iter = segMemStore.keys();
        while (memBytes > MAX_MEM_FALLBACK_BYTES) {
          var oldest = iter.next();
          if (oldest.done) break;
          var ob = segMemStore.get(oldest.value);
          segMemStore.delete(oldest.value);
          memBytes -= (ob && ob.byteLength) || 0;
        }
      }
      return true;
    } catch (e2) {
      return false;
    }
  }

  async function pruneCachedEpisodes(keepGroupsArray) {
    var keepSet = new Set((keepGroupsArray || []).filter(Boolean));
    var keepUrls = new Set();
    var newTotal = 0;
    segMetaByUrl.forEach(function (meta, urlKey) {
      if (keepSet.has(meta.group)) {
        keepUrls.add(urlKey);
        newTotal += (meta.bytes || 0);
      } else {
        segMetaByUrl.delete(urlKey);
        segMemStore.delete(urlKey);
      }
    });
    totalTrackedCacheBytes = newTotal;

    try {
      var cache = await getDiskCache();
      if (cache && typeof cache.keys === "function") {
        var reqs = await cache.keys();
        for (var i = 0; i < reqs.length; i++) {
          var rUrl = reqs[i] && reqs[i].url;
          if (rUrl && !keepUrls.has(rUrl)) {
            await cache.delete(reqs[i]).catch(function () {});
          }
        }
      }
    } catch (e) {}
  }

  function parseM3u8Text(text, baseUrl) {
    var lines = String(text || "").replace(/\\r\\n/g, "\\n").replace(/\\r/g, "\\n").split("\\n");
    var isMaster = false;
    var subPlaylistUrl = "";
    var segments = [];
    var seen = new Set();
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      if (line.indexOf("#EXT-X-STREAM-INF") === 0) {
        isMaster = true;
        continue;
      }
      if (line.indexOf("#EXT-X-MAP") === 0) {
        var mm = /URI="([^"]+)"/i.exec(line);
        if (mm && mm[1]) {
          try {
            var mapAbs = new URL(mm[1], baseUrl).href;
            if (!seen.has(mapAbs)) {
              seen.add(mapAbs);
              segments.push(mapAbs);
            }
          } catch (e) {}
        }
        continue;
      }
      if (line.charAt(0) === "#") continue;
      try {
        var abs = new URL(line, baseUrl).href;
        if (isMaster && !subPlaylistUrl) {
          subPlaylistUrl = abs;
        } else if (!isMaster && !seen.has(abs)) {
          seen.add(abs);
          segments.push(abs);
        }
      } catch (e2) {}
    }
    return { isMaster: isMaster, subPlaylistUrl: subPlaylistUrl, segments: segments };
  }

  async function resolveEpisodeSegments(epUrl, signal) {
    if (!epUrl) return [];
    try {
      var resp = await fetch(epUrl, { signal: signal });
      if (!resp.ok) return [];
      var text = await resp.text();
      var parsed = parseM3u8Text(text, resp.url || epUrl);
      if (parsed.isMaster && parsed.subPlaylistUrl) {
        var subResp = await fetch(parsed.subPlaylistUrl, { signal: signal });
        if (!subResp.ok) return [];
        var subText = await subResp.text();
        var subParsed = parseM3u8Text(subText, subResp.url || parsed.subPlaylistUrl);
        return subParsed.segments || [];
      }
      return parsed.segments || [];
    } catch (e) {
      return [];
    }
  }

  function createCachedFragLoader(BaseLoader) {
    return function CachedFragLoader(config) {
      var self = this;
      this._base = new BaseLoader(config);
      this.stats = this._base.stats;
      this.context = null;
      this._aborted = false;

      this.destroy = function () {
        this._aborted = true;
        if (this._base && typeof this._base.destroy === "function") {
          this._base.destroy();
        }
      };

      this.abort = function () {
        this._aborted = true;
        if (this._base && typeof this._base.abort === "function") {
          this._base.abort();
        }
      };

      this.getCacheAge = function () {
        return (this._base && typeof this._base.getCacheAge === "function")
          ? this._base.getCacheAge()
          : null;
      };

      this.getResponseHeader = function (name) {
        return (this._base && typeof this._base.getResponseHeader === "function")
          ? this._base.getResponseHeader(name)
          : null;
      };

      this.load = function (context, loadCfg, callbacks) {
        self.context = context;
        self._aborted = false;
        var canUseCache =
          context &&
          context.url &&
          context.responseType === "arraybuffer" &&
          !context.rangeStart &&
          !context.rangeEnd;

        if (!canUseCache) {
          self._base.load(context, loadCfg, callbacks);
          return;
        }

        readCachedSegment(context.url).then(function (buf) {
          if (self._aborted) return;
          if (buf && buf.byteLength) {
            var nowTs = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
            var hitStats = self.stats || {};
            hitStats.aborted = false;
            hitStats.loaded = buf.byteLength;
            hitStats.total = buf.byteLength;
            hitStats.chunkCount = 1;
            if (!hitStats.loading) hitStats.loading = { start: 0, first: 0, end: 0 };
            hitStats.loading.start = nowTs;
            hitStats.loading.first = nowTs;
            hitStats.loading.end = nowTs + 1;
            if (callbacks && typeof callbacks.onSuccess === "function") {
              callbacks.onSuccess({ url: context.url, data: buf }, hitStats, context, null);
            }
            return;
          }

          var wrappedCallbacks = Object.assign({}, callbacks, {
            onSuccess: function (response, stats, ctx, netDetails) {
              if (self._aborted) return;
              if (callbacks && typeof callbacks.onSuccess === "function") {
                callbacks.onSuccess(response, stats, ctx, netDetails);
              }
              if (response && response.data && response.data.byteLength && state.currentStreamUrl) {
                writeCachedSegment(context.url, response.data, state.currentStreamUrl);
              }
            }
          });
          self._base.load(context, loadCfg, wrappedCallbacks);
        });
      };
    };
  }

  function stopBackgroundPrefetch() {
    state.prefetchRunId += 1;
    if (state.prefetchAbort) {
      try { state.prefetchAbort.abort(); } catch (e) {}
      state.prefetchAbort = null;
    }
    state.prefetchProgress = null;
  }

  function getAheadBufferedSec() {
    var video = byId("videoEl");
    if (!video || !video.buffered || !video.buffered.length) return 0;
    var cur = Number(video.currentTime || 0);
    var aheadSec = 0;
    for (var i = 0; i < video.buffered.length; i++) {
      if (cur >= video.buffered.start(i) - 1.5 && cur <= video.buffered.end(i) + 1.5) {
        var diff = Math.round(video.buffered.end(i) - cur);
        if (diff > aheadSec) aheadSec = diff;
      }
    }
    return aheadSec;
  }

  async function startBackgroundEpisodePrefetch(curEpUrl, nextEpUrl) {
    stopBackgroundPrefetch();
    if (state.isCurrentLive || !curEpUrl) return;

    var myRun = state.prefetchRunId;
    var ac = typeof AbortController !== "undefined" ? new AbortController() : null;
    state.prefetchAbort = ac;
    var signal = ac ? ac.signal : undefined;
    var prog = {
      curDone: 0,
      curTotal: 0,
      nextDone: 0,
      nextTotal: 0,
      hasNext: Boolean(nextEpUrl),
      active: true,
      capped: false
    };
    state.prefetchProgress = prog;

    await pruneCachedEpisodes([curEpUrl, nextEpUrl].filter(Boolean));
    if (myRun !== state.prefetchRunId) return;

    var waitStart = Date.now();
    while (myRun === state.prefetchRunId) {
      var v = byId("videoEl");
      if (!v) return;
      if (getAheadBufferedSec() >= 20 || (Date.now() - waitStart >= 4000 && !v.paused)) {
        break;
      }
      await new Promise(function (r) { setTimeout(r, 600); });
    }
    if (myRun !== state.prefetchRunId) return;

    async function downloadSegmentQueue(segUrls, orderedIndices, groupUrl, onTick, concurrency) {
      var total = segUrls.length;
      if (!total) return true;
      var cursor = 0;
      var done = 0;
      var consecutiveFails = 0;
      var abortedOrFailed = false;
      onTick(0, total);

      async function worker() {
        while (myRun === state.prefetchRunId && !abortedOrFailed) {
          if (totalTrackedCacheBytes >= MAX_SEG_CACHE_BYTES) {
            prog.capped = true;
            abortedOrFailed = true;
            break;
          }
          var vNow = byId("videoEl");
          if (vNow && (vNow.seeking || (!vNow.ended && !vNow.paused && getAheadBufferedSec() < 15))) {
            await new Promise(function (r) { setTimeout(r, 700); });
            continue;
          }
          var pos = cursor;
          if (pos >= orderedIndices.length) break;
          cursor += 1;
          var segUrl = segUrls[orderedIndices[pos]];
          if (!segUrl) {
            done += 1;
            onTick(done, total);
            continue;
          }
          if (await hasCachedSegment(segUrl)) {
            consecutiveFails = 0;
            done += 1;
            onTick(done, total);
            continue;
          }
          try {
            var segResp = await fetch(segUrl, { mode: "cors", signal: signal });
            if (myRun !== state.prefetchRunId) return;
            if (!segResp.ok) {
              consecutiveFails += 1;
              if (consecutiveFails >= 4) {
                abortedOrFailed = true;
                break;
              }
              continue;
            }
            var buf = await segResp.arrayBuffer();
            if (myRun !== state.prefetchRunId) return;
            var okWrite = await writeCachedSegment(segUrl, buf, groupUrl);
            consecutiveFails = 0;
            done += 1;
            onTick(done, total);
            if (!okWrite && prog.capped) {
              abortedOrFailed = true;
              break;
            }
          } catch (err) {
            if (myRun !== state.prefetchRunId) return;
            consecutiveFails += 1;
            if (consecutiveFails >= 4) {
              abortedOrFailed = true;
              break;
            }
          }
        }
      }

      var workers = [];
      var wCount = Math.max(1, Math.min(concurrency || 1, orderedIndices.length));
      for (var w = 0; w < wCount; w++) {
        workers.push(worker());
      }
      await Promise.all(workers);
      return !abortedOrFailed && !prog.capped;
    }

    var conc = IS_MOBILE ? 1 : 2;
    var curSegs = await resolveEpisodeSegments(curEpUrl, signal);
    if (myRun !== state.prefetchRunId || !curSegs.length) {
      prog.active = false;
      updateBufferBadge();
      return;
    }

    var vEl = byId("videoEl");
    var ratio = (vEl && isFinite(vEl.duration) && vEl.duration > 0)
      ? Math.max(0, Math.min(0.99, Number(vEl.currentTime || 0) / vEl.duration))
      : 0;
    var startIdx = Math.floor(ratio * curSegs.length);
    var curOrder = [];
    for (var i = startIdx; i < curSegs.length; i++) curOrder.push(i);
    for (var j = 0; j < startIdx; j++) curOrder.push(j);

    var phase1Ok = await downloadSegmentQueue(
      curSegs,
      curOrder,
      curEpUrl,
      function (d, t) {
        prog.curDone = d;
        prog.curTotal = t;
        updateBufferBadge();
      },
      conc
    );

    if (myRun !== state.prefetchRunId || !phase1Ok || prog.capped || !nextEpUrl) {
      prog.active = false;
      updateBufferBadge();
      return;
    }

    var nextSegs = await resolveEpisodeSegments(nextEpUrl, signal);
    if (myRun !== state.prefetchRunId || !nextSegs.length) {
      prog.active = false;
      updateBufferBadge();
      return;
    }

    var nextOrder = [];
    for (var k = 0; k < nextSegs.length; k++) nextOrder.push(k);

    await downloadSegmentQueue(
      nextSegs,
      nextOrder,
      nextEpUrl,
      function (d, t) {
        prog.nextDone = d;
        prog.nextTotal = t;
        updateBufferBadge();
      },
      conc
    );

    if (myRun === state.prefetchRunId) {
      prog.active = false;
      updateBufferBadge();
    }
  }

  function updateModeToggleUi() {
    var btn = byId("togglePlayerModeBtn");
    if (!btn) return;
    if (state.activeEngine === "native" || (!state.activeEngine && state.playerMode === "native")) {
      btn.textContent = "AirPlay";
      btn.title = "当前为 Safari 原生播放（支持 AirPlay），点击切换大缓存快进模式";
    } else {
      btn.textContent = "大缓存";
      btn.title = "当前为深度内存预缓存模式，点击切换 Safari 原生 AirPlay";
    }
  }

  function updateBufferBadge() {
    var badge = byId("bufferStatusBadge");
    var video = byId("videoEl");
    if (!badge || !video) return;
    if (!state.activeEngine) {
      badge.className = "buffer-badge";
      badge.innerHTML = '<span class="buffer-dot"></span>缓冲中';
      badge.title = "缓冲检测中...";
      return;
    }
    var aheadSec = getAheadBufferedSec();
    var p = state.activeEngine === "hls" ? state.prefetchProgress : null;
    if (p && p.curTotal > 0) {
      var curPct = Math.min(100, Math.round((p.curDone / p.curTotal) * 100));
      var nextPct = p.nextTotal > 0 ? Math.min(100, Math.round((p.nextDone / p.nextTotal) * 100)) : 0;
      if (curPct >= 100) {
        badge.className = "buffer-badge ready";
        if (p.hasNext && nextPct >= 100) {
          badge.innerHTML = '<span class="buffer-dot"></span>本集+下集 已缓存';
          badge.title = "本集与下一集已全部缓存，任意拖动与自动连播零等待";
        } else if (p.hasNext && p.nextTotal > 0) {
          badge.innerHTML = '<span class="buffer-dot"></span>本集 100% · 下集 ' + nextPct + "%";
          badge.title = "本集已 100% 缓存，正在后台缓存下一集（" + nextPct + "%）";
        } else if (p.capped) {
          badge.innerHTML = '<span class="buffer-dot"></span>本集 100%（已达上限）';
          badge.title = "本集已全部缓存，已达当前设备存储上限";
        } else {
          badge.innerHTML = '<span class="buffer-dot"></span>本集已缓存 100%';
          badge.title = "当前整集已全部缓存，全集任意快进秒开";
        }
        return;
      }
      var readyEnough = aheadSec >= 30 || curPct >= 50;
      badge.className = readyEnough ? "buffer-badge ready" : "buffer-badge";
      if (aheadSec > 0) {
        badge.innerHTML = '<span class="buffer-dot"></span>+' + aheadSec + "s · 本集 " + curPct + "%";
        badge.title = p.capped
          ? ("当前进度前方已缓冲 " + aheadSec + " 秒；后台缓存达设备上限（本集 " + curPct + "%）")
          : ("当前进度前方已缓冲 " + aheadSec + " 秒，正在后台全集缓存（本集 " + curPct + "%）");
      } else {
        badge.innerHTML = '<span class="buffer-dot"></span>缓存中 · 本集 ' + curPct + "%";
        badge.title = "正在加载全集缓存（本集 " + curPct + "%）";
      }
      return;
    }

    if (aheadSec >= 30) {
      badge.className = "buffer-badge ready";
      badge.innerHTML = '<span class="buffer-dot"></span>+' + aheadSec + "s";
      badge.title = "已预缓存 " + aheadSec + " 秒，区间内快进秒开";
    } else if (aheadSec > 0) {
      badge.className = "buffer-badge";
      badge.innerHTML = '<span class="buffer-dot"></span>+' + aheadSec + "s";
      badge.title = "正在预缓存中（+" + aheadSec + "秒）";
    } else {
      badge.className = "buffer-badge";
      badge.innerHTML = '<span class="buffer-dot"></span>缓冲中';
      badge.title = "正在加载视频分片...";
    }
  }

  function updateSkipIntroVisibility() {
    var btn = byId("skipIntroOverlayBtn");
    var v = byId("videoEl");
    if (!btn || !v) return;
    var t = Number(v.currentTime || 0);
    var show = !state.isCurrentLive && Boolean(state.currentVodItem) && !state.skipIntroDismissed && t >= 4 && t <= 120;
    btn.classList.toggle("hidden", !show);
  }

  function updateNextEpButton() {
    var btn = byId("nextEpBtn");
    if (!btn) return;
    var hasNext = Boolean(state.currentVodItem) && (state.currentEpisodeIdx + 1 < state.currentEpisodes.length);
    btn.classList.toggle("hidden", !hasNext);
  }

  function startBufferMonitor() {
    if (state.bufferTimer) clearInterval(state.bufferTimer);
    updateBufferBadge();
    state.bufferTimer = setInterval(updateBufferBadge, 1000);
  }

  function getSelectedRate() {
    var sel = byId("playbackRateSelect");
    var val = sel ? Number(sel.value || 1) : 1;
    return val > 0 ? val : 1;
  }

  function armStallWatchdog() {
    var video = byId("videoEl");
    if (!video || video.paused || video.ended || !state.currentStreamUrl) return;
    clearStallWatchdog();
    state.stallTimer = setTimeout(function () {
      var v = byId("videoEl");
      if (!v || v.paused || v.ended || !state.currentStreamUrl) return;
      if (state.stallRecoverCount >= 3) return;
      state.stallRecoverCount += 1;
      var cur = Number(v.currentTime || 0);
      var nudged = cur + 0.35;
      if (isFinite(v.duration) && v.duration > 0) {
        nudged = Math.min(Math.max(0, v.duration - 0.1), nudged);
      }
      if (state.hlsInstance) {
        try {
          state.hlsInstance.startLoad(cur);
        } catch (e) {}
      }
      try {
        v.currentTime = nudged;
      } catch (e2) {}
      v.play().catch(function () {});
    }, 4500);
  }

  function scheduleNextEpisodePrewarm() {
    if (state.prewarmTimer) {
      clearTimeout(state.prewarmTimer);
      state.prewarmTimer = null;
    }
    if (state.isCurrentLive || !state.currentVodItem) return;
    var nextIdx = state.currentEpisodeIdx + 1;
    if (nextIdx >= state.currentEpisodes.length) return;
    var nextUrl = state.currentEpisodes[nextIdx] && state.currentEpisodes[nextIdx].url;
    if (!nextUrl || nextUrl.indexOf(WORKER_ORIGIN) !== 0 || nextUrl.indexOf("/m3u8") === -1) return;
    if (state.prewarmedUrls[nextUrl]) return;
    state.prewarmTimer = setTimeout(function () {
      state.prewarmedUrls[nextUrl] = true;
      fetch(nextUrl).catch(function () {});
    }, 6000);
  }

  function startNativePlayback(url, resumeAt, hintText) {
    stopBackgroundPrefetch();
    var video = byId("videoEl");
    if (state.hlsInstance) {
      try { state.hlsInstance.destroy(); } catch (e) {}
      state.hlsInstance = null;
    }
    try { video.disableRemotePlayback = false; } catch (e) {}
    state.activeEngine = "native";
    updateModeToggleUi();
    startBufferMonitor();
    resetPlayerHelper(false, hintText || "");
    var onMeta = function () {
      video.removeEventListener("loadedmetadata", onMeta);
      if (resumeAt > 1) {
        try { video.currentTime = resumeAt; } catch (e) {}
      }
      try { video.playbackRate = getSelectedRate(); } catch (e2) {}
    };
    video.addEventListener("loadedmetadata", onMeta);
    video.src = url;
    video.play().catch(function () {});
  }

  async function playStreamUrl(url, titleLabel, opts) {
    var video = byId("videoEl");
    var mySeq = ++state.playSeq;
    clearPlaybackTimers();
    state.stallRecoverCount = 0;
    state.lastProgressTime = -1;
    state.currentStreamUrl = url;
    byId("openIinaStreamBtn").href = "iina://weblink?url=" + encodeURIComponent(url);

    if (state.hlsInstance) {
      try { state.hlsInstance.destroy(); } catch (e) {}
      state.hlsInstance = null;
    }
    video.pause();
    video.removeAttribute("src");
    video.load();
    state.activeEngine = "";
    updateBufferBadge();

    if (titleLabel) {
      byId("modalTitle").textContent = titleLabel;
    }

    var isLive = Boolean((opts && opts.isLive) || !state.currentVodItem);
    var resumeAt = Number((opts && opts.resumeAt) || 0);
    var forceNative = Boolean(opts && opts.forceNative);
    state.isCurrentLive = isLive;

    var nativeHls = video.canPlayType("application/vnd.apple.mpegurl");
    var canNative = nativeHls === "probably" || nativeHls === "maybe";

    if ((isLive && canNative) || (state.playerMode === "native" && canNative) || (forceNative && canNative)) {
      startNativePlayback(
        url,
        resumeAt,
        isLive
          ? "电视直播原生流畅播放中（支持画中画与隔空投送 AirPlay）。"
          : ""
      );
      return;
    }

    var nextEpObj = (!isLive && state.currentVodItem && state.currentEpisodeIdx + 1 < state.currentEpisodes.length)
      ? state.currentEpisodes[state.currentEpisodeIdx + 1]
      : null;
    var nextEpUrl = (nextEpObj && nextEpObj.url) || "";

    resetPlayerHelper(
      false,
      "正在加载全集预缓存引擎（本集 100% + 下一集自动后台缓存，区间内快进秒开）。"
    );
    try {
      var HlsLib = await ensureHlsJs();
      if (mySeq !== state.playSeq) return;
      if (!HlsLib || !HlsLib.isSupported()) {
        if (canNative) {
          startNativePlayback(url, resumeAt, "当前 Safari 版本仅支持原生 HLS，已启用原生播放与防卡顿恢复。");
          return;
        }
        resetPlayerHelper(true, "当前浏览器不支持 MSE HLS，请点击右侧「用 IINA 打开」或改用 Safari。");
        return;
      }

      var hlsConfig = isLive
        ? { enableWorker: true, lowLatencyMode: false, maxBufferLength: 30, backBufferLength: 15 }
        : {
            enableWorker: true,
            lowLatencyMode: false,
            startFragPrefetch: true,
            fLoader: createCachedFragLoader(HlsLib.DefaultConfig.loader),
            maxBufferLength: IS_MOBILE ? 90 : 240,
            maxMaxBufferLength: IS_MOBILE ? 180 : 360,
            maxBufferSize: (IS_MOBILE ? 80 : 240) * 1000 * 1000,
            backBufferLength: IS_MOBILE ? 45 : 90,
            maxBufferHole: 1.5,
            highBufferWatchdogPeriod: 1,
            nudgeOffset: 0.25,
            nudgeMaxRetry: 10,
            fragLoadingTimeOut: 25000,
            fragLoadingMaxRetry: 6,
            fragLoadingRetryDelay: 800,
            manifestLoadingTimeOut: 15000,
            manifestLoadingMaxRetry: 3
          };

      var hls = new HlsLib(hlsConfig);
      state.hlsInstance = hls;
      state.activeEngine = "hls";
      updateModeToggleUi();
      startBufferMonitor();

      hls.loadSource(url);
      hls.attachMedia(video);
      hls.on(HlsLib.Events.MANIFEST_PARSED, function () {
        if (mySeq !== state.playSeq) return;
        if (resumeAt > 1) {
          try { video.currentTime = resumeAt; } catch (e) {}
        }
        try { video.playbackRate = getSelectedRate(); } catch (e2) {}
        video.play().catch(function () {});
        resetPlayerHelper(false, "");
        if (!isLive) {
          startBackgroundEpisodePrefetch(url, nextEpUrl);
        }
      });
      hls.on(HlsLib.Events.ERROR, function (_ev, data) {
        if (mySeq !== state.playSeq) return;
        if (!data || !data.fatal) return;
        if (data.type === HlsLib.ErrorTypes.MEDIA_ERROR && state.stallRecoverCount < 2) {
          state.stallRecoverCount += 1;
          try { hls.recoverMediaError(); } catch (e) {}
          return;
        }
        if (
          data.type === HlsLib.ErrorTypes.NETWORK_ERROR &&
          data.details === "fragLoadTimeOut" &&
          state.stallRecoverCount < 1
        ) {
          state.stallRecoverCount += 1;
          try { hls.startLoad(); } catch (e2) {}
          return;
        }
        var curPos = Number(video.currentTime || resumeAt || 0);
        if (canNative) {
          startNativePlayback(
            url,
            curPos,
            "该片源 CDN 限制网页大缓存，已自动切换 Safari 原生播放（进度已保留）。"
          );
          return;
        }
        resetPlayerHelper(
          true,
          "该片源 CDN 拒绝 Chrome 跨域读取；请直接改用 Mac 自带 Safari 播放，或点击右侧「用 IINA 打开」。"
        );
      });
    } catch (err) {
      if (mySeq !== state.playSeq) return;
      if (canNative) {
        startNativePlayback(url, resumeAt, "缓存引擎加载异常，已自动切回 Safari 原生播放（支持 AirPlay）。");
        return;
      }
      resetPlayerHelper(true, "加载播放器失败（" + err.message + "），请改用 Safari 或点击右侧「用 IINA 打开」。");
    }
  }

  function renderEpisodeGrid() {
    var grid = byId("episodeGrid");
    grid.innerHTML = "";
    var useWide = state.currentEpisodes.some(function (ep) {
      return String(ep.name || "").length > 7;
    });
    grid.classList.toggle("ep-grid-wide", useWide);
    state.currentEpisodes.forEach(function (ep, idx) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ep-btn" + (idx === state.currentEpisodeIdx ? " active" : "");
      btn.textContent = ep.name;
      btn.title = ep.name;
      btn.addEventListener("click", function () {
        selectEpisode(idx);
      });
      grid.appendChild(btn);
    });
    updateNextEpButton();
  }

  function selectEpisode(idx) {
    if (!state.currentEpisodes.length) return;
    var safeIdx = Math.max(0, Math.min(idx, state.currentEpisodes.length - 1));
    state.currentEpisodeIdx = safeIdx;
    state.skipIntroDismissed = false;
    updateSkipIntroVisibility();
    var ep = state.currentEpisodes[safeIdx];
    renderEpisodeGrid();
    var activeBtn = byId("episodeGrid").querySelector(".ep-btn.active");
    if (activeBtn && activeBtn.scrollIntoView) {
      try { activeBtn.scrollIntoView({ block: "nearest", behavior: "smooth" }); } catch (e) {}
    }
    var pill = byId("modalEpPill");
    if (state.currentVodItem) {
      if (pill) {
        pill.textContent = ep.name;
        pill.classList.remove("hidden");
      }
      saveHistoryItem(state.currentVodItem, ep.name, safeIdx);
      playStreamUrl(ep.url, state.currentVodItem.vod_name || ep.name);
    } else {
      var chTitle = (byId("theaterInfoTitle") && byId("theaterInfoTitle").textContent) || ep.name;
      if (pill) {
        pill.textContent = ep.name;
        pill.classList.remove("hidden");
      }
      if (byId("vodDesc")) byId("vodDesc").textContent = "当前播放地址：" + ep.url;
      playStreamUrl(ep.url, chTitle, { isLive: true });
    }
  }

  function renderTheaterInfo(item) {
    var titleEl = byId("theaterInfoTitle");
    var metaEl = byId("theaterMetaRow");
    var castEl = byId("theaterCastLine");
    if (titleEl) titleEl.textContent = item.vod_name || "";
    if (metaEl) {
      metaEl.innerHTML = "";
      var score = Number(item.vod_douban_score || item.vod_score || 0);
      if (score > 0) {
        var sc = document.createElement("span");
        sc.className = "theater-score-chip";
        sc.textContent = "豆瓣 " + score.toFixed(1);
        metaEl.appendChild(sc);
      }
      [item.vod_year, item.vod_area, item.vod_remarks || item.type_name].forEach(function (val) {
        var txt = String(val || "").trim();
        if (!txt || txt === "0") return;
        var chip = document.createElement("span");
        chip.className = "theater-meta-chip";
        chip.textContent = txt;
        metaEl.appendChild(chip);
      });
    }
    if (castEl) {
      var parts = [];
      if (item.vod_director) parts.push("导演：" + item.vod_director);
      if (item.vod_actor) parts.push("主演：" + item.vod_actor);
      var castTxt = parts.join(" · ");
      castEl.textContent = castTxt;
      castEl.classList.toggle("hidden", !castTxt);
    }
  }

  function openVodModal(item, startIdx, preserveVersions) {
    document.body.style.overflow = "hidden";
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
    byId("episodeHeader").textContent = "选集";
    if (byId("episodeCountBadge")) {
      byId("episodeCountBadge").textContent = state.currentEpisodes.length + " 集";
    }
    renderTheaterInfo(item);
    var rawDesc = String(item.vod_content || item.vod_blurb || "").replace(/<[^>]+>/g, " ").trim();
    byId("vodDesc").textContent = rawDesc || "暂无简介";
    byId("playerModal").classList.add("open");

    if (!state.currentEpisodes.length) {
      byId("modalTitle").textContent = item.vod_name || "未找到 M3U8 播放地址";
      if (byId("modalEpPill")) {
        byId("modalEpPill").textContent = "";
        byId("modalEpPill").classList.add("hidden");
      }
      byId("episodeGrid").innerHTML = "";
      updateNextEpButton();
      resetPlayerHelper(true, "当前片源未包含可直连的 .m3u8 地址，可切换右侧采集线路试试。");
      return;
    }
    selectEpisode(startIdx || 0);
  }

  function closeModal() {
    state.playSeq += 1;
    clearPlaybackTimers();
    state.activeEngine = "";
    state.currentStreamUrl = "";
    state.skipIntroDismissed = false;
    document.body.style.overflow = "";
    updateBufferBadge();
    if (byId("skipIntroOverlayBtn")) byId("skipIntroOverlayBtn").classList.add("hidden");
    resetPlayerHelper(false, "");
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
            document.body.style.overflow = "hidden";
            state.currentVodItem = null;
            state.currentSearchTitle = "";
            state.currentVersions = [];
            renderVersionGrid();
            if (byId("modalSourceSelect")) byId("modalSourceSelect").style.display = "none";
            state.currentEpisodes = ch.urls.map(function (lineUrl, lIdx) {
              return { name: "线路 " + (lIdx + 1), url: lineUrl };
            });
            state.currentEpisodeIdx = idx;
            byId("episodeHeader").textContent = "直播线路";
            if (byId("episodeCountBadge")) byId("episodeCountBadge").textContent = ch.urls.length + " 条";
            if (byId("theaterInfoTitle")) byId("theaterInfoTitle").textContent = ch.title;
            if (byId("theaterMetaRow")) {
              byId("theaterMetaRow").innerHTML = '<span class="theater-meta-chip">电视直播</span><span class="theater-meta-chip">共 ' + ch.urls.length + ' 条线路</span>';
            }
            if (byId("theaterCastLine")) {
              byId("theaterCastLine").textContent = "";
              byId("theaterCastLine").classList.add("hidden");
            }
            if (byId("modalEpPill")) {
              byId("modalEpPill").textContent = "线路 " + (idx + 1);
              byId("modalEpPill").classList.remove("hidden");
            }
            byId("vodDesc").textContent = "当前播放地址：" + u;
            renderEpisodeGrid();
            byId("playerModal").classList.add("open");
            playStreamUrl(u, ch.title, { isLive: true });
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

  window.addEventListener("scroll", updateNavbarScroll, { passive: true });
  byId("brandHomeBtn").addEventListener("click", function () { navigateView("home"); });
  byId("navLinks").addEventListener("click", function (e) {
    var btn = e.target.closest("button[data-view]");
    if (!btn) return;
    navigateView(btn.getAttribute("data-view"));
  });

  byId("heroPlayBtn").addEventListener("click", function () {
    var item = state.heroSlides[state.heroIndex];
    if (item) openHotCardAndResolve(item);
  });
  byId("heroInfoBtn").addEventListener("click", function () {
    var item = state.heroSlides[state.heroIndex];
    if (item) openHotCardAndResolve(item);
  });

  byId("searchToggleBtn").addEventListener("click", function () {
    var box = byId("searchBox");
    if (!box.classList.contains("open")) {
      box.classList.add("open");
      byId("searchInput").focus();
    } else if (byId("searchInput").value.trim()) {
      triggerSearch();
    } else {
      box.classList.remove("open");
    }
  });

  function triggerSearch() {
    var val = byId("searchInput").value.trim();
    if (!val) {
      if (state.wd) {
        state.wd = "";
        state.pg = 1;
        loadBrowseGrid();
      }
      return;
    }
    state.wd = val;
    state.pg = 1;
    if (state.view === "home" || state.view === "live") {
      navigateView(state.previousBrowseView || "library", true);
    } else {
      loadBrowseGrid();
    }
  }

  byId("searchInput").addEventListener("keydown", function (e) {
    if (e.key === "Enter") triggerSearch();
  });
  byId("searchInput").addEventListener("input", function (e) {
    var val = e.target.value;
    byId("searchBox").classList.toggle("has-val", Boolean(val));
    if (!val && state.wd) {
      state.wd = "";
      state.pg = 1;
      if (state.view !== "home" && state.view !== "live") loadBrowseGrid();
    }
  });
  byId("searchClearBtn").addEventListener("click", function () {
    byId("searchInput").value = "";
    byId("searchBox").classList.remove("has-val");
    if (state.wd) {
      state.wd = "";
      state.pg = 1;
      loadBrowseGrid();
    } else {
      byId("searchBox").classList.remove("open");
    }
  });

  byId("sourceSelect").addEventListener("change", function (e) {
    state.sourceKey = e.target.value || "auto";
    state.tid = "";
    state.pg = 1;
    syncSourceSelects();
    if (state.view === "library") loadCategories();
    if (state.view !== "home" && state.view !== "live") loadBrowseGrid();
  });

  byId("catSelect").addEventListener("change", function (e) {
    state.tid = e.target.value || "";
    state.pg = 1;
    loadBrowseGrid();
  });
  byId("kidsSubSelect").addEventListener("change", function (e) {
    state.kidsSub = e.target.value || "all";
    state.pg = 1;
    loadBrowseGrid();
  });
  byId("streamSubSelect").addEventListener("change", function (e) {
    state.streamSub = e.target.value || "all";
    state.pg = 1;
    loadBrowseGrid();
  });
  byId("cnPlatSubSelect").addEventListener("change", function (e) {
    state.cnPlatSub = e.target.value || "tencent";
    state.pg = 1;
    loadBrowseGrid();
  });
  byId("regionSelect").addEventListener("change", function (e) {
    state.region = e.target.value || "all";
    state.pg = 1;
    loadBrowseGrid();
  });
  byId("yearSelect").addEventListener("change", function (e) {
    state.year = e.target.value || "all";
    state.pg = 1;
    loadBrowseGrid();
  });
  byId("sortSelect").addEventListener("change", function (e) {
    state.sort = e.target.value || "hot";
    state.pg = 1;
    loadBrowseGrid();
  });
  byId("resetFilterBtn").addEventListener("click", function () {
    state.tid = "";
    state.kidsSub = "all";
    state.streamSub = "all";
    state.region = "all";
    state.year = "all";
    state.sort = "hot";
    state.pg = 1;
    loadBrowseGrid();
  });

  byId("kidsQuickChips").addEventListener("click", function (e) {
    var btn = e.target.closest("button[data-quick]");
    if (!btn) return;
    var q = btn.getAttribute("data-quick") || "";
    state.wd = q;
    state.region = "all";
    state.year = "all";
    state.pg = 1;
    byId("searchBox").classList.add("open", "has-val");
    byId("searchInput").value = q;
    loadBrowseGrid();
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

  byId("prevPageBtn").addEventListener("click", function () {
    if (state.pg > 1) { state.pg -= 1; loadBrowseGrid(); window.scrollTo(0, 0); }
  });
  byId("nextPageBtn").addEventListener("click", function () {
    if (state.hasMore || state.pg < state.pageCount) { state.pg += 1; loadBrowseGrid(); window.scrollTo(0, 0); }
  });
  byId("closeModalBtn").addEventListener("click", closeModal);
  if (byId("skipIntroOverlayBtn")) {
    byId("skipIntroOverlayBtn").addEventListener("click", function () {
      state.skipIntroDismissed = true;
      updateSkipIntroVisibility();
      jumpVideoBy(90);
    });
  }
  if (byId("nextEpBtn")) {
    byId("nextEpBtn").addEventListener("click", function () {
      if (state.currentVodItem && state.currentEpisodeIdx + 1 < state.currentEpisodes.length) {
        selectEpisode(state.currentEpisodeIdx + 1);
      }
    });
  }
  function jumpVideoBy(deltaSec) {
    var v = byId("videoEl");
    if (!v || !state.currentStreamUrl) return;
    var target = Number(v.currentTime || 0) + Number(deltaSec || 0);
    if (target < 0) target = 0;
    if (isFinite(v.duration) && v.duration > 0 && target > v.duration - 0.2) {
      target = Math.max(0, v.duration - 0.2);
    }
    try { v.currentTime = target; } catch (e) {}
  }

  var seekBtns = document.querySelectorAll(".player-ctrl-btn[data-seek]");
  for (var si = 0; si < seekBtns.length; si++) {
    seekBtns[si].addEventListener("click", function () {
      jumpVideoBy(Number(this.getAttribute("data-seek") || 0));
    });
  }

  if (byId("playbackRateSelect")) {
    byId("playbackRateSelect").addEventListener("change", function () {
      var v = byId("videoEl");
      if (v) {
        try { v.playbackRate = getSelectedRate(); } catch (e) {}
      }
    });
  }

  if (byId("togglePlayerModeBtn")) {
    updateModeToggleUi();
    byId("togglePlayerModeBtn").addEventListener("click", function () {
      var v = byId("videoEl");
      var nativeHls = v ? v.canPlayType("application/vnd.apple.mpegurl") : "";
      var canNative = nativeHls === "probably" || nativeHls === "maybe";
      if (!canNative) {
        resetPlayerHelper(true, "当前浏览器仅支持大缓存播放模式；如需 Safari 原生 AirPlay，请用 Safari 打开。");
        return;
      }
      var nextMode = (state.activeEngine === "native" || state.playerMode === "native") ? "buffer" : "native";
      state.playerMode = nextMode;
      try { localStorage.setItem(PLAYER_MODE_KEY, nextMode); } catch (e) {}
      updateModeToggleUi();
      if (state.currentStreamUrl) {
        var curPos = v ? Number(v.currentTime || 0) : 0;
        var titleTxt = byId("modalTitle") ? byId("modalTitle").textContent : "";
        playStreamUrl(state.currentStreamUrl, titleTxt, {
          resumeAt: curPos,
          isLive: state.isCurrentLive,
          forceNative: nextMode === "native"
        });
      }
    });
  }

  document.addEventListener("keydown", function (e) {
    if (!byId("playerModal").classList.contains("open")) return;
    if (e.key === "Escape") {
      closeModal();
      return;
    }
    var activeTag = (document.activeElement && document.activeElement.tagName || "").toUpperCase();
    if (activeTag === "INPUT" || activeTag === "SELECT" || activeTag === "TEXTAREA") return;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      jumpVideoBy(-10);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      jumpVideoBy(15);
    } else if (e.code === "Space" || e.key === " ") {
      e.preventDefault();
      var v = byId("videoEl");
      if (v) {
        if (v.paused) v.play().catch(function () {});
        else v.pause();
      }
    }
  });

  var videoEl = byId("videoEl");
  videoEl.addEventListener("waiting", armStallWatchdog);
  videoEl.addEventListener("seeking", armStallWatchdog);
  videoEl.addEventListener("stalled", armStallWatchdog);
  videoEl.addEventListener("pause", clearStallWatchdog);
  videoEl.addEventListener("ended", function () {
    clearStallWatchdog();
    if (state.currentVodItem && state.currentEpisodeIdx + 1 < state.currentEpisodes.length) {
      selectEpisode(state.currentEpisodeIdx + 1);
    }
  });
  videoEl.addEventListener("playing", function () {
    clearStallWatchdog();
    state.stallRecoverCount = 0;
    updateBufferBadge();
    updateSkipIntroVisibility();
    if (state.activeEngine === "native") {
      scheduleNextEpisodePrewarm();
    }
    var helper = byId("playerHelper");
    if (helper && !helper.classList.contains("warn")) {
      resetPlayerHelper(false, "");
    }
  });
  videoEl.addEventListener("timeupdate", function () {
    var cur = Number(videoEl.currentTime || 0);
    updateSkipIntroVisibility();
    if (Math.abs(cur - state.lastProgressTime) > 0.05) {
      state.lastProgressTime = cur;
      clearStallWatchdog();
      state.stallRecoverCount = 0;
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
  navigateView("home");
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
    if (/\.m3u8|\/m3u8\?url=/i.test(urls[i])) {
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
  if (hasEndlist && !headerLines.some((l) => /^#EXT-X-PLAYLIST-TYPE:/i.test(l))) {
    output.push("#EXT-X-PLAYLIST-TYPE:VOD");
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
  /瑞克和莫蒂|恶搞之家|南方公园|极恶老大|辛普森|进击的巨人|电锯人|鬼灭|咒术|逆天邪神|斗破|完美世界|吞噬星空|一念永恒|凡人修仙|灵境行者|长生未央|掌中听澜|杀手|谋杀|凶杀|血腥|恐怖|惊悚|悬疑|丧尸|犯罪|黑帮|色情|情色|性感|女性主义|渣男|出轨|离婚|复仇|宫斗|霸总|短剧|解说|泥面人/i;
const KIDS_UNSAFE_TYPE_RE = /恐怖|惊悚|伦理|情色|犯罪|悬疑|福利|短剧|解说|预告|战争|灾难/i;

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
 * `"latest"` (update time), `"rating"` (score + hits), or `"year_desc"` (release year).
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
    if (mode === "year_desc") {
      if (yb !== ya) return yb - ya;
      if (rb !== ra) return rb - ra;
      if (hb !== ha) return hb - ha;
      return tb - ta;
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

export function buildDoubanNewSearchUrl(tags, country = "", year = "all", sort = "hot", defaultSortToken = "T", start = 0, genres = "") {
  const yf = String(year || "all").trim().toLowerCase();
  let yearRange = "";
  if (yf === "earlier") {
    yearRange = "1980,2022";
  } else if (/^\d{4}$/.test(yf)) {
    yearRange = `${yf},${yf}`;
  }
  const s = String(sort || "hot").toLowerCase();
  const sortToken =
    s === "rating"
      ? "S"
      : s === "latest" || s === "year_desc"
      ? "R"
      : defaultSortToken;

  let url = `https://movie.douban.com/j/new_search_subjects?sort=${sortToken}&range=0,10&tags=${encodeURIComponent(tags)}`;
  if (genres) {
    url += `&genres=${encodeURIComponent(genres)}`;
  }
  if (country) {
    url += `&countries=${encodeURIComponent(country)}`;
  }
  if (yearRange) {
    url += `&year_range=${yearRange}`;
  }
  const safeStart = Math.max(0, Number(start) || 0);
  return `${url}&start=${safeStart}`;
}

export function buildDoubanRexxarRecommendUrl(platformTag, year = "all", sort = "hot", start = 0) {
  const yf = String(year || "all").trim().toLowerCase();
  const s = String(sort || "hot").toLowerCase();
  const sortToken =
    s === "rating"
      ? "S"
      : s === "latest" || s === "year_desc"
      ? "R"
      : yf === "earlier"
      ? "T"
      : "U";
  const tags = /^\d{4}$/.test(yf) ? `${platformTag},${yf}` : String(platformTag || "");
  const safeStart = Math.max(0, Number(start) || 0);
  const selectedCat = encodeURIComponent(JSON.stringify({ 类型: "电视剧" }));
  return `https://m.douban.com/rexxar/api/v2/tv/recommend?refresh=0&start=${safeStart}&count=20&selected_categories=${selectedCat}&uncollect=false&tags=${encodeURIComponent(tags)}&sort=${sortToken}`;
}

/**
 * Normalizes Douban Rexxar (`subject_collection_items`), `search_subjects`
 * (`subjects`), and `new_search_subjects` (`data`) JSON payloads into unified
 * Web Cinema card objects.
 */
export function parseDoubanHotItems(payload, defaultRegionBucket = "other", defaultYear = "") {
  const obj = typeof payload === "string" ? JSON.parse(payload) : payload || {};
  const list = [];

  const rexxarItems = Array.isArray(obj.subject_collection_items)
    ? obj.subject_collection_items
    : Array.isArray(obj.items)
    ? obj.items
    : null;

  if (rexxarItems) {
    for (let i = 0; i < rexxarItems.length; i++) {
      const it = rexxarItems[i];
      if (!it || !it.title || it.card === "ad") continue;
      const subtitle = String(it.card_subtitle || "").trim();
      const yearMatch = /(19\d{2}|20\d{2})/.exec(subtitle);
      const year = it.year ? String(it.year) : yearMatch ? yearMatch[1] : defaultYear || "";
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
        year: defaultYear || "",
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
        year: defaultYear || "",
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

function countriesForRegion(region) {
  if (region === "cn") return ["中国大陆"];
  if (region === "hk_tw") return ["中国香港", "中国台湾"];
  if (region === "jp_kr") return ["韩国", "日本"];
  if (region === "west") return ["美国", "英国"];
  return [""];
}

export function getDoubanPagePlan(kind, region, sub = "all", year = "all", sort = "hot", pg = 1) {
  const safePg = Math.max(1, Math.floor(Number(pg) || 1));
  const defYear = /^\d{4}$/.test(String(year || "")) ? String(year) : "";
  const isDefaultYearAndSort = (!year || year === "all") && (!sort || sort === "hot");

  function makeSingleNewSearchPlan(tags, country, defRegion, defaultSortToken, pageIndex1Based = safePg, modeKey = "std", genres = "") {
    const pIdx = Math.max(1, Math.floor(Number(pageIndex1Based) || 1));
    const start = (pIdx - 1) * 20;
    return {
      specs: [
        { url: buildDoubanNewSearchUrl(tags, country, year, sort, defaultSortToken, start, genres), defRegion, defYear, expectedCount: 20 },
      ],
      pagesPerChunk: 1,
      pageInChunk: 0,
      chunkIdx: pIdx - 1,
      sequential: true,
      fallbackContinues: false,
      modeKey,
    };
  }

  function makeRoundRobinPlan(builders, pageIndex1Based = safePg, modeKey = "std") {
    const pIdx = Math.max(1, Math.floor(Number(pageIndex1Based) || 1));
    const specIdx = (pIdx - 1) % builders.length;
    const startOffset = Math.floor((pIdx - 1) / builders.length) * 20;
    return {
      specs: [builders[specIdx](startOffset)],
      pagesPerChunk: 1,
      pageInChunk: 0,
      chunkIdx: pIdx - 1,
      sequential: true,
      fallbackContinues: false,
      modeKey,
    };
  }

  if (kind === "kids") {
    if (sub === "phonics") {
      return { specs: [], pagesPerChunk: 1, pageInChunk: 0, chunkIdx: 0, sequential: true, fallbackContinues: false, modeKey: "none" };
    }
    if (sub === "cn") {
      return makeSingleNewSearchPlan("动画,儿童", "中国大陆", "cn", "U", safePg, "kids_cn");
    }
    if (sub === "en") {
      return makeRoundRobinPlan(
        ["美国", "英国", "澳大利亚"].map((c) => (st) => ({
          url: buildDoubanNewSearchUrl("动画,儿童", c, year, sort, "U", st),
          defRegion: "west",
          defYear,
          expectedCount: 20,
        })),
        safePg,
        "kids_en"
      );
    }
    if (sub === "disney") {
      return makeRoundRobinPlan(
        ["皮克斯", "迪士尼"].map((t) => (st) => ({
          url: buildDoubanNewSearchUrl(t, "", year, sort, "U", st, "动画"),
          defRegion: "west",
          defYear,
          expectedCount: 20,
        })),
        safePg,
        "kids_disney"
      );
    }
    if (sub === "family") {
      return makeSingleNewSearchPlan("儿童", "", "other", "U", safePg, "kids_family", "家庭");
    }
    return makeSingleNewSearchPlan("动画,儿童", "", "other", "U", safePg, "kids_all");
  }

  if (kind === "streaming") {
    if (sub === "netflix") {
      return makeSingleNewSearchPlan("Netflix", "", "west", "T", safePg, "st_nf");
    }
    if (sub === "hbo") {
      return makeSingleNewSearchPlan("HBO", "", "west", "T", safePg, "st_hbo");
    }
    if (sub === "appletv") {
      return makeSingleNewSearchPlan("Apple TV+", "", "west", "T", safePg, "st_atv");
    }
    if (sub === "disney") {
      return makeRoundRobinPlan(
        ["Disney+", "迪士尼"].map((t) => (st) => ({
          url: buildDoubanNewSearchUrl(t, "", year, sort, "T", st),
          defRegion: "west",
          defYear,
          expectedCount: 20,
        })),
        safePg,
        "st_dis"
      );
    }
    if (sub === "other_stream") {
      return makeRoundRobinPlan(
        ["Amazon", "BBC"].map((t) => (st) => ({
          url: buildDoubanNewSearchUrl(t, "", year, sort, "T", st),
          defRegion: "west",
          defYear,
          expectedCount: 20,
        })),
        safePg,
        "st_oth"
      );
    }
    return makeRoundRobinPlan(
      ["Netflix", "Disney+", "HBO", "Apple TV+"].map((t) => (st) => ({
        url: buildDoubanNewSearchUrl(t, "", year, sort, "T", st),
        defRegion: "west",
        defYear,
        expectedCount: 20,
      })),
      safePg,
      "st_all"
    );
  }

  if (kind === "cn_platform") {
    const CN_PLATFORM_TAGS = {
      tencent: "腾讯视频",
      mango: "芒果TV",
      youku: "优酷",
      iqiyi: "爱奇艺",
    };
    const platTag = CN_PLATFORM_TAGS[sub];
    if (platTag) {
      const start = (safePg - 1) * 20;
      return {
        specs: [{ url: buildDoubanRexxarRecommendUrl(platTag, year, sort, start), defRegion: "cn", defYear, expectedCount: 20 }],
        pagesPerChunk: 1,
        pageInChunk: 0,
        chunkIdx: safePg - 1,
        sequential: true,
        fallbackContinues: false,
        modeKey: "cn_" + sub,
      };
    }
    return makeRoundRobinPlan(
      ["腾讯视频", "芒果TV", "优酷", "爱奇艺"].map((t) => (st) => ({
        url: buildDoubanRexxarRecommendUrl(t, year, sort, st),
        defRegion: "cn",
        defYear,
        expectedCount: 20,
      })),
      safePg,
      "cn_all"
    );
  }

  // Whenever user picks a specific year OR non-default sort, query Douban new_search_subjects natively!
  if (!isDefaultYearAndSort) {
    const baseTag =
      kind === "movie"
        ? "电影"
        : kind === "variety"
        ? "综艺"
        : kind === "anime"
        ? "动画"
        : "电视剧";
    const rBucket = region === "all" ? "other" : region;
    const countries = countriesForRegion(region);
    if (countries.length === 1) {
      return makeSingleNewSearchPlan(baseTag, countries[0], rBucket, "T", safePg, "flt");
    }
    return makeRoundRobinPlan(
      countries.map((c) => (st) => ({
        url: buildDoubanNewSearchUrl(baseTag, c, year, sort, "T", st),
        defRegion: rBucket,
        defYear,
        expectedCount: 20,
      })),
      safePg,
      "flt"
    );
  }

  if (kind === "movie") {
    if (region === "cn") {
      const start = (safePg - 1) * 20;
      return {
        specs: [{ url: `https://movie.douban.com/j/search_subjects?type=movie&tag=%E5%8D%8E%E8%AF%AD&sort=recommend&page_limit=20&page_start=${start}`, defRegion: "cn", defYear: "", expectedCount: 20 }],
        pagesPerChunk: 1,
        pageInChunk: 0,
        chunkIdx: safePg - 1,
        sequential: true,
        fallbackContinues: false,
        modeKey: "mv_cn",
      };
    }
    if (region === "hk_tw") {
      return makeRoundRobinPlan(
        ["中国香港", "中国台湾"].map((c) => (st) => ({
          url: buildDoubanNewSearchUrl("电影", c, year, sort, "T", st),
          defRegion: "hk_tw",
          defYear,
          expectedCount: 20,
        })),
        safePg,
        "mv_hktw"
      );
    }
    if (region === "jp_kr") {
      return makeRoundRobinPlan(
        ["%E9%9F%A9%E5%9B%BD", "%E6%97%A5%E6%9C%AC"].map((encTag) => (st) => ({
          url: `https://movie.douban.com/j/search_subjects?type=movie&tag=${encTag}&sort=recommend&page_limit=20&page_start=${st}`,
          defRegion: "jp_kr",
          defYear: "",
          expectedCount: 20,
        })),
        safePg,
        "mv_jpkr"
      );
    }
    if (region === "west") {
      const start = (safePg - 1) * 20;
      return {
        specs: [{ url: `https://movie.douban.com/j/search_subjects?type=movie&tag=%E6%AC%A7%E7%BE%8E&sort=recommend&page_limit=20&page_start=${start}`, defRegion: "west", defYear: "", expectedCount: 20 }],
        pagesPerChunk: 1,
        pageInChunk: 0,
        chunkIdx: safePg - 1,
        sequential: true,
        fallbackContinues: false,
        modeKey: "mv_west",
      };
    }
    if (safePg <= 16) {
      const start = (safePg - 1) * 20;
      return {
        specs: [{ url: `https://m.douban.com/rexxar/api/v2/subject_collection/movie_hot_gaia/items?start=${start}&count=20`, defRegion: "other", defYear: "", expectedCount: 20 }],
        pagesPerChunk: 1,
        pageInChunk: 0,
        chunkIdx: safePg - 1,
        sequential: true,
        fallbackContinues: true,
        modeKey: "rexxar",
      };
    }
    return makeSingleNewSearchPlan("电影", "", "other", "T", safePg - 16, "deep");
  }

  if (kind === "variety") {
    if (region !== "all") {
      const countries = countriesForRegion(region);
      if (countries.length === 1) {
        return makeSingleNewSearchPlan("综艺", countries[0], region, "T", safePg, "var_" + region);
      }
      return makeRoundRobinPlan(
        countries.map((c) => (st) => ({
          url: buildDoubanNewSearchUrl("综艺", c, year, sort, "T", st),
          defRegion: region,
          defYear,
          expectedCount: 20,
        })),
        safePg,
        "var_" + region
      );
    }
    if (safePg <= 3) {
      const start = (safePg - 1) * 20;
      return {
        specs: [{ url: `https://m.douban.com/rexxar/api/v2/subject_collection/tv_variety_show/items?start=${start}&count=20`, defRegion: "other", defYear: "", expectedCount: 20 }],
        pagesPerChunk: 1,
        pageInChunk: 0,
        chunkIdx: safePg - 1,
        sequential: true,
        fallbackContinues: true,
        modeKey: "rexxar",
      };
    }
    return makeSingleNewSearchPlan("综艺", "", "other", "T", safePg - 3, "deep");
  }

  if (kind === "anime") {
    if (safePg <= 1) {
      return {
        specs: [{ url: "https://m.douban.com/rexxar/api/v2/subject_collection/tv_animation/items?start=0&count=20", defRegion: "other", defYear: "", expectedCount: 20 }],
        pagesPerChunk: 1,
        pageInChunk: 0,
        chunkIdx: 0,
        sequential: true,
        fallbackContinues: true,
        modeKey: "rexxar",
      };
    }
    return makeSingleNewSearchPlan("动画", "", "other", "T", safePg - 1, "deep");
  }

  // Default kind === "tv"
  if (region === "cn") {
    if (safePg <= 2) {
      const start = (safePg - 1) * 20;
      return {
        specs: [{ url: `https://m.douban.com/rexxar/api/v2/subject_collection/tv_domestic/items?start=${start}&count=20`, defRegion: "cn", defYear: "", expectedCount: 20 }],
        pagesPerChunk: 1,
        pageInChunk: 0,
        chunkIdx: safePg - 1,
        sequential: true,
        fallbackContinues: true,
        modeKey: "rexxar",
      };
    }
    return makeSingleNewSearchPlan("电视剧", "中国大陆", "cn", "T", safePg - 2, "deep");
  }
  if (region === "hk_tw") {
    return makeRoundRobinPlan(
      ["%E6%B8%AF%E5%89%A7", "%E5%8F%B0%E5%89%A7"].map((encTag) => (st) => ({
        url: `https://movie.douban.com/j/search_subjects?type=tv&tag=${encTag}&sort=recommend&page_limit=20&page_start=${st}`,
        defRegion: "hk_tw",
        defYear: "",
        expectedCount: 20,
      })),
      safePg,
      "tv_hktw"
    );
  }
  if (region === "jp_kr") {
    return makeRoundRobinPlan(
      ["%E9%9F%A9%E5%89%A7", "%E6%97%A5%E5%89%A7"].map((encTag) => (st) => ({
        url: `https://movie.douban.com/j/search_subjects?type=tv&tag=${encTag}&sort=recommend&page_limit=20&page_start=${st}`,
        defRegion: "jp_kr",
        defYear: "",
        expectedCount: 20,
      })),
      safePg,
      "tv_jpkr"
    );
  }
  if (region === "west") {
    if (safePg <= 2) {
      const start = (safePg - 1) * 20;
      return {
        specs: [{ url: `https://m.douban.com/rexxar/api/v2/subject_collection/tv_american/items?start=${start}&count=20`, defRegion: "west", defYear: "", expectedCount: 20 }],
        pagesPerChunk: 1,
        pageInChunk: 0,
        chunkIdx: safePg - 1,
        sequential: true,
        fallbackContinues: true,
        modeKey: "rexxar",
      };
    }
    return makeRoundRobinPlan(
      ["美国", "英国"].map((c) => (st) => ({
        url: buildDoubanNewSearchUrl("电视剧", c, "all", "hot", "T", st),
        defRegion: "west",
        defYear,
        expectedCount: 20,
      })),
      safePg - 2,
      "deep"
    );
  }

  if (safePg <= 10) {
    const start = (safePg - 1) * 20;
    return {
      specs: [{ url: `https://m.douban.com/rexxar/api/v2/subject_collection/tv_hot/items?start=${start}&count=20`, defRegion: "other", defYear: "", expectedCount: 20 }],
      pagesPerChunk: 1,
      pageInChunk: 0,
      chunkIdx: safePg - 1,
      sequential: true,
      fallbackContinues: true,
      modeKey: "rexxar",
    };
  }
  return makeSingleNewSearchPlan("电视剧", "", "other", "T", safePg - 10, "deep");
}

async function fetchDoubanSpecOnce(spec) {
  const referer =
    spec.url.indexOf("rexxar/api/v2/tv/recommend") !== -1
      ? "https://movie.douban.com/tv/"
      : spec.url.indexOf("m.douban.com") !== -1
      ? "https://m.douban.com/tv/"
      : spec.url.indexOf("new_search_subjects") !== -1
      ? "https://movie.douban.com/tag/"
      : "https://movie.douban.com/tv/";
  try {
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
    if (!resp.ok) return { ok: false, parsed: [], spec, total: 0 };
    const data = await resp.json();
    const parsed = parseDoubanHotItems(data, spec.defRegion, spec.defYear || "");
    const rexxarTotal = Number(data && data.total ? data.total : 0);
    return { ok: true, parsed, spec, total: rexxarTotal };
  } catch (_e) {
    return { ok: false, parsed: [], spec, total: 0 };
  }
}

async function fetchDoubanHotPool(kind, region, sub = "all", year = "all", sort = "hot", pg = 1) {
  const plan = getDoubanPagePlan(kind, region, sub, year, sort, pg);
  if (!plan.specs.length) {
    return {
      items: [],
      pageInChunk: 0,
      pagesPerChunk: 1,
      anyBatchFull: false,
      allOk: true,
      fallbackContinues: Boolean(plan.fallbackContinues),
    };
  }

  const safePg = Math.max(1, Math.floor(Number(pg) || 1));
  const cacheKey = `${kind}:${region}:${sub}:${year}:${sort}:${plan.modeKey || "std"}:p${safePg}`;
  const now = Date.now();
  const hit = hotDiscoverCache.get(cacheKey);
  if (hit && now < hit.expiresAt) {
    return {
      items: hit.items,
      pageInChunk: 0,
      pagesPerChunk: 1,
      anyBatchFull: hit.anyBatchFull,
      allOk: true,
      fallbackContinues: Boolean(plan.fallbackContinues),
    };
  }

  const merged = [];
  const seenTitles = new Set();
  const batchResults = [];

  for (let i = 0; i < plan.specs.length; i++) {
    const spec = plan.specs[i];
    let res = await fetchDoubanSpecOnce(spec);
    if (!res.ok || res.parsed.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 550));
      res = await fetchDoubanSpecOnce(spec);
    }
    batchResults.push(res);
    for (let j = 0; j < res.parsed.length; j++) {
      const item = res.parsed[j];
      const normTitle = item.title.toLowerCase();
      if (seenTitles.has(normTitle)) continue;
      seenTitles.add(normTitle);
      item.hotRank = merged.length;
      merged.push(item);
    }
  }

  const anyBatchFull = batchResults.some((b) => {
    const expected = b.spec.expectedCount || 20;
    if (b.parsed.length >= 15) return true;
    const mStart = /[?&]start=(\d+)/.exec(b.spec.url);
    if (b.total > 0 && mStart) {
      return Number(mStart[1]) + expected < b.total;
    }
    return false;
  });

  const allOk = batchResults.every((b) => b.ok);

  if (merged.length > 0) {
    hotDiscoverCache.set(cacheKey, { expiresAt: now + DOUBAN_HOT_CACHE_TTL_MS, items: merged, anyBatchFull });
  }
  return {
    items: merged,
    pageInChunk: 0,
    pagesPerChunk: 1,
    anyBatchFull,
    allOk,
    fallbackContinues: Boolean(plan.fallbackContinues),
  };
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
  if (kind === "cn_platform") {
    return /剧|连续剧|综艺/.test(t);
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
  if (!orderedCandidates.length) return { items: [], pageCount: 1, total: 0 };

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
            _sourceKey: candidate.key,
            fromDouban: false,
          })
        );
      }
    }
    if (collected.length > 0) {
      const ranked = rankHotMacCmsItems(collected, sort);
      return { items: ranked, pageCount: 1, total: ranked.length, sourceKey: candidate.key };
    }
  }
  return { items: [], pageCount: 1, total: 0, sourceKey: "" };
}

async function fetchMacCmsHotFallback(sources, workerOrigin, token, env, kind, region, year, sort, pg, sub = "all") {
  const blockedRegex = buildBlockedRegex(env);
  const adFilterEnabled = String(env.ENABLE_AD_FILTER || "true").toLowerCase() !== "false";
  const orderedCandidates = pickDiscoverCandidateSources(sources, kind, sub).slice(0, 3);
  if (!orderedCandidates.length) return { items: [], pageCount: 1, total: 0 };

  const applyRegionCheck = kind !== "kids" && kind !== "streaming" && kind !== "cn_platform" && region !== "all";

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
    let maxPageCount = 0;
    let maxTotal = 0;

    for (let tIdx = 0; tIdx < tidTargets.length; tIdx++) {
      const tid = tidTargets[tIdx];
      const typeParam = tid ? [`t=${encodeURIComponent(tid)}`] : [];
      for (let p = startPg; p < startPg + pagesPerTid; p++) {
        const res = await queryUpstreamVod(candidate, ["ac=detail", `pg=${p}`].concat(typeParam), false);
        if (!res.ok || res.kind !== "json") break;
        maxPageCount = Math.max(maxPageCount, Number(res.data.pagecount || 0));
        maxTotal = Math.max(maxTotal, Number(res.data.total || 0));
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
              _sourceKey: candidate.key,
              fromDouban: false,
            })
          );
        }
      }
    }

    if (collected.length > 0) {
      return {
        items: rankHotMacCmsItems(collected, sort),
        pageCount: maxPageCount,
        total: maxTotal,
        sourceKey: candidate.key,
      };
    }
  }

  if (kind === "kids") {
    return fetchKidsKeywordSafeFallback(sources, workerOrigin, token, env, sub, sort);
  }

  return { items: [], pageCount: 1, total: 0, sourceKey: "" };
}

// ---------------------------------------------------------------------------
// Syncnext Virtual Curated Source (/vod/curated/api.php/provide/vod/at/xml)
// ---------------------------------------------------------------------------

export const CURATED_SYNCNEXT_CLASSES = [
  { id: "101", name: "儿童动画", kind: "kids", sub: "all", region: "all" },
  { id: "102", name: "迪士尼·皮克斯", kind: "kids", sub: "disney", region: "all" },
  { id: "103", name: "英文儿歌·拼读", kind: "kids", sub: "phonics", region: "all" },
  { id: "104", name: "今日热播", kind: "tv", sub: "all", region: "all" },
  { id: "105", name: "腾讯视频", kind: "cn_platform", sub: "tencent", region: "all" },
  { id: "106", name: "芒果TV", kind: "cn_platform", sub: "mango", region: "all" },
  { id: "107", name: "优酷", kind: "cn_platform", sub: "youku", region: "all" },
  { id: "108", name: "爱奇艺", kind: "cn_platform", sub: "iqiyi", region: "all" },
  { id: "109", name: "Netflix·海外", kind: "streaming", sub: "all", region: "all" },
  { id: "110", name: "热门综艺", kind: "variety", sub: "all", region: "all" },
  { id: "111", name: "热门电影", kind: "movie", sub: "all", region: "all" },
];

export const KIDS_SYNCNEXT_CLASSES = [
  { id: "201", name: "精选动画", kind: "kids", sub: "all", region: "all" },
  { id: "202", name: "迪士尼·皮克斯", kind: "kids", sub: "disney", region: "all" },
  { id: "203", name: "英文动画", kind: "kids", sub: "en", region: "all" },
  { id: "204", name: "英文儿歌·拼读", kind: "kids", sub: "phonics", region: "all" },
  { id: "205", name: "国产动画", kind: "kids", sub: "cn", region: "all" },
  { id: "206", name: "合家欢电影", kind: "kids", sub: "family", region: "all" },
];

const CURATED_ID_BASE = 10000000;
const CURATED_HOST_SLOTS = [
  ["ikunzyapi", 1],
  ["moduapi", 2],
  ["apiyhzy", 3],
  ["mdzyapi", 4],
  ["wujinapi", 5],
  ["ffzyapi", 6],
  ["rycjapi", 7],
  ["hongniuzy", 8],
  ["maoyanapi", 9],
  ["maotaizy", 10],
  ["360zyzz", 11],
  ["jyzyapi", 12],
];

export function getCuratedSourceSlot(source, sources) {
  const hay = `${(source && source.api) || ""} ${(source && source.key) || ""}`.toLowerCase();
  for (let i = 0; i < CURATED_HOST_SLOTS.length; i++) {
    if (hay.indexOf(CURATED_HOST_SLOTS[i][0]) !== -1) {
      return CURATED_HOST_SLOTS[i][1];
    }
  }
  const idx =
    Array.isArray(sources) && source
      ? sources.findIndex((s) => s && s.key === source.key)
      : -1;
  const fallback = idx >= 0 ? 20 + idx : 99;
  return Math.min(99, Math.max(20, fallback));
}

export function encodeCuratedVodId(source, rawVodId, sources) {
  const s = String(rawVodId || "").trim();
  if (/^\d+$/.test(s)) {
    const numId = Number(s);
    if (numId > 0 && numId < CURATED_ID_BASE) {
      const slot = getCuratedSourceSlot(source, sources);
      return String(slot * CURATED_ID_BASE + numId);
    }
  }
  return s || "0";
}

export function decodeCuratedVodId(idStr, sources) {
  const s = String(idStr || "").trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (n >= CURATED_ID_BASE) {
      const slot = Math.floor(n / CURATED_ID_BASE);
      const rawVodId = String(n % CURATED_ID_BASE);
      const list = Array.isArray(sources) ? sources : [];
      const matched = list.find((src) => getCuratedSourceSlot(src, list) === slot) || null;
      return { source: matched, rawVodId, slot };
    }
  }
  return { source: null, rawVodId: s, slot: 0 };
}

export function hasPlayableM3u8(item) {
  const urlStr = String((item && item.vod_play_url) || "");
  return /https?:\/\//i.test(urlStr) && (/\.m3u8/i.test(urlStr) || /\/m3u8\?url=/i.test(urlStr));
}

function normalizeMatchTitle(str) {
  return String(str || "")
    .replace(/[\s：:·\-—《》()（）【】[\]!?！？,，.。'"]/g, "")
    .toLowerCase();
}

export function pickBestMacCmsMatchForTitle(items, title, year = "", kind = "tv") {
  if (!Array.isArray(items) || !items.length || !title) return null;
  const targetNorm = normalizeMatchTitle(title);
  if (!targetNorm) return null;
  const targetBase = targetNorm.replace(/第[一二三四五六七八九十\d]+[季部]/g, "");

  let bestItem = null;
  let bestScore = -1;

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it || !hasPlayableM3u8(it)) continue;
    if (DISCOVER_NOISE_TYPE_RE.test(it.type_name || "")) continue;
    const rawName = String(it.vod_name || "");
    if (/电影解说|解说/i.test(rawName)) continue;
    if (kind === "kids" && (KIDS_UNSAFE_TITLE_RE.test(rawName) || KIDS_UNSAFE_TYPE_RE.test(it.type_name || ""))) continue;

    const candNorm = normalizeMatchTitle(rawName);
    if (!candNorm) continue;
    const candBase = candNorm.replace(/第[一二三四五六七八九十\d]+[季部]/g, "");

    let score = 0;
    if (candNorm === targetNorm) {
      score = 100;
    } else if (targetBase && candBase === targetBase) {
      score = 80;
    } else if (candNorm.indexOf(targetNorm) === 0 || (targetBase && candBase.indexOf(targetBase) === 0)) {
      score = 60;
    } else if (candNorm.indexOf(targetNorm) !== -1) {
      score = 35;
    }

    if (score < 35) continue;

    if (year && String(it.vod_year || "").indexOf(String(year)) !== -1) {
      score += 20;
    }
    if (String(it.vod_play_url || "").indexOf("#") !== -1) {
      score += 5;
    }

    if (score > bestScore) {
      bestScore = score;
      bestItem = it;
    }
  }

  return bestItem;
}

function pickCuratedCandidateSources(sources, kind) {
  const list = Array.isArray(sources) ? sources.slice() : [];
  const hostRank = (s) => {
    const hay = `${(s && s.api) || ""} ${(s && s.key) || ""}`.toLowerCase();
    const order =
      kind === "kids"
        ? ["wujinapi", "moduapi", "ikunzyapi", "apiyhzy", "mdzyapi", "ffzyapi"]
        : kind === "streaming"
        ? ["wujinapi", "ikunzyapi", "moduapi", "ffzyapi", "apiyhzy"]
        : ["ikunzyapi", "wujinapi", "apiyhzy", "moduapi", "mdzyapi"];
    for (let i = 0; i < order.length; i++) {
      if (hay.indexOf(order[i]) !== -1) return i;
    }
    return 99;
  };
  list.sort((a, b) => hostRank(a) - hostRank(b));
  return list.slice(0, 3);
}

function buildCuratedVodItem(matched, cand, sourceObj, sources, catDef, basePrefix) {
  const rawPic = (cand && cand.cover) || matched.vod_pic || "";
  const proxiedPic = proxifyImageUrl(rawPic, basePrefix) || matched.vod_pic || rawPic;
  const remarks = [
    cand && cand.rating ? `豆瓣${cand.rating}` : "",
    matched.vod_remarks || (cand && cand.remarks) || "",
  ]
    .filter(Boolean)
    .join(" · ");

  return {
    vod_id: encodeCuratedVodId(sourceObj, matched.vod_id || matched.id, sources),
    type_id: catDef.id,
    type_name: catDef.name,
    vod_name: matched.vod_name || (cand && cand.title) || "",
    vod_pic: proxiedPic,
    vod_remarks: remarks,
    vod_year: matched.vod_year || (cand && cand.year) || "",
    vod_content: matched.vod_content || matched.vod_blurb || (cand && cand.subtitle) || "",
    vod_play_from: matched.vod_play_from || "m3u8",
    vod_play_url: matched.vod_play_url || "",
    vod_time: matched.vod_time || "",
    vod_area: matched.vod_area || "",
    vod_lang: matched.vod_lang || "",
    vod_actor: matched.vod_actor || "",
    vod_director: matched.vod_director || "",
  };
}

function emitCuratedResponse(payload, wantsXml, cacheMaxAge = 1800, sourceHeader = "curated") {
  const headers = {
    "Cache-Control": `public, max-age=${cacheMaxAge}`,
    "X-VOD-Source": sourceHeader,
  };
  if (wantsXml) {
    return textResponse(jsonToMacCmsXml(payload), "application/xml; charset=utf-8", 200, headers);
  }
  return jsonResponse(payload, 200, headers);
}

async function handleCuratedVodRequest(query, wantsXml, sources, workerOrigin, activeToken, env, ctx, mode = "curated") {
  const isKidsMode = mode === "kids";
  const activeClasses = isKidsMode ? KIDS_SYNCNEXT_CLASSES : CURATED_SYNCNEXT_CLASSES;
  const defaultCatId = isKidsMode ? "201" : "104";
  const xSourceHeader = isKidsMode ? "kids" : "curated";

  const blockedRegex = buildBlockedRegex(env);
  const adFilterEnabled = String(env.ENABLE_AD_FILTER || "true").toLowerCase() !== "false";
  const basePrefix = buildBasePrefix(workerOrigin, activeToken);
  const classList = activeClasses.map((c) => ({ type_id: c.id, type_name: c.name }));

  // Branch 1: Direct ID detail lookup (`ids=...`)
  const rawIdsParam = String(query.ids || "").trim();
  if (rawIdsParam) {
    const requestedIds = rawIdsParam
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 10);

    const decodedGroups = new Map();
    const fallbackIds = [];
    for (let i = 0; i < requestedIds.length; i++) {
      const idStr = requestedIds[i];
      const dec = decodeCuratedVodId(idStr, sources);
      if (dec.source) {
        if (!decodedGroups.has(dec.source.key)) {
          decodedGroups.set(dec.source.key, { src: dec.source, pairs: [] });
        }
        decodedGroups.get(dec.source.key).pairs.push({ encodedId: idStr, rawVodId: dec.rawVodId });
      } else {
        fallbackIds.push(idStr);
      }
    }

    const detailItems = [];
    const groupEntries = Array.from(decodedGroups.values());
    if (groupEntries.length > 0) {
      const results = await Promise.all(
        groupEntries.map(async (g) => {
          const idsArg = g.pairs.map((p) => p.rawVodId).join(",");
          const res = await queryUpstreamVod(g.src, ["ac=detail", `ids=${encodeURIComponent(idsArg)}`], false).catch(
            () => null
          );
          return { g, res };
        })
      );
      for (let i = 0; i < results.length; i++) {
        const { g, res } = results[i];
        if (!res || !res.ok || res.kind !== "json") continue;
        const cleaned = filterMacCmsJson(res.data, workerOrigin, activeToken, {
          enableAdFilter: adFilterEnabled,
          blockedRegex,
        });
        const idMap = new Map(g.pairs.map((p) => [String(p.rawVodId), p.encodedId]));
        for (const item of cleaned.list || []) {
          const rawId = String(item.vod_id || "");
          const encodedId = idMap.get(rawId) || encodeCuratedVodId(g.src, rawId, sources);
          const pic = proxifyImageUrl(item.vod_pic || "", basePrefix) || item.vod_pic || "";
          detailItems.push(Object.assign({}, item, { vod_id: encodedId, vod_pic: pic }));
        }
      }
    }

    if (fallbackIds.length > 0) {
      const topFallback = sources.slice(0, 3);
      for (let sIdx = 0; sIdx < topFallback.length; sIdx++) {
        const src = topFallback[sIdx];
        const res = await queryUpstreamVod(
          src,
          ["ac=detail", `ids=${encodeURIComponent(fallbackIds.join(","))}`],
          false
        ).catch(() => null);
        if (!res || !res.ok || res.kind !== "json") continue;
        const cleaned = filterMacCmsJson(res.data, workerOrigin, activeToken, {
          enableAdFilter: adFilterEnabled,
          blockedRegex,
        });
        if (cleaned.list && cleaned.list.length > 0) {
          for (const item of cleaned.list) {
            const pic = proxifyImageUrl(item.vod_pic || "", basePrefix) || item.vod_pic || "";
            detailItems.push(Object.assign({}, item, { vod_pic: pic }));
          }
          break;
        }
      }
    }

    return emitCuratedResponse(
      {
        page: 1,
        pagecount: 1,
        limit: Math.max(10, detailItems.length),
        total: detailItems.length,
        class: classList,
        list: detailItems,
      },
      wantsXml,
      300,
      xSourceHeader
    );
  }

  // Branch 2: Keyword search (`wd=...`)
  const wd = String(query.wd || "").trim();
  if (wd) {
    const pg = Math.max(1, Math.floor(Number(query.pg || 1)));
    if (isKidsMode && KIDS_UNSAFE_TITLE_RE.test(wd)) {
      return emitCuratedResponse(
        {
          page: pg,
          pagecount: pg,
          limit: 20,
          total: 0,
          class: classList,
          list: [],
        },
        wantsXml,
        180,
        xSourceHeader
      );
    }

    const searchSources = (isKidsMode ? pickCuratedCandidateSources(sources, "kids") : sources).slice(0, 3);
    const responses = await Promise.all(
      searchSources.map((src) =>
        queryUpstreamVod(src, ["ac=detail", `pg=${pg}`, `wd=${encodeURIComponent(wd)}`], false)
          .then((res) => ({ src, res }))
          .catch(() => null)
      )
    );

    const searchItems = [];
    const seen = new Set();
    let maxPc = pg;
    for (let i = 0; i < responses.length; i++) {
      const entry = responses[i];
      if (!entry || !entry.res || !entry.res.ok || entry.res.kind !== "json") continue;
      maxPc = Math.max(maxPc, Number(entry.res.data.pagecount || pg));
      const cleaned = filterMacCmsJson(entry.res.data, workerOrigin, activeToken, {
        enableAdFilter: adFilterEnabled,
        blockedRegex,
      });
      for (const item of cleaned.list || []) {
        if (!hasPlayableM3u8(item)) continue;
        if (DISCOVER_NOISE_TYPE_RE.test(item.type_name || "")) continue;
        if (isKidsMode && (KIDS_UNSAFE_TITLE_RE.test(item.vod_name || "") || KIDS_UNSAFE_TYPE_RE.test(item.type_name || ""))) {
          continue;
        }
        const dedupKey = `${normalizeMatchTitle(item.vod_name)}::${entry.src.key}`;
        if (!normalizeMatchTitle(item.vod_name) || seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        const pic = proxifyImageUrl(item.vod_pic || "", basePrefix) || item.vod_pic || "";
        searchItems.push(
          Object.assign({}, item, {
            vod_id: encodeCuratedVodId(entry.src, item.vod_id, sources),
            vod_pic: pic,
          })
        );
      }
    }

    return emitCuratedResponse(
      {
        page: pg,
        pagecount: searchItems.length > 0 ? Math.min(30, maxPc) : pg,
        limit: Math.max(20, searchItems.length),
        total: searchItems.length,
        class: classList,
        list: searchItems,
      },
      wantsXml,
      180,
      xSourceHeader
    );
  }

  // Branch 3: Category / Home Browse (`ac=list`, `ac=videolist`, `ac=detail`, or omitted)
  const reqTid = String(query.t || "").trim();
  const catDef =
    activeClasses.find((c) => c.id === reqTid) ||
    activeClasses.find((c) => c.id === defaultCatId) ||
    activeClasses[0];
  const pg = Math.max(1, Math.floor(Number(query.pg || 1)));
  const kidsSafeCategory = isKidsMode || catDef.kind === "kids";

  const edgeCache = typeof caches !== "undefined" && caches.default ? caches.default : null;
  const cacheReq = edgeCache
    ? new Request(
        "https://cache.internal/vod/curated?" +
          new URLSearchParams({
            mode: xSourceHeader,
            t: catDef.id,
            pg: String(pg),
            fmt: wantsXml ? "xml" : "json",
            ad: adFilterEnabled ? "1" : "0",
          }).toString()
      )
    : null;
  if (edgeCache && cacheReq) {
    try {
      const cached = await edgeCache.match(cacheReq);
      if (cached) {
        return cached;
      }
    } catch (_cacheErr) {}
  }

  const storeCuratedEdgeCache = async (resp, itemCount) => {
    if (!edgeCache || !cacheReq || !resp || resp.status !== 200 || itemCount <= 0) return;
    const putPromise = edgeCache.put(cacheReq, resp.clone()).catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(putPromise);
    } else {
      await putPromise;
    }
  };

  let resolvedItems = [];
  let pagecount = pg;
  let total = 0;

  if (catDef.kind === "kids" && catDef.sub === "phonics") {
    const fallbackRes = await fetchMacCmsHotFallback(
      sources,
      workerOrigin,
      activeToken,
      env,
      "kids",
      "all",
      "all",
      "hot",
      pg,
      "phonics"
    );
    const rawList = Array.isArray(fallbackRes && fallbackRes.items) ? fallbackRes.items : [];
    const seenIds = new Set();
    for (let i = 0; i < rawList.length; i++) {
      const it = rawList[i];
      if (!hasPlayableM3u8(it)) continue;
      if (kidsSafeCategory && (KIDS_UNSAFE_TITLE_RE.test(it.vod_name || "") || KIDS_UNSAFE_TYPE_RE.test(it.type_name || ""))) {
        continue;
      }
      const srcObj = sources.find((s) => s.key === it._sourceKey) || sources[0];
      const built = buildCuratedVodItem(it, null, srcObj, sources, catDef, basePrefix);
      if (seenIds.has(built.vod_id)) continue;
      seenIds.add(built.vod_id);
      resolvedItems.push(built);
      if (resolvedItems.length >= 36) break;
    }
    const rawPc = Number((fallbackRes && fallbackRes.pageCount) || 0);
    pagecount =
      resolvedItems.length > 0
        ? Math.min(30, Math.max(pg, rawPc || (resolvedItems.length >= 16 ? pg + 1 : pg)))
        : pg;
    total = Number((fallbackRes && fallbackRes.total) || resolvedItems.length);
  } else {
    let pool = { items: [], anyBatchFull: false, fallbackContinues: false };
    try {
      pool = await fetchDoubanHotPool(catDef.kind, catDef.region, catDef.sub, "all", "hot", pg);
    } catch (_err) {
      pool = { items: [], anyBatchFull: false, fallbackContinues: false };
    }

    const filtered = (pool.items || []).filter(
      (it) => !(kidsSafeCategory && KIDS_UNSAFE_TITLE_RE.test(it.title || ""))
    );
    const candidates = filtered.slice(0, 20);
    const top3 = pickCuratedCandidateSources(sources, catDef.kind);
    const resolvedByIdx = new Array(candidates.length).fill(null);

    const waveCaps = [20, 11, 5];
    let waveSubreqs = 0;
    for (let wIdx = 0; wIdx < top3.length; wIdx++) {
      const src = top3[wIdx];
      const missingIndices = [];
      for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
        if (!resolvedByIdx[cIdx]) missingIndices.push(cIdx);
      }
      if (!missingIndices.length) break;

      const waveIndices = missingIndices.slice(0, waveCaps[wIdx] || 5);
      waveSubreqs += waveIndices.length;
      const waveResponses = await Promise.all(
        waveIndices.map((cIdx) =>
          queryUpstreamVod(
            src,
            ["ac=detail", "pg=1", `wd=${encodeURIComponent(candidates[cIdx].title)}`],
            false
          )
            .then((res) => ({ cIdx, res }))
            .catch(() => ({ cIdx, res: null }))
        )
      );

      for (let rIdx = 0; rIdx < waveResponses.length; rIdx++) {
        const { cIdx, res } = waveResponses[rIdx];
        if (!res || !res.ok || res.kind !== "json") continue;
        const cleaned = filterMacCmsJson(res.data, workerOrigin, activeToken, {
          enableAdFilter: adFilterEnabled,
          blockedRegex,
        });
        const cand = candidates[cIdx];
        const matched = pickBestMacCmsMatchForTitle(
          cleaned.list || [],
          cand.title,
          cand.year,
          catDef.kind
        );
        if (matched) {
          resolvedByIdx[cIdx] = buildCuratedVodItem(matched, cand, src, sources, catDef, basePrefix);
        }
      }
    }

    const seenResolvedIds = new Set();
    const seenResolvedTitles = new Set();
    for (let i = 0; i < resolvedByIdx.length; i++) {
      const item = resolvedByIdx[i];
      if (!item || seenResolvedIds.has(item.vod_id)) continue;
      seenResolvedIds.add(item.vod_id);
      const nt = normalizeMatchTitle(item.vod_name);
      if (nt) seenResolvedTitles.add(nt);
      resolvedItems.push(item);
    }

    // Netflix top-up with native Netflix categories when Douban yields fewer than 20 playable items
    if (catDef.kind === "streaming" && resolvedItems.length > 0 && resolvedItems.length < 20 && waveSubreqs <= 36) {
      const topUpSources = pickCuratedCandidateSources(sources, "streaming").slice(0, 1);
      const nfFallback = await fetchMacCmsHotFallback(
        topUpSources,
        workerOrigin,
        activeToken,
        env,
        "streaming",
        "all",
        "all",
        "hot",
        pg,
        "netflix"
      ).catch(() => null);
      const nfList = Array.isArray(nfFallback && nfFallback.items) ? nfFallback.items : [];
      for (let i = 0; i < nfList.length; i++) {
        const it = nfList[i];
        if (!hasPlayableM3u8(it)) continue;
        const nt = normalizeMatchTitle(it.vod_name || it.title);
        if (nt && seenResolvedTitles.has(nt)) continue;
        const srcObj = topUpSources.find((s) => s.key === it._sourceKey) || topUpSources[0];
        const built = buildCuratedVodItem(it, null, srcObj, sources, catDef, basePrefix);
        if (seenResolvedIds.has(built.vod_id)) continue;
        seenResolvedIds.add(built.vod_id);
        if (nt) seenResolvedTitles.add(nt);
        resolvedItems.push(built);
        if (resolvedItems.length >= 26) break;
      }
    }

    if (resolvedItems.length > 0) {
      const hasMore =
        pg < 30 &&
        (pool.anyBatchFull || pool.fallbackContinues || resolvedItems.length >= 16);
      pagecount = hasMore ? pg + 1 : pg;
      total = hasMore ? pagecount * Math.max(20, resolvedItems.length) : (pg - 1) * 20 + resolvedItems.length;
    } else {
      const fallbackRes = await fetchMacCmsHotFallback(
        sources,
        workerOrigin,
        activeToken,
        env,
        catDef.kind,
        catDef.region,
        "all",
        "hot",
        pg,
        catDef.sub
      );
      const rawList = Array.isArray(fallbackRes && fallbackRes.items) ? fallbackRes.items : [];
      for (let i = 0; i < rawList.length; i++) {
        const it = rawList[i];
        if (!hasPlayableM3u8(it)) continue;
        if (kidsSafeCategory && (KIDS_UNSAFE_TITLE_RE.test(it.vod_name || "") || KIDS_UNSAFE_TYPE_RE.test(it.type_name || ""))) {
          continue;
        }
        const srcObj = sources.find((s) => s.key === it._sourceKey) || sources[0];
        const built = buildCuratedVodItem(it, null, srcObj, sources, catDef, basePrefix);
        if (seenResolvedIds.has(built.vod_id)) continue;
        seenResolvedIds.add(built.vod_id);
        resolvedItems.push(built);
        if (resolvedItems.length >= 24) break;
      }
      const rawPc = Number((fallbackRes && fallbackRes.pageCount) || 0);
      pagecount =
        resolvedItems.length > 0
          ? Math.min(30, Math.max(pg, rawPc || (resolvedItems.length >= 16 ? pg + 1 : pg)))
          : pg;
      total = Number((fallbackRes && fallbackRes.total) || resolvedItems.length);
    }
  }

  const resp = emitCuratedResponse(
    {
      page: pg,
      pagecount,
      limit: Math.max(20, resolvedItems.length),
      total,
      class: classList,
      list: resolvedItems,
    },
    wantsXml,
    1800,
    xSourceHeader
  );
  await storeCuratedEdgeCache(resp, resolvedItems.length);
  return resp;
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
  async fetch(request, env = {}, ctx = null) {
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
          "/vod/kids/api.php/provide/vod/at/xml",
          "/vod/curated/api.php/provide/vod/at/xml",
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
      const allowedKinds = ["tv", "movie", "variety", "anime", "kids", "streaming", "cn_platform"];
      const kind = allowedKinds.includes(query.kind) ? query.kind : "tv";
      const region = ["all", "cn", "hk_tw", "jp_kr", "west"].includes(query.region) ? query.region : "all";
      const sub = String(query.sub || "all").trim().toLowerCase() || "all";
      const year = query.year || "all";
      const sort = ["hot", "latest", "rating", "year_desc"].includes(query.sort) ? query.sort : "hot";
      const pg = Math.max(1, Number(query.pg || 1));
      const pageSize = 20;

      const edgeCache = typeof caches !== "undefined" && caches.default ? caches.default : null;
      const cacheReq = edgeCache
        ? new Request(
            "https://cache.internal/discover/hot?" +
              new URLSearchParams({ kind, sub, region, year, sort, pg: String(pg) }).toString()
          )
        : null;
      if (edgeCache && cacheReq) {
        try {
          const cached = await edgeCache.match(cacheReq);
          if (cached) {
            return cached;
          }
        } catch (_cacheErr) {}
      }

      const storeEdgeCache = async (resp, itemCount) => {
        if (!edgeCache || !cacheReq || !resp || resp.status !== 200 || itemCount <= 0) return;
        const putPromise = edgeCache.put(cacheReq, resp.clone()).catch(() => {});
        if (ctx && typeof ctx.waitUntil === "function") {
          ctx.waitUntil(putPromise);
        } else {
          await putPromise;
        }
      };

      const skipDouban = kind === "kids" && sub === "phonics";

      if (!skipDouban) {
        try {
          const pool = await fetchDoubanHotPool(kind, region, sub, year, sort, pg);
          let filtered = pool.items.filter((it) => {
            if (kind === "kids" && KIDS_UNSAFE_TITLE_RE.test(it.title || "")) return false;
            if (kind !== "kids" && kind !== "streaming" && kind !== "cn_platform" && region !== "all" && it.region !== region) {
              return false;
            }
            if (it.year && !matchesYearFilter(it.year, year)) return false;
            return true;
          });

          if (filtered.length > 0) {
            if (sort === "rating") {
              filtered = filtered.slice().sort((a, b) => (Number(b.rating || 0) - Number(a.rating || 0)) || (a.hotRank - b.hotRank));
            } else if (sort === "latest" || sort === "year_desc") {
              filtered = filtered.slice().sort((a, b) => (Number(b.year || 0) - Number(a.year || 0)) || (a.hotRank - b.hotRank));
            }
          }

          const startIdx = pool.pageInChunk * pageSize;
          const pageItems = filtered
            .slice(startIdx, startIdx + pageSize)
            .map((it) => Object.assign({}, it, { cover: proxifyImageUrl(it.cover, basePrefix) }));

          if (pageItems.length > 0 || (pg > 1 && pool.allOk && pool.items.length === 0)) {
            const hasMore =
              pg < 30 &&
              pageItems.length > 0 &&
              ((startIdx + pageSize) < filtered.length || pool.anyBatchFull || pool.fallbackContinues);
            const resp = jsonResponse(
              {
                source: "douban",
                kind,
                sub,
                region,
                year,
                sort,
                page: pg,
                pageCount: hasMore ? pg + 1 : pg,
                total: filtered.length,
                totalKnown: false,
                hasMore,
                items: pageItems,
              },
              200,
              { "Cache-Control": "public, max-age=600" }
            );
            await storeEdgeCache(resp, pageItems.length);
            return resp;
          }
        } catch (_err) {
          // Fall through to MacCMS heat-ranked discovery
        }
      }

      try {
        const fallbackRes = await fetchMacCmsHotFallback(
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
        const fallbackItems = Array.isArray(fallbackRes && fallbackRes.items) ? fallbackRes.items : [];
        const realPageCount = Math.max(
          pg,
          (fallbackRes && fallbackRes.pageCount) || (fallbackItems.length >= pageSize ? pg + 1 : pg)
        );
        const totalKnown = Boolean(fallbackRes && fallbackRes.pageCount > 0);
        const hasMore = pg < realPageCount;
        const pageItems = fallbackItems
          .slice(0, pageSize)
          .map((it) => Object.assign({}, it, { cover: proxifyImageUrl(it.cover, basePrefix) }));
        const resp = jsonResponse(
          {
            source: "maccms-hot",
            kind,
            sub,
            region,
            year,
            sort,
            page: pg,
            pageCount: realPageCount,
            total: (fallbackRes && fallbackRes.total) || fallbackItems.length,
            totalKnown,
            hasMore,
            items: pageItems,
          },
          200,
          { "Cache-Control": "public, max-age=600" }
        );
        await storeEdgeCache(resp, pageItems.length);
        return resp;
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

      const edgeCache = typeof caches !== "undefined" && caches.default ? caches.default : null;
      const cacheReq = edgeCache
        ? new Request(
            "https://cache.internal/m3u8?" +
              new URLSearchParams({
                url: parsedTarget.href,
                ad: adFilterEnabled ? "1" : "0",
              }).toString()
          )
        : null;
      if (edgeCache && cacheReq) {
        try {
          const cached = await edgeCache.match(cacheReq);
          if (cached) {
            return cached;
          }
        } catch (_cacheErr) {}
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
        const m3u8Resp = textResponse(
          cleaned,
          "application/vnd.apple.mpegurl; charset=utf-8",
          200,
          { "Cache-Control": "public, max-age=300" }
        );
        if (edgeCache && cacheReq) {
          const putPromise = edgeCache.put(cacheReq, m3u8Resp.clone()).catch(() => {});
          if (ctx && typeof ctx.waitUntil === "function") {
            ctx.waitUntil(putPromise);
          } else {
            await putPromise;
          }
        }
        return m3u8Resp;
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

      if (sourceKey === "curated" || sourceKey === "kids") {
        return await handleCuratedVodRequest(
          query,
          wantsXml,
          sources,
          workerOrigin,
          activeToken,
          env,
          ctx,
          sourceKey
        );
      }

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
