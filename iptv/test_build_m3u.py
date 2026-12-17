import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build_m3u  # noqa: E402


SAMPLE_M3U = """#EXTM3U
#EXTINF:-1 tvg-id="CCTV1" tvg-name="CCTV1综合" tvg-logo="https://img.example.com/cctv1.png" group-title="央视",CCTV1综合 [1080P]
http://[2409:8087::1]/cctv1_v6.m3u8
#EXTINF:-1 tvg-id="CCTV1" tvg-name="CCTV-1" group-title="央视频道",CCTV-1 HD
http://cdn4.example.com/cctv1_v4_hd.m3u8
#EXTINF:-1 tvg-id="CCTV1" tvg-name="CCTV-1" group-title="央视频道",CCTV-1 4K
http://cdn4.example.com/cctv1_v4_4k.m3u8
#EXTINF:-1 tvg-id="CCTV1" tvg-name="CCTV-1" group-title="央视频道",CCTV-1 4K
http://cdn4.example.com/cctv1_v4_4k.m3u8
#EXTINF:-1 tvg-id="SHOP" tvg-name="中视购物" group-title="购物",中视购物频道
http://cdn4.example.com/shop.m3u8
#EXTINF:-1 tvg-id="NOISE" tvg-name="某地方城市农业频道" group-title="地方",某地方城市农业频道
http://cdn4.example.com/local.m3u8
#EXTINF:-1 tvg-id="TVB" tvg-name="TVB翡翠台" group-title="港台",TVB翡翠台 FHD
http://cdn4.example.com/jade.m3u8
#EXTINF:-1 tvg-id="KIDS" tvg-name="CCTV14少儿" group-title="少儿",CCTV-14少儿
http://cdn4.example.com/cctv14.m3u8
#EXTINF:-1 tvg-id="DOC" tvg-name="CCTV9纪录" group-title="纪录",CCTV-9纪录
http://cdn4.example.com/cctv9.m3u8
#EXTINF:-1 tvg-id="HUNAN" tvg-name="湖南卫视" group-title="卫视",湖南卫视
http://cdn4.example.com/hunan.m3u8
"""


class TestBuildM3U(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cfg_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json")
        with open(cfg_path, "r", encoding="utf-8") as fh:
            cls.config = json.load(fh)

    def test_parse_and_normalize(self):
        entries = build_m3u.parse_m3u_content(SAMPLE_M3U)
        self.assertEqual(len(entries), 10)
        self.assertEqual(build_m3u.normalize_channel_key("CCTV1综合 [1080P]"), "CCTV1综合")
        self.assertEqual(build_m3u.normalize_channel_key("CCTV-1 HD"), "CCTV1")

    def test_filtering_ordering_dedup_and_ipv4_policies(self):
        entries = build_m3u.parse_m3u_content(SAMPLE_M3U)

        def fake_probe(url):
            if "cctv1_v4_hd" in url:
                return {"status": "dead", "code": 404, "latency_ms": 20}
            return {"status": "reachable", "code": 200, "latency_ms": 15}

        # Default config is now ipv4_only (drops IPv6 URL)
        items_v4, stats_v4 = build_m3u.process_entries(entries, self.config, probe_fn=fake_probe, enable_probe=True)
        self.assertEqual(stats_v4["dropped_ipv6_policy"], 1)
        self.assertEqual(stats_v4["dropped_blocklist"], 1)
        self.assertEqual(stats_v4["dropped_unmatched"], 1)
        self.assertEqual(stats_v4["dropped_duplicate_url"], 1)
        self.assertEqual(stats_v4["dropped_dead_probe"], 1)
        self.assertEqual([it["group"] for it in items_v4], ["央视", "卫视", "港澳台", "少儿动画", "纪录片"])

        # Also verify ipv4_first keeps IPv4 4K ahead of IPv6 1080P
        cfg_first = json.loads(json.dumps(self.config))
        cfg_first["ipv6_mode"] = "ipv4_first"
        items_first, _ = build_m3u.process_entries(entries, cfg_first, probe_fn=fake_probe, enable_probe=True)
        titles = [(it["group"], it["canonical"], it["url"]) for it in items_first]
        self.assertEqual(titles[0], ("央视", "CCTV-1", "http://cdn4.example.com/cctv1_v4_4k.m3u8"))
        self.assertEqual(titles[1], ("央视", "CCTV-1", "http://[2409:8087::1]/cctv1_v6.m3u8"))

    def test_smart_vs_strict_probe(self):
        entries = build_m3u.parse_m3u_content(SAMPLE_M3U)

        def timeout_probe(_url):
            return {"status": "geo_timeout", "code": None, "latency_ms": 5000}

        smart_items, smart_stats = build_m3u.process_entries(entries, self.config, probe_fn=timeout_probe, enable_probe=True)
        self.assertGreater(len(smart_items), 0)
        self.assertEqual(smart_stats["fallback_unverified_streams"], len(smart_items))

        strict_cfg = json.loads(json.dumps(self.config))
        strict_cfg["probe"]["mode"] = "strict"
        strict_items, _ = build_m3u.process_entries(entries, strict_cfg, probe_fn=timeout_probe, enable_probe=True)
        self.assertEqual(len(strict_items), 0)

    def test_render_m3u_header(self):
        entries = build_m3u.parse_m3u_content(SAMPLE_M3U)
        items, _ = build_m3u.process_entries(entries, self.config, enable_probe=False)
        output = build_m3u.render_m3u(items, self.config["epg_url"])
        self.assertTrue(output.startswith(f'#EXTM3U x-tvg-url="{self.config["epg_url"]}"'))
        self.assertIn('group-title="央视"', output)
        self.assertNotIn("中视购物", output)


if __name__ == "__main__":
    unittest.main()
