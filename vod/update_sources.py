#!/usr/bin/env python3
"""Zero-touch MacCMS VOD source auto-discovery, filtering, and health prober.

Uses Python 3.9+ stdlib only so it runs identically on macOS (`/usr/bin/python3`)
and GitHub Actions runners.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import hashlib
import json
import os
import re
import ssl
import sys
import time
import urllib.parse
import urllib.request

NO_M3U8_HINT_RE = re.compile(r"(?:^|/)(?:from/(?:kuaikan|zuidam3u8|wjm3u8)|.*\.xml$)", re.IGNORECASE)
ADULT_CLASS_RE = re.compile(
    r"(?:伦理|福利|写真|里番|成人|情色|午夜|无码|有码|自拍|偷拍|日韩精品|欧美精品|国产精品|中文字幕|传媒|主播|丝袜|女优|三级|理论|人妻|乱伦|18\+|AV)",
    re.IGNORECASE,
)
NORMAL_CLASS_RE = re.compile(
    r"(?:电影|动作|喜剧|科幻|恐怖|剧情|爱情|连续剧|电视剧|国产剧|港台|欧美|日韩|综艺|动漫|动画|纪录片|少儿)",
    re.IGNORECASE,
)


def _is_adult_site_classes(class_names):
    """Detects adult-only VOD sites by inspecting category names."""
    if not class_names:
        return False
    adult_hits = sum(1 for name in class_names if ADULT_CLASS_RE.search(name))
    normal_hits = sum(1 for name in class_names if NORMAL_CLASS_RE.search(name))
    if adult_hits >= 3 and normal_hits == 0:
        return True
    if adult_hits > 0 and adult_hits / max(len(class_names), 1) >= 0.4:
        return True
    return False


def normalize_vod_base_api(raw_url):
    """Normalizes a MacCMS VOD API endpoint down to its `/api.php/provide/vod` base."""
    if not raw_url or not isinstance(raw_url, str):
        return ""
    url = raw_url.strip()
    if not re.match(r"^https?://", url, re.IGNORECASE):
        return ""
    # Strip trailing `/at/xml/`, `/at/xml`, `/at/json`, and trailing slashes
    url = re.sub(r"/at/(?:xml|json)/?$", "", url, flags=re.IGNORECASE)
    # Strip Syncnext specific `/from/<flag>` suffix if followed by /at/xml or end
    url = re.sub(r"/from/[^/]+/?$", "", url, flags=re.IGNORECASE)
    url = url.rstrip("/")
    return url


def deterministic_key_and_uuid(base_api):
    """Produces a stable ASCII key and UUID-like ID from a normalized base API URL."""
    parsed = urllib.parse.urlsplit(base_api)
    host = (parsed.hostname or "vod").lower()
    host_slug = re.sub(r"[^a-z0-9]+", "-", host).strip("-")
    digest = hashlib.sha256(base_api.encode("utf-8")).hexdigest()
    key = f"{host_slug[:24]}-{digest[:6]}" if host_slug else f"vod-{digest[:8]}"
    uuid_str = f"{digest[0:8]}-{digest[8:12]}-4{digest[13:16]}-8{digest[17:20]}-{digest[20:32]}"
    return key, uuid_str


def parse_registry_payload(reg_type, raw_text):
    """Parses either LunaTV (`api_site`) or Syncnext (`sources.json`) registries."""
    data = json.loads(raw_text)
    items = []

    if reg_type == "lunatv" and isinstance(data, dict):
        api_site = data.get("api_site") or {}
        if isinstance(api_site, dict):
            for site_key, meta in api_site.items():
                if not isinstance(meta, dict):
                    continue
                items.append(
                    {
                        "raw_key": str(site_key),
                        "name": str(meta.get("name") or site_key).strip(),
                        "api": str(meta.get("api") or "").strip(),
                        "adult_flag": bool(meta.get("18") or meta.get("adult") or meta.get("Adult")),
                        "registry": "lunatv",
                    }
                )
    elif reg_type == "syncnext" and isinstance(data, list):
        for entry in data:
            if not isinstance(entry, dict):
                continue
            items.append(
                {
                    "raw_key": str(entry.get("name") or entry.get("id") or ""),
                    "name": str(entry.get("title") or entry.get("name") or "").strip(),
                    "api": str(entry.get("api") or "").strip(),
                    "adult_flag": bool(entry.get("18") or entry.get("adult") or entry.get("Adult")),
                    "registry": "syncnext",
                }
            )
    return items


def clean_source_title(name):
    """Removes leading decorative emojis/dashes for clean TV UI presentation."""
    cleaned = re.sub(r"^[🎬📺🔥⭐✨\-\s]+", "", str(name or "")).strip()
    cleaned = re.sub(r"[\-\s]+$", "", cleaned).strip()
    return cleaned or str(name or "影视源").strip()


def filter_and_dedup_candidates(raw_items, blocklist_regex):
    """Filters adult/blocked entries and deduplicates by normalized base API URL."""
    block_re = re.compile(blocklist_regex, re.IGNORECASE) if blocklist_regex else None
    seen_bases = set()
    cleaned = []
    dropped_adult_or_blocked = 0
    dropped_invalid = 0
    dropped_duplicate = 0

    for item in raw_items:
        if item.get("adult_flag"):
            dropped_adult_or_blocked += 1
            continue

        name = item.get("name", "")
        raw_api = item.get("api", "")
        if block_re and (block_re.search(name) or block_re.search(raw_api)):
            dropped_adult_or_blocked += 1
            continue

        base_api = normalize_vod_base_api(raw_api)
        if not base_api:
            dropped_invalid += 1
            continue

        norm_dedup = base_api.lower()
        if norm_dedup in seen_bases:
            dropped_duplicate += 1
            continue

        seen_bases.add(norm_dedup)
        key, uuid_str = deterministic_key_and_uuid(base_api)
        title = clean_source_title(name)
        cleaned.append(
            {
                "key": key,
                "id": uuid_str,
                "title": title,
                "name": title,
                "api": base_api,
                "registry": item.get("registry", "unknown"),
            }
        )

    return cleaned, {
        "total_raw": len(raw_items),
        "dropped_adult_or_blocked": dropped_adult_or_blocked,
        "dropped_invalid": dropped_invalid,
        "dropped_duplicate": dropped_duplicate,
        "candidates_after_filter": len(cleaned),
    }


def _http_get_text(url, timeout_seconds=6):
    ctx = ssl.create_default_context()
    headers = {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
        "Accept": "application/json, application/xml, text/xml, */*",
    }
    req = urllib.request.Request(url, headers=headers, method="GET")
    with urllib.request.urlopen(req, timeout=timeout_seconds, context=ctx) as resp:
        code = getattr(resp, "status", 200) or 200
        raw = resp.read(512 * 1024)
    return code, raw.decode("utf-8", errors="replace")


def _append_query(url, query_str):
    sep = "&" if "?" in url else "?"
    return f"{url}{sep}{query_str}"


def _extract_first_m3u8_url(detail_body):
    unescaped = str(detail_body or "").replace("\\/", "/")
    m = re.search(r"https?://[^\s\"'<>\]$#]+?\.m3u8(?:\?[^\s\"'<>\]$#]*)?", unescaped, re.IGNORECASE)
    return m.group(0) if m else ""


def _probe_sample_m3u8(detail_body, timeout_seconds, get_fn):
    """Probes one sample .m3u8 URL; distinguishes hard 404/NXDOMAIN from WAF 403/timeout."""
    sample_url = _extract_first_m3u8_url(detail_body)
    if not sample_url:
        return "missing"
    try:
        code, body = get_fn(sample_url, timeout_seconds)
        if 200 <= code < 300 and body.lstrip().startswith("#EXTM3U"):
            return "verified"
        if code in (404, 410):
            return "dead"
        return "unverified"
    except urllib.error.HTTPError as err:
        if err.code in (404, 410):
            return "dead"
        return "unverified"
    except Exception:
        return "unverified"


def probe_vod_source(base_api, timeout_seconds=6, require_m3u8=True, fetcher=None):
    """Probes a normalized MacCMS VOD API for liveness, format, and `.m3u8` playability."""
    get_fn = fetcher or _http_get_text
    start = time.monotonic()

    # 1. Try MacCMS JSON first (`?ac=list&pg=1`)
    try:
        json_list_url = _append_query(base_api, "ac=list&pg=1")
        code, body = get_fn(json_list_url, timeout_seconds)
        if 200 <= code < 300 and body.lstrip().startswith("{"):
            parsed = json.loads(body)
            class_names = [
                str(c.get("type_name") or "")
                for c in (parsed.get("class") or [])
                if isinstance(c, dict)
            ]
            if _is_adult_site_classes(class_names):
                return {"ok": False, "reason": "adult_content_site_blocked"}
            lst = parsed.get("list")
            if isinstance(lst, list) and len(lst) > 0:
                m3u8_status = "skipped"
                if require_m3u8:
                    detail_url = _append_query(base_api, "ac=detail&pg=1")
                    d_code, d_body = get_fn(detail_url, timeout_seconds)
                    if not (200 <= d_code < 300 and ".m3u8" in d_body.lower()):
                        return {"ok": False, "reason": "no_m3u8_in_json_detail"}
                    m3u8_status = _probe_sample_m3u8(d_body, timeout_seconds, get_fn)
                    if m3u8_status in ("missing", "dead"):
                        return {"ok": False, "reason": f"sample_m3u8_{m3u8_status}"}
                latency_ms = int((time.monotonic() - start) * 1000)
                return {
                    "ok": True,
                    "format": "json",
                    "m3u8_verified": m3u8_status == "verified",
                    "latency_ms": latency_ms,
                }
    except Exception:
        pass

    # 2. Fall back to MacCMS XML (`/at/xml?ac=list&pg=1`)
    try:
        xml_base = f"{base_api}/at/xml"
        xml_list_url = _append_query(xml_base, "ac=list&pg=1")
        code, body = get_fn(xml_list_url, timeout_seconds)
        if 200 <= code < 300 and "<video" in body.lower():
            xml_classes = re.findall(r"<ty\b[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?</ty>", body, re.IGNORECASE)
            if _is_adult_site_classes([c.strip() for c in xml_classes]):
                return {"ok": False, "reason": "adult_content_site_blocked"}
            m3u8_status = "skipped"
            if require_m3u8:
                detail_url = _append_query(xml_base, "ac=detail&pg=1")
                d_code, d_body = get_fn(detail_url, timeout_seconds)
                if not (200 <= d_code < 300 and ".m3u8" in d_body.lower()):
                    return {"ok": False, "reason": "no_m3u8_in_xml_detail"}
                m3u8_status = _probe_sample_m3u8(d_body, timeout_seconds, get_fn)
                if m3u8_status in ("missing", "dead"):
                    return {"ok": False, "reason": f"sample_m3u8_{m3u8_status}"}
            latency_ms = int((time.monotonic() - start) * 1000)
            return {
                "ok": True,
                "format": "xml",
                "m3u8_verified": m3u8_status == "verified",
                "latency_ms": latency_ms,
            }
    except Exception as exc:
        return {"ok": False, "reason": str(exc)}

    return {"ok": False, "reason": "invalid_or_empty_response"}


def build_healthy_sources(raw_items, config, probe_fn=None, enable_probe=True):
    """Filters, deduplicates, probes, ranks, and caps healthy VOD sources."""
    block_regex = config.get("blocklist_regex", "")
    preferred_hosts = {str(h).strip().lower() for h in config.get("preferred_hosts", []) if h}
    probe_cfg = config.get("probe", {})
    timeout_seconds = float(probe_cfg.get("timeout_seconds", 6))
    max_workers = int(probe_cfg.get("max_workers", 12))
    max_sources = int(probe_cfg.get("max_sources", 8))
    require_m3u8 = bool(probe_cfg.get("require_m3u8", True))

    candidates, stats = filter_and_dedup_candidates(raw_items, block_regex)
    healthy = []
    failed = []

    if not enable_probe:
        for idx, cand in enumerate(candidates[:max_sources]):
            healthy.append(
                {
                    "key": cand["key"],
                    "id": cand["id"],
                    "title": cand["title"],
                    "name": cand["name"],
                    "api": cand["api"],
                    "format": "json",
                    "top": idx == 0,
                    "search": True,
                    "note": "自动优选 · 直连去切片广告",
                    "latency_ms": 0,
                }
            )
        stats["healthy_count"] = len(healthy)
        stats["failed_count"] = 0
        return healthy, failed, stats

    runner = probe_fn or (
        lambda api: probe_vod_source(api, timeout_seconds=timeout_seconds, require_m3u8=require_m3u8)
    )
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        fmap = {pool.submit(runner, cand["api"]): cand for cand in candidates}
        for fut in as_completed(fmap):
            cand = fmap[fut]
            try:
                res = fut.result()
            except Exception as exc:
                res = {"ok": False, "reason": str(exc)}
            if res.get("ok"):
                host = (urllib.parse.urlsplit(cand["api"]).hostname or "").lower()
                is_preferred = host in preferred_hosts
                note = f"实测可用 ({res.get('latency_ms', 0)}ms) · 直连去切片广告"
                if host == "api.wujinapi.me":
                    note += " · 含Netflix/儿童儿歌/欧美动漫"
                elif host in ("api.ffzyapi.com", "caiji.moduapi.cc"):
                    note += " · 含中英动画/海外剧"
                healthy.append(
                    {
                        "key": cand["key"],
                        "id": cand["id"],
                        "title": cand["title"],
                        "name": cand["name"],
                        "api": cand["api"],
                        "format": res.get("format", "json"),
                        "top": False,
                        "search": True,
                        "note": note,
                        "m3u8_verified": bool(res.get("m3u8_verified", False)),
                        "latency_ms": int(res.get("latency_ms", 9999)),
                        "_preferred": is_preferred,
                    }
                )
            else:
                failed.append({"title": cand["title"], "api": cand["api"], "reason": res.get("reason", "unknown")})

    healthy.sort(
        key=lambda s: (
            0 if s.get("_preferred") else 1,
            0 if s.get("m3u8_verified") else 1,
            s["latency_ms"],
            s["key"],
        )
    )
    for item in healthy:
        item.pop("_preferred", None)
    capped = healthy[:max_sources]
    if capped:
        capped[0]["top"] = True

    stats["healthy_total"] = len(healthy)
    stats["healthy_count"] = len(capped)
    stats["failed_count"] = len(failed)
    return capped, failed, stats


def main():
    parser = argparse.ArgumentParser(description="Auto-discover and health-check MacCMS VOD sources.")
    parser.add_argument("--config", required=True, help="Path to vod/config.json")
    parser.add_argument("--output", required=True, help="Output healthy JSON array path")
    parser.add_argument("--report", required=False, help="Optional JSON report path")
    parser.add_argument("--offline-input", required=False, help="Optional offline Syncnext/LunaTV JSON fixture")
    parser.add_argument("--offline-type", default="lunatv", choices=["lunatv", "syncnext"])
    parser.add_argument("--no-probe", action="store_true", help="Skip live HTTP probes")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as fh:
        config = json.load(fh)

    raw_items = []
    registry_errors = []
    if args.offline_input:
        with open(args.offline_input, "r", encoding="utf-8") as fh:
            raw_items.extend(parse_registry_payload(args.offline_type, fh.read()))
    else:
        for reg in config.get("registries", []):
            try:
                _code, body = _http_get_text(reg["url"], timeout_seconds=12)
                raw_items.extend(parse_registry_payload(reg["type"], body))
            except Exception as exc:
                registry_errors.append({"url": reg["url"], "error": str(exc)})

    healthy, failed, stats = build_healthy_sources(raw_items, config, enable_probe=not args.no_probe)

    if len(healthy) == 0 and os.path.exists(args.output):
        try:
            with open(args.output, "r", encoding="utf-8") as fh:
                existing = json.load(fh)
            if isinstance(existing, list) and len(existing) > 0:
                print(
                    "WARNING: 0 healthy VOD sources found during probe; preserving existing non-empty output.",
                    file=sys.stderr,
                )
                sys.exit(1)
        except Exception:
            pass

    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
    with open(args.output, "w", encoding="utf-8") as fh:
        json.dump(healthy, fh, ensure_ascii=False, indent=2)

    if args.report:
        report_payload = {
            "generated_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "registry_errors": registry_errors,
            "stats": stats,
            "healthy_sources": [
                {"key": s["key"], "title": s["title"], "format": s["format"], "latency_ms": s["latency_ms"]}
                for s in healthy
            ],
            "failed_samples": failed[:25],
        }
        os.makedirs(os.path.dirname(os.path.abspath(args.report)), exist_ok=True)
        with open(args.report, "w", encoding="utf-8") as fh:
            json.dump(report_payload, fh, ensure_ascii=False, indent=2)

    print(
        f"Generated {args.output}: {stats['healthy_count']} healthy VOD sources "
        f"(filtered from {stats['total_raw']} raw, failed={stats['failed_count']})."
    )


if __name__ == "__main__":
    main()
