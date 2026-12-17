import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import update_sources  # noqa: E402


LUNATV_FIXTURE = json.dumps(
    {
        "cache_time": 7200,
        "api_site": {
            "good1": {"name": "🎬-主力资源-", "api": "https://a.example.com/api.php/provide/vod/"},
            "good2": {"name": "🎬备用资源", "api": "https://b.example.com/api.php/provide/vod/at/xml/"},
            "dup1": {"name": "重复线路", "api": "https://a.example.com/api.php/provide/vod"},
            "adult1": {"name": "福利伦理站", "api": "https://bad.example.com/api.php/provide/vod"},
        },
    }
)

SYNCNEXT_FIXTURE = json.dumps(
    [
        {"id": "1", "name": "量子资源", "api": "https://c.example.com/api.php/provide/vod/from/lzm3u8/at/xml/"},
        {"id": "2", "18": True, "name": "隐藏资源", "api": "https://nsfw.example.com/api.php/provide/vod/at/xml"},
    ]
)


class TestVodUpdateSources(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cfg_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json")
        with open(cfg_path, "r", encoding="utf-8") as fh:
            cls.config = json.load(fh)

    def test_parse_normalize_filter_and_dedup(self):
        raw = []
        raw.extend(update_sources.parse_registry_payload("lunatv", LUNATV_FIXTURE))
        raw.extend(update_sources.parse_registry_payload("syncnext", SYNCNEXT_FIXTURE))

        candidates, stats = update_sources.filter_and_dedup_candidates(raw, self.config["blocklist_regex"])
        self.assertEqual(stats["total_raw"], 6)
        self.assertEqual(stats["dropped_adult_or_blocked"], 2)
        self.assertEqual(stats["dropped_duplicate"], 1)
        self.assertEqual(len(candidates), 3)

        apis = [c["api"] for c in candidates]
        self.assertEqual(
            apis,
            [
                "https://a.example.com/api.php/provide/vod",
                "https://b.example.com/api.php/provide/vod",
                "https://c.example.com/api.php/provide/vod",
            ],
        )
        self.assertEqual(candidates[0]["title"], "主力资源")

    def test_probe_ranking_and_top_pin(self):
        raw = update_sources.parse_registry_payload("lunatv", LUNATV_FIXTURE)

        def fake_probe(api):
            if "a.example.com" in api:
                return {"ok": True, "format": "json", "latency_ms": 220}
            if "b.example.com" in api:
                return {"ok": True, "format": "xml", "latency_ms": 85}
            return {"ok": False, "reason": "timeout"}

        healthy, failed, stats = update_sources.build_healthy_sources(raw, self.config, probe_fn=fake_probe, enable_probe=True)
        self.assertEqual(stats["healthy_count"], 2)
        self.assertEqual(len(failed), 0)
        # Fastest source (b.example.com @ 85ms) comes first and is pinned top=True
        self.assertEqual(healthy[0]["api"], "https://b.example.com/api.php/provide/vod")
        self.assertTrue(healthy[0]["top"])
        self.assertFalse(healthy[1]["top"])

    def test_probe_vod_source_json_and_xml_fallback(self):
        calls = []

        def fake_fetch(url, _timeout):
            calls.append(url)
            if url.endswith(".m3u8"):
                return 200, "#EXTM3U\n#EXTINF:10,\nseg1.ts\n"
            if "json-site" in url and "ac=list" in url:
                return 200, json.dumps({"list": [{"vod_id": 1}]})
            if "json-site" in url and "ac=detail" in url:
                # Escaped forward slashes as returned by real PHP json_encode()
                return 200, '{"list":[{"vod_play_url":"HD$https:\\/\\/cdn.example.com\\/1.m3u8"}]}'
            if "xml-site" in url and "/at/xml" in url and "ac=list" in url:
                return 200, "<rss><list><video><id>1</id></video></list></rss>"
            if "xml-site" in url and "/at/xml" in url and "ac=detail" in url:
                return 200, "<rss><list><video><dl><dd>https://cdn.example.com/2.m3u8</dd></dl></video></list></rss>"
            return 404, ""

        res_json = update_sources.probe_vod_source(
            "https://json-site.example/api.php/provide/vod", fetcher=fake_fetch
        )
        self.assertTrue(res_json["ok"])
        self.assertEqual(res_json["format"], "json")

        res_xml = update_sources.probe_vod_source(
            "https://xml-site.example/api.php/provide/vod", fetcher=fake_fetch
        )
        self.assertTrue(res_xml["ok"])
        self.assertEqual(res_xml["format"], "xml")

    def test_adult_site_blocked_by_category_inspection(self):
        def adult_fetch(url, _timeout):
            if "ac=list" in url:
                return 200, json.dumps(
                    {
                        "class": [
                            {"type_id": 1, "type_name": "国产精品"},
                            {"type_id": 2, "type_name": "日韩无码"},
                            {"type_id": 3, "type_name": "欧美精品"},
                        ],
                        "list": [{"vod_id": 99}],
                    }
                )
            return 200, "{}"

        res = update_sources.probe_vod_source(
            "https://innocent-looking-domain.example/api.php/provide/vod",
            fetcher=adult_fetch,
        )
        self.assertFalse(res["ok"])
        self.assertEqual(res["reason"], "adult_content_site_blocked")

    def test_preferred_hosts_ranking(self):
        raw = [
            {"name": "普通快速源", "api": "https://fast-other.example.com/api.php/provide/vod", "registry": "lunatv"},
            {"name": "无尽资源", "api": "https://api.wujinapi.me/api.php/provide/vod", "registry": "lunatv"},
        ]

        def fake_probe(api):
            if "wujinapi.me" in api:
                return {"ok": True, "format": "json", "m3u8_verified": False, "latency_ms": 950}
            return {"ok": True, "format": "json", "m3u8_verified": True, "latency_ms": 120}

        healthy, _failed, _stats = update_sources.build_healthy_sources(
            raw, self.config, probe_fn=fake_probe, enable_probe=True
        )
        self.assertEqual(len(healthy), 2)
        self.assertEqual(healthy[0]["title"], "无尽资源")
        self.assertIn("Netflix", healthy[0]["note"])
        self.assertNotIn("_preferred", healthy[0])


if __name__ == "__main__":
    unittest.main()
