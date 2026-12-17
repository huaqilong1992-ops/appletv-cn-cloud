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
  "伦理|福利|写真|里番|解说|预告|短剧|资讯|成人|情色|午夜|18\\+|AV|理论|三级|主播|女优";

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
 * followed by up to 5 individual healthy sources for global search & fallback.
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

  const individual = (sources || []).slice(0, 5).map((src) => ({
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
    (sources || []).slice(0, 5).map((s) => ({ title: s.title, value: s.key }))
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
          ? sources.slice(0, 4)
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
