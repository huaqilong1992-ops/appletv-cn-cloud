#!/usr/bin/env python3
"""Full local verification harness for appletv-cn-cloud.

Runs with `/usr/bin/python3` (Python 3.9+ stdlib) and macOS `osascript -l JavaScript`
so no Node.js or Wrangler installation is required.
"""

import json
import os
import re
import subprocess
import sys
import tempfile
import unittest

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IPTV_DIR = os.path.join(ROOT_DIR, "iptv")
VOD_DIR = os.path.join(ROOT_DIR, "vod")
WORKER_JS = os.path.join(ROOT_DIR, "worker", "src", "index.js")
WRANGLER_TOML = os.path.join(ROOT_DIR, "worker", "wrangler.toml")
IPTV_CONFIG = os.path.join(IPTV_DIR, "config.json")
VOD_CONFIG = os.path.join(VOD_DIR, "config.json")
WORKFLOW_IPTV = os.path.join(ROOT_DIR, ".github", "workflows", "iptv-update.yml")
WORKFLOW_VOD = os.path.join(ROOT_DIR, ".github", "workflows", "vod-update.yml")
WORKFLOW_WORKER = os.path.join(ROOT_DIR, ".github", "workflows", "deploy-worker.yml")


def run_python_unittests():
    print("[1/4] Running IPTV & VOD Python unit tests...")
    loader = unittest.TestLoader()
    suite = unittest.TestSuite()
    suite.addTests(loader.discover(IPTV_DIR, pattern="test_*.py", top_level_dir=IPTV_DIR))
    suite.addTests(loader.discover(VOD_DIR, pattern="test_*.py", top_level_dir=VOD_DIR))
    runner = unittest.TextTestRunner(verbosity=2)
    result = runner.run(suite)
    if not result.wasSuccessful():
        raise AssertionError("Python unit tests failed")


def run_iptv_e2e_fixture():
    print("[2/4] Running end-to-end IPTV builder against offline fixture...")
    sample_fixture = """#EXTM3U
#EXTINF:-1 tvg-name="CCTV1综合" group-title="央视",CCTV1综合 HD
https://cdn.example.com/live/cctv1.m3u8
#EXTINF:-1 tvg-name="广东卫视" group-title="卫视",广东卫视 4K
https://cdn.example.com/live/gdws.m3u8
#EXTINF:-1 tvg-name="TVB翡翠台" group-title="港澳台",翡翠台
https://cdn.example.com/live/jade.m3u8
#EXTINF:-1 tvg-name="金鹰卡通" group-title="少儿",金鹰卡通
https://cdn.example.com/live/jykt.m3u8
#EXTINF:-1 tvg-name="CCTV9纪录" group-title="纪录",CCTV-9纪录
https://cdn.example.com/live/cctv9.m3u8
#EXTINF:-1 tvg-name="购物频道" group-title="购物",测试购物频道
https://cdn.example.com/live/shop.m3u8
"""
    with tempfile.TemporaryDirectory() as tmpdir:
        in_path = os.path.join(tmpdir, "sample.m3u")
        out_path = os.path.join(tmpdir, "iplaytv.m3u")
        rep_path = os.path.join(tmpdir, "iplaytv-report.json")
        with open(in_path, "w", encoding="utf-8") as fh:
            fh.write(sample_fixture)

        cmd = [
            sys.executable,
            os.path.join(IPTV_DIR, "build_m3u.py"),
            "--config",
            IPTV_CONFIG,
            "--offline-input",
            in_path,
            "--no-probe",
            "--output",
            out_path,
            "--report",
            rep_path,
        ]
        subprocess.run(cmd, check=True)

        with open(out_path, "r", encoding="utf-8") as fh:
            m3u_text = fh.read()
        with open(rep_path, "r", encoding="utf-8") as fh:
            report = json.load(fh)

        assert m3u_text.startswith('#EXTM3U x-tvg-url="https://epg.112114.xyz/pp.xml"'), "Missing EPG header"
        for expected_group in ("央视", "卫视", "港澳台", "少儿动画", "纪录片"):
            assert f'group-title="{expected_group}"' in m3u_text, f"Missing group {expected_group}"
        assert "购物频道" not in m3u_text, "Blocked channel leaked into output"
        assert report["stats"]["kept_streams"] == 5, f"Unexpected stream count: {report['stats']}"
        print("  -> E2E IPTV generation OK (5 clean streams across 5 groups)")


def validate_configs_and_workflows():
    print("[3/4] Validating JSON, wrangler.toml, and GitHub workflow files...")
    with open(IPTV_CONFIG, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)
    assert "groups" in cfg and len(cfg["groups"]) == 5, "Expected 5 minimalist IPTV groups"
    assert cfg.get("ipv6_mode") == "ipv4_only", "Expected ipv4_only for Apple TV Surge config"

    with open(VOD_CONFIG, "r", encoding="utf-8") as fh:
        vod_cfg = json.load(fh)
    assert len(vod_cfg.get("registries", [])) >= 2, "Expected at least 2 VOD registries"

    with open(WRANGLER_TOML, "r", encoding="utf-8") as fh:
        toml_text = fh.read()
    for token in ('name = "appletv-cn-gateway"', 'main = "src/index.js"', "VOD_SOURCES_URL", "IPTV_M3U_URL"):
        assert token in toml_text, f"Missing {token} in wrangler.toml"

    with open(WORKFLOW_IPTV, "r", encoding="utf-8") as fh:
        wf_iptv = fh.read()
    assert "iptv/build_m3u.py" in wf_iptv and "dist/iplaytv.m3u" in wf_iptv

    with open(WORKFLOW_VOD, "r", encoding="utf-8") as fh:
        wf_vod = fh.read()
    assert "vod/update_sources.py" in wf_vod and "dist/vod-sources.json" in wf_vod

    with open(WORKFLOW_WORKER, "r", encoding="utf-8") as fh:
        wf_worker = fh.read()
    assert "cloudflare/wrangler-action@v3" in wf_worker and "CLOUDFLARE_API_TOKEN" in wf_worker
    print("  -> Config and workflow structure checks OK")


def _prepare_worker_js_for_jxa(js_source):
    # Strip ES module exports so osascript JXA can evaluate all helper functions cleanly
    marker = "export default {"
    idx = js_source.find(marker)
    transformed = js_source[:idx] if idx != -1 else js_source
    transformed = re.sub(r"^export\s+(?=(const|let|var|function|async\s+function)\b)", "", transformed, flags=re.MULTILINE)
    return transformed


def run_worker_js_tests():
    print("[4/4] Running Cloudflare Worker JS logic assertions via osascript (JXA)...")
    with open(WORKER_JS, "r", encoding="utf-8") as fh:
        worker_src = fh.read()

    jxa_body = _prepare_worker_js_for_jxa(worker_src)

    js_assertions = r"""
function assert(cond, msg) {
  if (!cond) {
    throw new Error("JS Assertion failed: " + msg);
  }
}

var origin = "https://gw.example.workers.dev";
var token = "secret123";

// 1. Media playlist: strips discontinuity ad splice, resolves relative segments to direct CDN URLs
var mediaM3u8 = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  "#EXT-X-TARGETDURATION:10",
  '#EXT-X-KEY:METHOD=AES-128,URI="/keys/enc.key"',
  "#EXTINF:60.0,",
  "seg_001.ts",
  "#EXTINF:60.0,",
  "seg_002.ts",
  "#EXT-X-DISCONTINUITY",
  "#EXTINF:10.0,",
  "https://ad-cdn.other.net/ads/casino_01.ts",
  "#EXTINF:10.0,",
  "https://ad-cdn.other.net/ads/casino_02.ts",
  "#EXT-X-DISCONTINUITY",
  "#EXTINF:60.0,",
  "seg_003.ts",
  "#EXT-X-ENDLIST"
].join("\n");

var cleanedMedia = cleanM3u8Playlist(
  mediaM3u8,
  "https://video.cdn.example.com/hls/ep1/index.m3u8",
  origin,
  token,
  { enableAdFilter: true, maxBlockSeconds: 45, maxBlockSegments: 10 }
);
assert(cleanedMedia.indexOf("casino_01.ts") === -1, "Ad segment casino_01.ts should be stripped");
assert(cleanedMedia.indexOf("https://video.cdn.example.com/hls/ep1/seg_001.ts") !== -1, "Relative seg_001.ts must resolve to CDN URL");
assert(cleanedMedia.indexOf("https://video.cdn.example.com/hls/ep1/seg_003.ts") !== -1, "Main seg_003.ts must be retained");
assert(cleanedMedia.indexOf('URI="https://video.cdn.example.com/keys/enc.key"') !== -1, "EXT-X-KEY relative URI must resolve");
assert(cleanedMedia.indexOf("#EXT-X-PLAYLIST-TYPE:VOD") !== -1, "VOD playlist with ENDLIST must advertise PLAYLIST-TYPE:VOD");

// 2. Fail-safe test: if >50% duration would be stripped, keep playlist intact
var shortMainPlusBigAd = [
  "#EXTM3U",
  "#EXT-X-TARGETDURATION:10",
  "#EXTINF:5.0,",
  "https://video.cdn.example.com/main/1.ts",
  "#EXT-X-DISCONTINUITY",
  "#EXTINF:30.0,",
  "https://ad-cdn.other.net/ads/2.ts",
  "#EXT-X-ENDLIST"
].join("\n");

var failSafeOut = cleanM3u8Playlist(
  shortMainPlusBigAd,
  "https://video.cdn.example.com/main/index.m3u8",
  origin,
  token,
  { enableAdFilter: true, maxBlockSeconds: 45, maxBlockSegments: 10 }
);
assert(failSafeOut.indexOf("https://ad-cdn.other.net/ads/2.ts") !== -1, "Fail-safe must keep playlist intact when >=50% duration would be removed");

// 3. Master playlist routes nested m3u8 through Worker /m3u8
var masterM3u8 = [
  "#EXTM3U",
  '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080',
  "1080p/playlist.m3u8"
].join("\n");

var cleanedMaster = cleanM3u8Playlist(
  masterM3u8,
  "https://video.cdn.example.com/hls/master.m3u8",
  origin,
  token,
  { enableAdFilter: true }
);
assert(
  cleanedMaster.indexOf(origin + "/t/" + token + "/m3u8?url=" + encodeURIComponent("https://video.cdn.example.com/hls/1080p/playlist.m3u8")) !== -1,
  "Master playlist sub-stream should route through Worker /t/<token>/m3u8"
);

// 4. MacCMS XML filtering & M3U8 link rewriting
var sampleXml = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<rss version="5.1">',
  '  <class><ty id="1">电影</ty><ty id="99">伦理片</ty></class>',
  '  <list>',
  '    <video><tid>1</tid><type>电影</type><name><![CDATA[流浪地球]]></name><dl><dd flag="m3u8"><![CDATA[HD$https://cdn.example.com/movie/index.m3u8]]></dd></dl></video>',
  '    <video><tid>99</tid><type>伦理片</type><name><![CDATA[测试禁忌片]]></name><dl><dd flag="m3u8"><![CDATA[HD$https://cdn.example.com/bad/index.m3u8]]></dd></dl></video>',
  '  </list>',
  '</rss>'
].join("\n");

var outXml = filterMacCmsXml(sampleXml, origin, token, { enableAdFilter: true });
assert(outXml.indexOf("伦理片") === -1 && outXml.indexOf("测试禁忌片") === -1, "Blocked XML category/video must be stripped");
assert(outXml.indexOf("流浪地球") !== -1, "Clean movie must be kept in XML");
assert(outXml.indexOf(origin + "/t/" + token + "/m3u8?url=" + encodeURIComponent("https://cdn.example.com/movie/index.m3u8")) !== -1, "XML m3u8 URL must be rewritten with path token");

// 5. MacCMS JSON filtering, M3U8 link rewriting & JSON->XML conversion
var sampleJson = {
  page: 1,
  pagecount: 2,
  limit: 20,
  total: 25,
  class: [{ type_id: 1, type_name: "连续剧" }, { type_id: 2, type_name: "短剧爽剧" }],
  list: [
    {
      vod_id: 10,
      type_id: 1,
      type_name: "连续剧",
      vod_name: "繁花",
      vod_play_from: "kuaikan$$$lzm3u8",
      vod_play_url: "第1集$https://cdn.example.com/play.html$$$第1集$https://cdn.example.com/drama/ep1.m3u8"
    },
    { vod_id: 11, type_id: 2, type_name: "短剧爽剧", vod_name: "霸总短剧", vod_play_url: "第1集$https://cdn.example.com/short/ep1.m3u8" }
  ]
};
var outJson = filterMacCmsJson(sampleJson, origin, token, { enableAdFilter: true });
assert(outJson.class.length === 1 && outJson.class[0].type_name === "连续剧", "JSON blocked class must be filtered");
assert(outJson.list.length === 1 && outJson.list[0].vod_name === "繁花", "JSON blocked item must be filtered");
assert(outJson.list[0].vod_play_url.indexOf(origin + "/t/" + token + "/m3u8?url=") !== -1, "JSON m3u8 URL must be rewritten");

var convertedXml = jsonToMacCmsXml(outJson);
assert(convertedXml.indexOf("<rss version=\"5.1\">") !== -1, "jsonToMacCmsXml must emit RSS 5.1 XML");
assert(convertedXml.indexOf("<dd flag=\"lzm3u8\">") !== -1 && convertedXml.indexOf("play.html") === -1, "jsonToMacCmsXml must pick M3U8 play group");

// 6. Path token parser, Syncnext & Forward schema verification
var tokenParsed = extractPathToken("/t/secret123/vod/auto/api.php/provide/vod/at/xml");
assert(tokenParsed.pathToken === "secret123" && tokenParsed.routePath === "/vod/auto/api.php/provide/vod/at/xml", "Path token extraction failed");

var syncSources = buildSyncnextSources(DEFAULT_SOURCES, origin, token);
assert(syncSources.length === 5, "Expected KidsCurated + LivingRoomCurated + AutoPrimary + 2 template Syncnext sources");
assert(syncSources[0].name === "KidsCurated" && syncSources[0].Top === true && syncSources[0].title === "安谧小影院", "First Syncnext source must be pinned KidsCurated (安谧小影院)");
assert(syncSources[0].api === origin + "/t/" + token + "/vod/kids/api.php/provide/vod/at/xml", "KidsCurated API URL mismatch");
assert(syncSources[0].api.indexOf("?") === -1, "Syncnext kids API URL must NOT contain query '?' so Syncnext can append ?ac=...");
assert(syncSources[1].name === "LivingRoomCurated" && syncSources[1].Top === true && syncSources[1].title === "客厅精选", "Second Syncnext source must be pinned LivingRoomCurated (客厅精选)");
assert(syncSources[1].api === origin + "/t/" + token + "/vod/curated/api.php/provide/vod/at/xml", "LivingRoomCurated API URL mismatch");
assert(syncSources[1].api.indexOf("?") === -1, "Syncnext curated API URL must NOT contain query '?' so Syncnext can append ?ac=...");
assert(syncSources[2].name === "AutoPrimary" && syncSources[2].Top === false, "Third Syncnext source must be AutoPrimary with Top=false");
assert(syncSources[2].api === origin + "/t/" + token + "/vod/auto/api.php/provide/vod/at/xml", "AutoPrimary API URL mismatch");
assert(syncSources[2].api.indexOf("?") === -1, "Syncnext auto API URL must NOT contain query '?'");

var twelveSources = [];
for (var si = 1; si <= 12; si++) {
  twelveSources.push({ key: "src" + si, id: "id-" + si, title: "源" + si, name: "Src" + si, api: "https://s" + si + ".example.com/vod" });
}
var cappedSync = buildSyncnextSources(twelveSources, origin, token);
assert(cappedSync.length === 13, "buildSyncnextSources must return KidsCurated + LivingRoomCurated + AutoPrimary + 10 sources when given 12");

assert(isCategoryBlocked("儿童儿歌") === false, "儿童儿歌 must not be blocked");
assert(isCategoryBlocked("Netflix自制剧") === false, "Netflix自制剧 must not be blocked");
assert(isCategoryBlocked("擦边短剧") === true, "擦边短剧 must be blocked");

var fwdManifest = buildForwardManifest(origin, token);
assert(
  fwdManifest.widgets.length === 1 &&
  fwdManifest.widgets[0].version === "2.0.0" &&
  fwdManifest.widgets[0].url === origin + "/t/" + token + "/forward/vod-widget.js",
  "Forward manifest widget URL/version mismatch"
);

var fwdJs = buildForwardWidgetJs(DEFAULT_SOURCES, origin, token);
assert(
  fwdJs.indexOf("WidgetMetadata") !== -1 &&
  fwdJs.indexOf("loadVodList") !== -1 &&
  fwdJs.indexOf("loadDiscover") !== -1 &&
  fwdJs.indexOf("loadDetail") !== -1 &&
  fwdJs.indexOf("腾讯视频") !== -1 &&
  fwdJs.indexOf("芒果TV") !== -1 &&
  fwdJs.indexOf("优酷") !== -1 &&
  fwdJs.indexOf("爱奇艺") !== -1 &&
  fwdJs.indexOf("热门综艺") !== -1 &&
  fwdJs.indexOf("儿童动画") !== -1,
  "Forward widget JS invalid or missing v2 curated modules"
);
new Function(fwdJs);

// 7. Web Cinema HTML5 UI & inline <script> syntax verification
var webHtml = buildWebPlayerHtml(origin, token);
assert(webHtml.indexOf("<!DOCTYPE html>") === 0, "Web player must start with HTML5 doctype");
assert(webHtml.indexOf(origin + "/t/" + token) !== -1, "Web player must embed path-token BASE");
assert(webHtml.indexOf("/iptv/iplaytv.m3u") !== -1 && webHtml.indexOf("hls.min.js") !== -1, "Web player missing IPTV or hls.js fallback");
assert(
  webHtml.indexOf("首页") !== -1 &&
  webHtml.indexOf("剧集") !== -1 &&
  webHtml.indexOf("海外平台") !== -1 &&
  webHtml.indexOf("全部片源") !== -1 &&
  webHtml.indexOf("儿童动画") !== -1 &&
  webHtml.indexOf("英文儿歌与拼读") !== -1 &&
  webHtml.indexOf("Disney+ 迪士尼") !== -1 &&
  webHtml.indexOf("heroBillboard") !== -1 &&
  webHtml.indexOf("homeRows") !== -1 &&
  webHtml.indexOf("browseView") !== -1 &&
  webHtml.indexOf("regionSelect") !== -1 &&
  webHtml.indexOf("yearSelect") !== -1 &&
  webHtml.indexOf("sortSelect") !== -1 &&
  webHtml.indexOf("catSelect") !== -1 &&
  webHtml.indexOf("versionGrid") !== -1 &&
  webHtml.indexOf("#e50914") !== -1 &&
  webHtml.indexOf("港澳台") !== -1 &&
  webHtml.indexOf("日韩") !== -1 &&
  webHtml.indexOf("欧美") !== -1 &&
  webHtml.indexOf('referrerpolicy="no-referrer"') !== -1 &&
  webHtml.indexOf("apple-mobile-web-app-capable") !== -1 &&
  webHtml.indexOf("white-space: nowrap") !== -1 &&
  webHtml.indexOf("更多片源请翻页") !== -1 &&
  webHtml.indexOf("hasMore") !== -1 &&
  webHtml.indexOf('preload="auto"') !== -1 &&
  webHtml.indexOf("bufferStatusBadge") !== -1 &&
  webHtml.indexOf("togglePlayerModeBtn") !== -1 &&
  webHtml.indexOf("playbackRateSelect") !== -1 &&
  webHtml.indexOf("maxBufferLength") !== -1 &&
  webHtml.indexOf("startFragPrefetch") !== -1 &&
  webHtml.indexOf("backBufferLength") !== -1 &&
  webHtml.indexOf("跳片头") !== -1 &&
  webHtml.indexOf('data-view="variety"') !== -1 &&
  webHtml.indexOf("cnPlatSubSelect") !== -1 &&
  webHtml.indexOf("腾讯视频热播") !== -1 &&
  webHtml.indexOf("芒果TV热播") !== -1 &&
  webHtml.indexOf("优酷热播") !== -1 &&
  webHtml.indexOf("爱奇艺热播") !== -1 &&
  webHtml.indexOf("theater-shell") !== -1 &&
  webHtml.indexOf("theater-topbar") !== -1 &&
  webHtml.indexOf("theater-sidebar") !== -1 &&
  webHtml.indexOf("skipIntroOverlayBtn") !== -1 &&
  webHtml.indexOf("nextEpBtn") !== -1 &&
  webHtml.indexOf("theaterInfoTitle") !== -1 &&
  webHtml.indexOf("theaterMetaRow") !== -1 &&
  webHtml.indexOf("ep-grid-wide") !== -1 &&
  webHtml.indexOf("cinema-vod-seg-v1") !== -1 &&
  webHtml.indexOf("createCachedFragLoader") !== -1 &&
  webHtml.indexOf("startBackgroundEpisodePrefetch") !== -1 &&
  webHtml.indexOf("pruneCachedEpisodes") !== -1 &&
  webHtml.indexOf("fLoader") !== -1,
  "Web player missing Netflix UI / disk cache engine / prefetcher controls"
);
var scriptOpen = webHtml.indexOf("<script>");
var scriptClose = webHtml.lastIndexOf("</" + "script>");
assert(scriptOpen !== -1 && scriptClose > scriptOpen, "Missing inline script block in Web player");
var inlineJs = webHtml.slice(scriptOpen + 8, scriptClose);
assert(inlineJs.indexOf("proxifyCover") !== -1 && inlineJs.indexOf("collectVodMatches") !== -1 && inlineJs.indexOf("img-failed") !== -1, "Inline script missing required helpers");
// Validate browser JS parses cleanly with zero syntax errors
new Function(inlineJs);

// 8. Image proxy host whitelist & cover URL rewrite checks
assert(isAllowedImageHost("img3.doubanio.com") === true, "img3.doubanio.com must be allowed");
assert(isAllowedImageHost("doubanio.com") === true, "doubanio.com must be allowed");
assert(isAllowedImageHost("movie.douban.com") === true, "movie.douban.com must be allowed");
assert(isAllowedImageHost("evil.com") === false, "evil.com must be rejected");
assert(isAllowedImageHost("doubanio.com.evil.com") === false, "spoofed suffix doubanio.com.evil.com must be rejected");
assert(isAllowedImageHost("127.0.0.1") === false, "loopback IP must be rejected");

var testPrefix = origin + "/t/" + token;
var doubanSampleUrl = "https://img3.doubanio.com/view/photo/s_ratio_poster/public/p1.jpg";
assert(
  proxifyImageUrl(doubanSampleUrl, testPrefix) === testPrefix + "/img?url=" + encodeURIComponent(doubanSampleUrl),
  "Douban poster URL must be rewritten through /img proxy"
);
assert(
  proxifyImageUrl("https://cdn.example.com/poster.jpg", testPrefix) === "https://cdn.example.com/poster.jpg",
  "Non-Douban poster URL must remain unchanged"
);

// 9. Region normalization, year matching, MacCMS heat ranking & Douban parsing
assert(normalizeRegionBucket("中国大陆", "国产剧") === "cn", "Expected cn region");
assert(normalizeRegionBucket("中国香港", "港台剧") === "hk_tw", "Expected hk_tw region");
assert(normalizeRegionBucket("韩国", "韩国剧") === "jp_kr", "Expected jp_kr region");
assert(normalizeRegionBucket("美国", "欧美剧") === "west", "Expected west region");

assert(matchesYearFilter("2026", "2026") === true, "Exact year 2026 should match");
assert(matchesYearFilter("2025", "2026") === false, "2025 should not match 2026");
assert(matchesYearFilter("2019", "earlier") === true, "2019 should match earlier");
assert(matchesYearFilter("2023", "earlier") === false, "2023 should not match earlier");

var rankedHot = rankHotMacCmsItems([
  { vod_id: 1, vod_year: "2022", vod_hits: 99999, vod_douban_score: "9.0", vod_time: "2026-01-01 00:00:00" },
  { vod_id: 2, vod_year: "2026", vod_hits: 200, vod_douban_score: "7.5", vod_time: "2026-12-16 00:00:00" },
  { vod_id: 3, vod_year: "2026", vod_hits: 1500, vod_douban_score: "8.2", vod_time: "2026-12-15 00:00:00" }
], "hot");
assert(rankedHot[0].vod_id === 3 && rankedHot[1].vod_id === 2, "Hot rank must prioritize 2026 hits over old 2022 hits");

var rankedRating = rankHotMacCmsItems(rankedHot, "rating");
assert(rankedRating[0].vod_id === 1, "Rating rank must sort highest score first");

var rankedYearDesc = rankHotMacCmsItems([
  { vod_id: 10, vod_year: "2021", vod_hits: 99999, vod_douban_score: "9.2", vod_time: "2026-01-01 00:00:00" },
  { vod_id: 11, vod_year: "2026", vod_hits: 100, vod_douban_score: "7.1", vod_time: "2026-10-01 00:00:00" }
], "year_desc");
assert(rankedYearDesc[0].vod_id === 11, "Year desc rank must sort newest year first");

var doubanSearchUrl = buildDoubanNewSearchUrl("电视剧", "韩国", "2024", "rating", "T");
assert(
  doubanSearchUrl.indexOf("sort=S") !== -1 &&
  (doubanSearchUrl.indexOf("year_range=2024,2024") !== -1 || doubanSearchUrl.indexOf("year_range=2024%2C2024") !== -1) &&
  doubanSearchUrl.indexOf(encodeURIComponent("电视剧")) !== -1 &&
  doubanSearchUrl.indexOf(encodeURIComponent("韩国")) !== -1 &&
  doubanSearchUrl.indexOf("start=0") !== -1,
  "Douban new_search_subjects URL must include sort=S, year_range=2024,2024, encoded tags and countries"
);

var doubanDisneyUrl = buildDoubanNewSearchUrl("迪士尼", "", "all", "hot", "U", 40, "动画");
assert(
  doubanDisneyUrl.indexOf("start=40") !== -1 &&
  doubanDisneyUrl.indexOf("genres=" + encodeURIComponent("动画")) !== -1 &&
  doubanDisneyUrl.indexOf("tags=" + encodeURIComponent("迪士尼")) !== -1,
  "Douban new_search_subjects URL must encode genres and start offset"
);

var kidsPlan1 = getDoubanPagePlan("kids", "all", "all", "all", "hot", 1);
var kidsPlan3 = getDoubanPagePlan("kids", "all", "all", "all", "hot", 3);
assert(
  kidsPlan1.specs.length === 1 &&
  kidsPlan1.pageInChunk === 0 &&
  kidsPlan1.specs[0].url.indexOf("start=0") !== -1,
  "kids/all pg=1 plan should fetch single spec at start=0"
);
assert(
  kidsPlan3.specs.length === 1 &&
  kidsPlan3.pageInChunk === 0 &&
  kidsPlan3.specs[0].url.indexOf("start=40") !== -1,
  "kids/all pg=3 plan should fetch single spec at start=40"
);

var disneyKidsPlan1 = getDoubanPagePlan("kids", "all", "disney", "all", "hot", 1);
var disneyKidsPlan2 = getDoubanPagePlan("kids", "all", "disney", "all", "hot", 2);
var disneyKidsPlan3 = getDoubanPagePlan("kids", "all", "disney", "all", "hot", 3);
assert(
  disneyKidsPlan1.specs.length === 1 &&
  disneyKidsPlan1.specs[0].url.indexOf(encodeURIComponent("皮克斯")) !== -1 &&
  disneyKidsPlan1.specs[0].url.indexOf("genres=" + encodeURIComponent("动画")) !== -1 &&
  disneyKidsPlan1.specs[0].url.indexOf("start=0") !== -1 &&
  disneyKidsPlan2.specs.length === 1 &&
  disneyKidsPlan2.specs[0].url.indexOf(encodeURIComponent("迪士尼")) !== -1 &&
  disneyKidsPlan2.specs[0].url.indexOf("genres=" + encodeURIComponent("动画")) !== -1 &&
  disneyKidsPlan2.specs[0].url.indexOf("start=0") !== -1 &&
  disneyKidsPlan3.specs.length === 1 &&
  disneyKidsPlan3.specs[0].url.indexOf(encodeURIComponent("皮克斯")) !== -1 &&
  disneyKidsPlan3.specs[0].url.indexOf("genres=" + encodeURIComponent("动画")) !== -1 &&
  disneyKidsPlan3.specs[0].url.indexOf("start=20") !== -1,
  "kids/disney must round-robin 皮克斯/迪士尼 with genres=动画 and 1 spec per page"
);

var streamPlan1 = getDoubanPagePlan("streaming", "all", "all", "all", "hot", 1);
var streamPlan2 = getDoubanPagePlan("streaming", "all", "all", "all", "hot", 2);
var streamPlan5 = getDoubanPagePlan("streaming", "all", "all", "all", "hot", 5);
assert(
  streamPlan1.specs.length === 1 &&
  streamPlan1.specs[0].url.indexOf("tags=Netflix") !== -1 &&
  streamPlan1.specs[0].url.indexOf("start=0") !== -1 &&
  streamPlan2.specs.length === 1 &&
  streamPlan2.specs[0].url.indexOf("tags=Disney") !== -1 &&
  streamPlan2.specs[0].url.indexOf("start=0") !== -1 &&
  streamPlan5.specs.length === 1 &&
  streamPlan5.specs[0].url.indexOf("tags=Netflix") !== -1 &&
  streamPlan5.specs[0].url.indexOf("start=20") !== -1,
  "streaming/all must round-robin 1 platform per page and advance start offset on pg=5"
);

var tvCnPlan1 = getDoubanPagePlan("tv", "cn", "all", "all", "hot", 1);
var tvCnPlan3 = getDoubanPagePlan("tv", "cn", "all", "all", "hot", 3);
assert(
  tvCnPlan1.fallbackContinues === true &&
  tvCnPlan1.specs.length === 1 &&
  tvCnPlan1.specs[0].url.indexOf("tv_domestic") !== -1 &&
  tvCnPlan1.specs[0].url.indexOf("start=0&count=20") !== -1 &&
  tvCnPlan3.specs.length === 1 &&
  tvCnPlan3.specs[0].url.indexOf("new_search_subjects") !== -1 &&
  tvCnPlan3.specs[0].url.indexOf(encodeURIComponent("中国大陆")) !== -1 &&
  tvCnPlan3.specs[0].url.indexOf("start=0") !== -1,
  "tv/cn must use tv_domestic count=20 on pg=1 with fallbackContinues and switch to new_search_subjects on pg=3"
);

var rexxarRecUrl = buildDoubanRexxarRecommendUrl("腾讯视频", "2025", "hot", 20);
assert(
  rexxarRecUrl.indexOf("rexxar/api/v2/tv/recommend") !== -1 &&
  rexxarRecUrl.indexOf("start=20") !== -1 &&
  rexxarRecUrl.indexOf("sort=U") !== -1 &&
  rexxarRecUrl.indexOf(encodeURIComponent("腾讯视频,2025")) !== -1,
  "buildDoubanRexxarRecommendUrl must encode platformTag,year, start, and sort=U"
);

var cnPlatPlan2 = getDoubanPagePlan("cn_platform", "all", "mango", "all", "hot", 2);
assert(
  cnPlatPlan2.specs.length === 1 &&
  cnPlatPlan2.specs[0].url.indexOf("rexxar/api/v2/tv/recommend") !== -1 &&
  cnPlatPlan2.specs[0].url.indexOf(encodeURIComponent("芒果TV")) !== -1 &&
  cnPlatPlan2.specs[0].url.indexOf("start=20") !== -1,
  "cn_platform/mango pg=2 must query tv/recommend for 芒果TV at start=20"
);

var varJpKrPlan1 = getDoubanPagePlan("variety", "jp_kr", "all", "all", "hot", 1);
assert(
  varJpKrPlan1.specs.length === 1 &&
  varJpKrPlan1.specs[0].url.indexOf("new_search_subjects") !== -1 &&
  varJpKrPlan1.specs[0].url.indexOf(encodeURIComponent("综艺")) !== -1 &&
  varJpKrPlan1.specs[0].url.indexOf(encodeURIComponent("韩国")) !== -1,
  "variety/jp_kr pg=1 must query new_search_subjects with 综艺 and 韩国"
);

var recommendParsed = parseDoubanHotItems({
  items: [
    { id: "1", title: "此刻的生活", year: "2026", card_subtitle: "2026 / 中国大陆 / 剧情", rating: { value: 8.1 }, pic: { normal: "https://img3.doubanio.com/x.jpg" }, episodes_info: "30集全" }
  ]
});
assert(
  recommendParsed.length === 1 &&
  recommendParsed[0].title === "此刻的生活" &&
  recommendParsed[0].year === "2026" &&
  recommendParsed[0].region === "cn" &&
  recommendParsed[0].rating === "8.1",
  "parseDoubanHotItems must parse obj.items from tv/recommend"
);

var doubanParsed = parseDoubanHotItems({
  subject_collection_items: [
    { id: "101", title: "测试热剧", card_subtitle: "2026 / 中国大陆 / 古装", rating: { value: 8.6 }, pic: { normal: "https://img3.doubanio.com/a.jpg" }, episodes_info: "更新至12集" },
    { id: "102", title: "测试美剧", card_subtitle: "2025 / 美国 / 剧情", rating: { value: 9.1 }, cover: { url: "https://img3.doubanio.com/b.jpg" } }
  ]
});
assert(doubanParsed.length === 2 && doubanParsed[0].region === "cn" && doubanParsed[0].year === "2026" && doubanParsed[0].rating === "8.6", "Douban Rexxar item parsing failed");
assert(doubanParsed[1].region === "west" && doubanParsed[1].year === "2025", "Douban second item region/year mismatch");

var doubanNewSearch = parseDoubanHotItems({
  data: [
    { id: "26817136", title: "疯狂动物城2", rate: "8.3", cover: "https://img3.doubanio.com/z2.jpg", directors: ["杰拉德"], casts: ["金妮弗", "杰森"] }
  ]
}, "west", "2025");
assert(
  doubanNewSearch.length === 1 &&
  doubanNewSearch[0].title === "疯狂动物城2" &&
  doubanNewSearch[0].region === "west" &&
  doubanNewSearch[0].year === "2025" &&
  doubanNewSearch[0].rating === "8.3" &&
  doubanNewSearch[0].subtitle.indexOf("杰拉德") !== -1,
  "Douban new_search_subjects data array parsing failed"
);

assert(KIDS_UNSAFE_TITLE_RE.test("瑞克和莫蒂第九季") === true, "KIDS_UNSAFE_TITLE_RE must block 瑞克和莫蒂");
assert(KIDS_UNSAFE_TITLE_RE.test("逆天邪神年番") === true, "KIDS_UNSAFE_TITLE_RE must block 逆天邪神年番");
assert(KIDS_UNSAFE_TITLE_RE.test("布鲁伊第三季") === false, "KIDS_UNSAFE_TITLE_RE must allow 布鲁伊");
assert(KIDS_UNSAFE_TITLE_RE.test("English Singsing_Phonics") === false, "KIDS_UNSAFE_TITLE_RE must allow English Singsing");

// 10. Virtual curated Syncnext source classes, ID codec & title matching
assert(CURATED_SYNCNEXT_CLASSES.length === 11, "Expected 11 curated Syncnext classes");
assert(CURATED_SYNCNEXT_CLASSES[0].id === "101" && CURATED_SYNCNEXT_CLASSES[0].name === "儿童动画", "First curated class must be 儿童动画 (101)");
var curatedNames = CURATED_SYNCNEXT_CLASSES.map(function (c) { return c.name; });
[
  "儿童动画",
  "迪士尼·皮克斯",
  "英文儿歌·拼读",
  "今日热播",
  "腾讯视频",
  "芒果TV",
  "优酷",
  "爱奇艺",
  "Netflix·海外",
  "热门综艺",
  "热门电影"
].forEach(function (expectedName) {
  assert(curatedNames.indexOf(expectedName) !== -1, "Missing curated class: " + expectedName);
});

var wujinSrc = { key: "wujin", api: "https://api.wujinapi.me/api.php/provide/vod" };
var unknownSrc = { key: "custom-src", api: "https://custom.example.com/api.php/provide/vod" };
var codecSources = [wujinSrc, unknownSrc];
var encodedWujin = encodeCuratedVodId(wujinSrc, "43210", codecSources);
assert(encodedWujin === "50043210", "wujin slot 5 must encode 43210 -> 50043210");
assert(Number(encodedWujin) < 2147483647, "Encoded curated vod_id must fit in 32-bit int");
var decodedWujin = decodeCuratedVodId(encodedWujin, codecSources);
assert(decodedWujin.source && decodedWujin.source.key === "wujin" && decodedWujin.rawVodId === "43210", "Decoded wujin ID mismatch");

var encodedUnknown = encodeCuratedVodId(unknownSrc, "987", codecSources);
assert(Number(encodedUnknown) < 2147483647, "Encoded fallback vod_id must fit in 32-bit int");
var decodedUnknown = decodeCuratedVodId(encodedUnknown, codecSources);
assert(decodedUnknown.source && decodedUnknown.source.key === "custom-src" && decodedUnknown.rawVodId === "987", "Decoded fallback source ID mismatch");

var matchCandidates = [
  { vod_id: 1, vod_name: "疯狂动物城电影解说", vod_year: "2016", vod_play_url: "正片$https://cdn.example.com/commentary.m3u8" },
  { vod_id: 2, vod_name: "疯狂动物城（无M3U8）", vod_year: "2016", vod_play_url: "正片$https://cdn.example.com/play.html" },
  { vod_id: 3, vod_name: "疯狂动物城", vod_year: "2016", vod_play_url: "HD$https://cdn.example.com/zootopia.m3u8" },
  { vod_id: 4, vod_name: "布鲁伊 第一季", vod_year: "2018", vod_play_url: "第1集$https://cdn.example.com/1.m3u8#第2集$https://cdn.example.com/2.m3u8" },
  { vod_id: 5, vod_name: "瑞克和莫蒂", vod_year: "2013", vod_play_url: "第1集$https://cdn.example.com/rm.m3u8" }
];
var bestZootopia = pickBestMacCmsMatchForTitle(matchCandidates, "疯狂动物城", "2016", "kids");
assert(bestZootopia && bestZootopia.vod_id === 3, "Must select exact playable M3U8 match over commentary and html links");
var bestBluey = pickBestMacCmsMatchForTitle(matchCandidates, "布鲁伊 第三季", "", "kids");
assert(bestBluey && bestBluey.vod_id === 4, "Must match season-stripped title");
var blockedKidsRm = pickBestMacCmsMatchForTitle(matchCandidates, "瑞克和莫蒂", "2013", "kids");
assert(blockedKidsRm === null, "Must reject KIDS_UNSAFE_TITLE_RE titles when kind=kids");
var unplayableOnly = pickBestMacCmsMatchForTitle([matchCandidates[1]], "疯狂动物城", "2016", "movie");
assert(unplayableOnly === null, "Must reject items without playable .m3u8");

// 11. Dedicated 8yo daughter channel (KidsCurated), family movies & expanded kid safety
assert(KIDS_SYNCNEXT_CLASSES.length === 6, "Expected 6 KidsCurated classes");
assert(KIDS_SYNCNEXT_CLASSES[0].id === "201" && KIDS_SYNCNEXT_CLASSES[0].name === "精选动画", "First kids class must be 精选动画 (201)");
var kidsClassNames = KIDS_SYNCNEXT_CLASSES.map(function (c) { return c.name; });
[
  "精选动画",
  "迪士尼·皮克斯",
  "英文动画",
  "英文儿歌·拼读",
  "国产动画",
  "合家欢电影"
].forEach(function (expectedName) {
  assert(kidsClassNames.indexOf(expectedName) !== -1, "Missing kids class: " + expectedName);
});

var kidsFamilyPlan1 = getDoubanPagePlan("kids", "all", "family", "all", "hot", 1);
assert(
  kidsFamilyPlan1.specs.length === 1 &&
  kidsFamilyPlan1.specs[0].url.indexOf("tags=" + encodeURIComponent("儿童")) !== -1 &&
  kidsFamilyPlan1.specs[0].url.indexOf("genres=" + encodeURIComponent("家庭")) !== -1,
  "kids/family plan must encode tags=儿童 and genres=家庭"
);

assert(KIDS_UNSAFE_TITLE_RE.test("泥面人") === true, "Expanded KIDS_UNSAFE_TITLE_RE must block 泥面人");
assert(KIDS_UNSAFE_TITLE_RE.test("恐怖片") === true, "Expanded KIDS_UNSAFE_TITLE_RE must block 恐怖片");
assert(KIDS_UNSAFE_TITLE_RE.test("海蒂和爷爷") === false, "Expanded KIDS_UNSAFE_TITLE_RE must allow 海蒂和爷爷");
assert(KIDS_UNSAFE_TITLE_RE.test("疯狂动物城2") === false, "Expanded KIDS_UNSAFE_TITLE_RE must allow 疯狂动物城2");

"ALL WORKER JS TESTS PASSED";
"""

    full_script = jxa_body + "\n" + js_assertions
    with tempfile.NamedTemporaryFile("w", suffix=".js", encoding="utf-8", delete=False) as tf:
        tf.write(full_script)
        tmp_js = tf.name

    try:
        proc = subprocess.run(
            ["osascript", "-l", "JavaScript", tmp_js],
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            raise RuntimeError(
                f"osascript failed (exit={proc.returncode}):\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )
        out = (proc.stdout or "").strip()
        assert "ALL WORKER JS TESTS PASSED" in out, f"Unexpected JXA output: {out}"
        print(f"  -> {out}")
    finally:
        if os.path.exists(tmp_js):
            os.remove(tmp_js)


def main():
    run_python_unittests()
    run_iptv_e2e_fixture()
    validate_configs_and_workflows()
    run_worker_js_tests()
    print("\nALL VERIFICATION CHECKS PASSED.")


if __name__ == "__main__":
    main()
