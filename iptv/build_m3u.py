#!/usr/bin/env python3
"""Minimalist IPTV M3U playlist builder for Apple TV iPlayTV.

Uses Python 3.9+ standard library only so it runs unmodified on both macOS
(`/usr/bin/python3`) and GitHub Actions runners.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import ipaddress
import json
import os
import re
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request

ATTR_RE = re.compile(r'([A-Za-z0-9_-]+)="([^"]*)"')
QUALITY_4K_RE = re.compile(r"(?:4K|2160P|UHD)", re.IGNORECASE)
QUALITY_1080_RE = re.compile(r"(?:1080P|FHD|超清)", re.IGNORECASE)
QUALITY_HD_RE = re.compile(r"(?:720P|HD|高清)", re.IGNORECASE)
STRIP_NOISE_RE = re.compile(
    r"(\[[^\]]*\]|\([^)]*\)|（[^）]*）|4K|2160P|1080P|720P|UHD|FHD|HD|超清|高清|标清|流畅)",
    re.IGNORECASE,
)


def parse_m3u_content(text):
    """Parses M3U/TXT playlist text into a list of normalized entry dicts."""
    entries = []
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    pending_meta = None

    for raw in lines:
        line = raw.strip()
        if not line:
            continue

        if line.startswith("#EXTM3U"):
            continue

        if line.startswith("#EXTINF:"):
            attrs = {}
            comma_idx = _find_extinf_comma(line)
            if comma_idx != -1:
                header_part = line[:comma_idx]
                title_part = line[comma_idx + 1 :].strip()
            else:
                header_part = line
                title_part = ""

            for m in ATTR_RE.finditer(header_part):
                attrs[m.group(1).lower()] = m.group(2).strip()

            pending_meta = {
                "raw_title": title_part or attrs.get("tvg-name") or attrs.get("tvg-id") or "",
                "tvg_id": attrs.get("tvg-id", ""),
                "tvg_name": attrs.get("tvg-name", ""),
                "tvg_logo": attrs.get("tvg-logo", ""),
                "group_title": attrs.get("group-title", ""),
            }
            continue

        if line.startswith("#"):
            # Skip comments like #EXTVLCOPT unless needed later
            continue

        if _is_valid_stream_url(line):
            meta = pending_meta or {
                "raw_title": "",
                "tvg_id": "",
                "tvg_name": "",
                "tvg_logo": "",
                "group_title": "",
            }
            if meta["raw_title"]:
                entries.append(
                    {
                        "raw_title": meta["raw_title"],
                        "tvg_id": meta["tvg_id"],
                        "tvg_name": meta["tvg_name"],
                        "tvg_logo": meta["tvg_logo"],
                        "group_title": meta["group_title"],
                        "url": line,
                    }
                )
            pending_meta = None
            continue

        # Fallback for simple TXT genre/channel lines (`CCTV1,http://...`)
        if "," in line and not line.startswith("#"):
            name_part, maybe_url = line.split(",", 1)
            maybe_url = maybe_url.strip()
            if _is_valid_stream_url(maybe_url):
                entries.append(
                    {
                        "raw_title": name_part.strip(),
                        "tvg_id": "",
                        "tvg_name": name_part.strip(),
                        "tvg_logo": "",
                        "group_title": "",
                        "url": maybe_url,
                    }
                )
        pending_meta = None

    return entries


def _find_extinf_comma(line):
    in_quotes = False
    for idx, ch in enumerate(line):
        if ch == '"':
            in_quotes = not in_quotes
        elif ch == "," and not in_quotes:
            return idx
    return -1


def _is_valid_stream_url(url):
    try:
        parsed = urllib.parse.urlsplit(url.strip())
    except ValueError:
        return False
    return parsed.scheme.lower() in ("http", "https", "rtmp", "rtsp") and bool(parsed.netloc)


def is_ipv6_url(url):
    """Returns True if the stream URL host is a literal IPv6 address or ipv6 subdomain."""
    try:
        parsed = urllib.parse.urlsplit(url)
        host = parsed.hostname or ""
    except ValueError:
        return False
    if not host:
        return False
    try:
        return isinstance(ipaddress.ip_address(host), ipaddress.IPv6Address)
    except ValueError:
        return "ipv6" in host.lower()


def quality_rank(raw_title):
    """Returns higher integer for higher advertised video quality."""
    if QUALITY_4K_RE.search(raw_title):
        return 3
    if QUALITY_1080_RE.search(raw_title):
        return 2
    if QUALITY_HD_RE.search(raw_title):
        return 1
    return 0


def normalize_channel_key(name):
    """Normalizes channel display name for alias matching."""
    if not name:
        return ""
    cleaned = STRIP_NOISE_RE.sub("", name)
    cleaned = re.sub(r"[\s\-_·•|｜/]+", "", cleaned)
    return cleaned.upper()


def build_alias_lookup(groups_config):
    """Builds exact + normalized alias lookup tables preserving group order."""
    lookup = {}
    group_order = {}
    channel_order = {}

    for g_idx, grp in enumerate(groups_config):
        g_name = grp["name"]
        group_order[g_name] = g_idx
        for c_idx, ch in enumerate(grp.get("channels", [])):
            canonical = ch["canonical"]
            channel_order[(g_name, canonical)] = c_idx
            candidates = [canonical] + list(ch.get("aliases", []))
            for alias in candidates:
                norm = normalize_channel_key(alias)
                if norm and norm not in lookup:
                    lookup[norm] = (g_name, canonical)
    return lookup, group_order, channel_order


def match_channel(entry, lookup):
    """Matches an entry against configured groups & aliases."""
    for candidate in (entry.get("raw_title", ""), entry.get("tvg_name", ""), entry.get("tvg_id", "")):
        norm = normalize_channel_key(candidate)
        if norm in lookup:
            return lookup[norm]
    return None


def probe_stream_url(url, timeout_seconds=5):
    """Checks stream reachability via HTTP GET with Range/tiny read.

    Returns dict: {"status": "reachable" | "dead" | "geo_timeout", "code": int|None, "latency_ms": int}
    """
    start = time.monotonic()
    headers = {
        "User-Agent": "AppleCoreMedia/1.0.0.21K646 (Apple TV; U; CPU OS 17_3 like Mac OS X)",
        "Accept": "*/*",
    }
    ctx = ssl.create_default_context()
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout_seconds, context=ctx) as resp:
            code = getattr(resp, "status", 200) or 200
            # Read at most 256 bytes so live streams return immediately without buffering
            resp.read(256)
            elapsed = int((time.monotonic() - start) * 1000)
            if 200 <= code < 400:
                return {"status": "reachable", "code": code, "latency_ms": elapsed}
            return {"status": "dead", "code": code, "latency_ms": elapsed}
    except urllib.error.HTTPError as err:
        elapsed = int((time.monotonic() - start) * 1000)
        if err.code in (401, 403):
            # Some domestic CDNs return 403 to overseas GitHub runners or require referer
            return {"status": "geo_timeout", "code": err.code, "latency_ms": elapsed}
        return {"status": "dead", "code": err.code, "latency_ms": elapsed}
    except Exception:
        elapsed = int((time.monotonic() - start) * 1000)
        return {"status": "geo_timeout", "code": None, "latency_ms": elapsed}


def fetch_text_url(url, timeout=15):
    headers = {"User-Agent": "appletv-cn-cloud-iptv-builder/1.0"}
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
    for enc in ("utf-8", "utf-8-sig", "gb18030"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def process_entries(raw_entries, config, probe_fn=None, enable_probe=True):
    """Filters, normalizes, deduplicates, probes, and sorts M3U entries."""
    block_pattern = config.get("blocklist_regex", "")
    block_re = re.compile(block_pattern, re.IGNORECASE) if block_pattern else None
    groups_cfg = config.get("groups", [])
    ipv6_mode = config.get("ipv6_mode", "ipv4_first")
    max_per_channel = int(config.get("max_streams_per_channel", 3))
    probe_cfg = config.get("probe", {})
    probe_mode = probe_cfg.get("mode", "smart")
    probe_timeout = float(probe_cfg.get("timeout_seconds", 5))
    max_workers = int(probe_cfg.get("max_workers", 16))

    lookup, group_order, channel_order = build_alias_lookup(groups_cfg)

    seen_urls = set()
    candidates = []
    stats = {
        "total_parsed": len(raw_entries),
        "dropped_blocklist": 0,
        "dropped_duplicate_url": 0,
        "dropped_unmatched": 0,
        "dropped_ipv6_policy": 0,
        "dropped_dead_probe": 0,
    }

    for entry in raw_entries:
        url = entry["url"].strip()
        title = entry["raw_title"].strip()
        group = entry.get("group_title", "").strip()

        if block_re and (block_re.search(title) or block_re.search(group)):
            stats["dropped_blocklist"] += 1
            continue

        if url in seen_urls:
            stats["dropped_duplicate_url"] += 1
            continue

        matched = match_channel(entry, lookup)
        if not matched:
            stats["dropped_unmatched"] += 1
            continue

        is_v6 = is_ipv6_url(url)
        if ipv6_mode == "ipv4_only" and is_v6:
            stats["dropped_ipv6_policy"] += 1
            continue
        if ipv6_mode == "ipv6_only" and not is_v6:
            stats["dropped_ipv6_policy"] += 1
            continue

        seen_urls.add(url)
        target_group, canonical = matched
        candidates.append(
            {
                "group": target_group,
                "canonical": canonical,
                "raw_title": title,
                "tvg_id": entry.get("tvg_id") or canonical,
                "tvg_name": entry.get("tvg_name") or canonical,
                "tvg_logo": entry.get("tvg_logo", ""),
                "url": url,
                "is_v6": is_v6,
                "quality": quality_rank(title),
                "probe_status": "unchecked",
                "latency_ms": 99999,
            }
        )

    should_probe = enable_probe and probe_cfg.get("enabled", True) and len(candidates) > 0
    if should_probe:
        runner = probe_fn or (lambda u: probe_stream_url(u, timeout_seconds=probe_timeout))
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            future_map = {pool.submit(runner, item["url"]): idx for idx, item in enumerate(candidates)}
            for fut in as_completed(future_map):
                idx = future_map[fut]
                try:
                    res = fut.result()
                except Exception:
                    res = {"status": "geo_timeout", "latency_ms": 99999}
                candidates[idx]["probe_status"] = res.get("status", "geo_timeout")
                candidates[idx]["latency_ms"] = res.get("latency_ms", 99999)

    filtered = []
    for item in candidates:
        st = item["probe_status"]
        if st == "dead":
            stats["dropped_dead_probe"] += 1
            continue
        if should_probe and probe_mode == "strict" and st != "reachable":
            stats["dropped_dead_probe"] += 1
            continue
        filtered.append(item)

    def sort_key(item):
        ip_pref = 0
        if ipv6_mode == "ipv4_first":
            ip_pref = 1 if item["is_v6"] else 0
        elif ipv6_mode == "ipv6_first":
            ip_pref = 0 if item["is_v6"] else 1
        probe_pref = 0 if item["probe_status"] == "reachable" else 1
        return (
            group_order.get(item["group"], 999),
            channel_order.get((item["group"], item["canonical"]), 999),
            probe_pref,
            ip_pref,
            -item["quality"],
            item["latency_ms"],
            item["url"],
        )

    filtered.sort(key=sort_key)

    final_items = []
    per_channel_counts = {}
    per_group_counts = {g["name"]: 0 for g in groups_cfg}
    reachable_count = 0
    fallback_count = 0

    for item in filtered:
        ch_key = (item["group"], item["canonical"])
        cnt = per_channel_counts.get(ch_key, 0)
        if cnt >= max_per_channel:
            continue
        per_channel_counts[ch_key] = cnt + 1
        per_group_counts[item["group"]] = per_group_counts.get(item["group"], 0) + 1
        final_items.append(item)
        if item["probe_status"] == "reachable":
            reachable_count += 1
        else:
            fallback_count += 1

    stats["kept_streams"] = len(final_items)
    stats["unique_channels"] = len(per_channel_counts)
    stats["reachable_streams"] = reachable_count
    stats["fallback_unverified_streams"] = fallback_count
    stats["groups"] = per_group_counts

    return final_items, stats


def render_m3u(items, epg_url):
    lines = [f'#EXTM3U x-tvg-url="{epg_url}"']
    for item in items:
        attrs = [
            f'tvg-id="{_escape_attr(item["canonical"])}"',
            f'tvg-name="{_escape_attr(item["canonical"])}"',
        ]
        if item.get("tvg_logo"):
            attrs.append(f'tvg-logo="{_escape_attr(item["tvg_logo"])}"')
        attrs.append(f'group-title="{_escape_attr(item["group"])}"')
        lines.append(f'#EXTINF:-1 {" ".join(attrs)},{item["canonical"]}')
        lines.append(item["url"])
    return "\n".join(lines) + "\n"


def _escape_attr(val):
    return str(val or "").replace('"', "'").replace("\n", " ").strip()


def main():
    parser = argparse.ArgumentParser(description="Build minimalist iPlayTV M3U playlist.")
    parser.add_argument("--config", required=True, help="Path to iptv/config.json")
    parser.add_argument("--output", required=True, help="Output M3U file path")
    parser.add_argument("--report", required=False, help="Optional JSON report path")
    parser.add_argument(
        "--offline-input",
        required=False,
        help="Optional local M3U fixture path (skips network upstream fetch)",
    )
    parser.add_argument(
        "--no-probe",
        action="store_true",
        help="Disable HTTP stream probing regardless of config",
    )
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as fh:
        config = json.load(fh)

    raw_entries = []
    source_errors = []

    if args.offline_input:
        with open(args.offline_input, "r", encoding="utf-8") as fh:
            raw_entries.extend(parse_m3u_content(fh.read()))
    else:
        for src_url in config.get("upstream_m3u_urls", []):
            try:
                content = fetch_text_url(src_url)
                raw_entries.extend(parse_m3u_content(content))
            except Exception as exc:
                source_errors.append({"url": src_url, "error": str(exc)})

    items, stats = process_entries(
        raw_entries,
        config,
        enable_probe=not args.no_probe,
    )

    m3u_text = render_m3u(items, config.get("epg_url", ""))
    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
    with open(args.output, "w", encoding="utf-8") as fh:
        fh.write(m3u_text)

    if args.report:
        report_payload = {
            "generated_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "epg_url": config.get("epg_url", ""),
            "ipv6_mode": config.get("ipv6_mode", "ipv4_first"),
            "probe_mode": config.get("probe", {}).get("mode", "smart"),
            "source_errors": source_errors,
            "stats": stats,
        }
        os.makedirs(os.path.dirname(os.path.abspath(args.report)), exist_ok=True)
        with open(args.report, "w", encoding="utf-8") as fh:
            json.dump(report_payload, fh, ensure_ascii=False, indent=2)

    print(
        f"Generated {args.output}: {stats['kept_streams']} streams across "
        f"{stats['unique_channels']} channels (reachable={stats['reachable_streams']}, "
        f"fallback={stats['fallback_unverified_streams']})."
    )


if __name__ == "__main__":
    main()
